//! Warm `--stdio` NDJSON bridge to standalone `paperforge-embed`.
//!
//! Strictly separate from [`crate::sdk_bridge::SdkBridge`], which remains
//! OCR-only (`["ocr"]`). Construction spawns zero subprocesses and performs
//! zero filesystem probing; the warm `paperforge-embed serve --stdio` child
//! starts lazily on the first `native.embed.{search,index,relations}` call,
//! respawns cleanly on EOF/crash, and terminates cleanly on shutdown/drop.

use crate::config_ops::{pf_err, pf_ok};
use crate::platform::{attach_child_to_job, configure_worker_command, kill_process_tree, MutexRecoverExt};
use serde_json::{json, Map, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

fn sibling_embed_binary_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["paperforge-embed.exe", "paperforge-embed"]
    } else {
        &["paperforge-embed"]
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

/// Pure resolver implementing `paperforge-embed` lookup priority:
/// 1. `PAPERFORGE_EMBED_BIN` env var (non-empty and points to an existing executable)
/// 2. Sibling `paperforge-embed(.exe)` next to `current_exe`
/// 3. `None` (caller falls back to existing Python paths without error).
fn resolve_embed_binary_with(
    env_embed_bin: Option<&str>,
    current_exe: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(raw) = env_embed_bin.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if is_existing_executable(&candidate) {
            return Some(candidate);
        }
    }
    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        for name in sibling_embed_binary_names() {
            let candidate = exe_dir.join(name);
            if is_existing_executable(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

/// Resolve the standalone `paperforge-embed` binary using the live environment.
pub fn resolve_embed_binary() -> Option<PathBuf> {
    let env_bin = std::env::var("PAPERFORGE_EMBED_BIN").ok();
    let current_exe = std::env::current_exe().ok();
    resolve_embed_binary_with(env_bin.as_deref(), current_exe.as_deref())
}

fn default_models_dir() -> Option<PathBuf> {
    let home = std::env::var("PAPERFORGE_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|h| PathBuf::from(h).join(".paperforge"))
        })?;
    let models = home.join("models");
    models.is_dir().then_some(models)
}

struct WarmEmbedProcess {
    child: Child,
    stdin: ChildStdin,
    reader: BufReader<ChildStdout>,
    program: PathBuf,
    extra_args: Vec<String>,
    pid: u32,
}

impl WarmEmbedProcess {
    fn spawn(program: &Path, extra_args: &[String]) -> Result<Self, String> {
        let mut cmd = Command::new(program);
        cmd.args(extra_args)
            .args(["serve", "--stdio"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        configure_worker_command(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn {} serve --stdio: {e}", program.display()))?;
        attach_child_to_job(&child);
        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to capture stdin for paperforge-embed".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to capture stdout for paperforge-embed".to_string())?;
        Ok(Self {
            child,
            stdin,
            reader: BufReader::new(stdout),
            program: program.to_path_buf(),
            extra_args: extra_args.to_vec(),
            pid,
        })
    }

    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn send_and_recv(&mut self, req: &Value) -> Result<Value, String> {
        let mut line = serde_json::to_string(req)
            .map_err(|e| format!("Failed to serialize embed request: {e}"))?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .and_then(|()| self.stdin.flush())
            .map_err(|e| format!("embed stdio write failed: {e}"))?;

        let mut resp_line = String::new();
        let n = self
            .reader
            .read_line(&mut resp_line)
            .map_err(|e| format!("embed stdio read failed: {e}"))?;
        if n == 0 {
            return Err("embed stdio closed (EOF)".to_string());
        }
        serde_json::from_str::<Value>(resp_line.trim())
            .map_err(|e| format!("Invalid embed NDJSON response: {e}"))
    }

    fn terminate(&mut self) {
        let _ = self.stdin.write_all(b"{\"id\":\"shutdown\",\"op\":\"shutdown\"}\n");
        let _ = self.stdin.flush();
        for _ in 0..10 {
            if matches!(self.child.try_wait(), Ok(Some(_)) | Err(_)) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        kill_process_tree(&mut self.child);
    }
}

impl Drop for WarmEmbedProcess {
    fn drop(&mut self) {
        self.terminate();
    }
}

struct BridgeConfig {
    explicit_cmd: Option<(PathBuf, Vec<String>)>,
}

/// Thread-safe handle to a lazy warm `paperforge-embed serve --stdio` process.
#[derive(Clone)]
pub struct EmbedBridge {
    config: Arc<BridgeConfig>,
    proc: Arc<Mutex<Option<WarmEmbedProcess>>>,
    seq: Arc<AtomicU64>,
}

impl EmbedBridge {
    /// Construct a managed bridge that resolves `PAPERFORGE_EMBED_BIN` or sibling
    /// `paperforge-embed(.exe)` lazily. Performs zero I/O or process spawning on init.
    pub fn new_managed() -> Self {
        Self {
            config: Arc::new(BridgeConfig { explicit_cmd: None }),
            proc: Arc::new(Mutex::new(None)),
            seq: Arc::new(AtomicU64::new(1)),
        }
    }

    /// Construct a bridge pinned to an explicit command + prefix args (useful for tests).
    #[cfg(test)]
    pub fn with_command(program: PathBuf, extra_args: Vec<String>) -> Self {
        Self {
            config: Arc::new(BridgeConfig {
                explicit_cmd: Some((program, extra_args)),
            }),
            proc: Arc::new(Mutex::new(None)),
            seq: Arc::new(AtomicU64::new(1)),
        }
    }

    fn resolve_command(&self) -> Option<(PathBuf, Vec<String>)> {
        if let Some(ref explicit) = self.config.explicit_cmd {
            return Some(explicit.clone());
        }
        resolve_embed_binary().map(|p| (p, Vec::new()))
    }

    fn next_id(&self, op: &str) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        format!("emb-{op}-{n}")
    }

    /// Return `native.embed.status` payload without spawning any subprocess.
    pub fn status(&self, req_model_dir: Option<&str>) -> Value {
        let resolved = self.resolve_command();
        let (running, pid, active_program) = {
            let mut g = self.proc.lock_recover();
            match g.as_mut() {
                Some(p) => {
                    if p.is_alive() {
                        (true, Some(p.pid), Some(p.program.clone()))
                    } else {
                        *g = None;
                        (false, None, None)
                    }
                }
                None => (false, None, None),
            }
        };
        let available = resolved.is_some();
        let program = resolved
            .as_ref()
            .map(|(p, _)| p.to_string_lossy().into_owned())
            .or_else(|| active_program.map(|p| p.to_string_lossy().into_owned()));
        let model_dir = req_model_dir
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| default_models_dir().map(|p| p.to_string_lossy().into_owned()));

        pf_ok(
            "native.embed.status",
            json!({
                "available": available,
                "program": program,
                "running": running,
                "pid": pid,
                "model_dir": model_dir,
            }),
        )
    }

    /// Forward an NDJSON request to the warm `paperforge-embed serve --stdio` child.
    /// Automatically respawns once if the child crashed or returned EOF.
    pub fn call(&self, op: &str, mut body: Map<String, Value>) -> Value {
        let cmd_name = format!("native.embed.{op}");
        let Some((program, extra_args)) = self.resolve_command() else {
            return pf_err(
                &cmd_name,
                "EMBED_NOT_AVAILABLE",
                "Standalone paperforge-embed binary not found (set PAPERFORGE_EMBED_BIN or place sibling binary next to paperforge-daemon).",
                json!({ "available": false }),
                &["Fall back to Python embed/retrieve path when paperforge-embed is absent."],
            );
        };

        let req_id = self.next_id(op);
        body.insert("id".to_string(), Value::String(req_id));
        body.insert("op".to_string(), Value::String(op.to_string()));
        let req_val = Value::Object(body);

        let mut last_err = String::new();
        for attempt in 0..2 {
            let mut g = self.proc.lock_recover();
            let needs_spawn = match g.as_mut() {
                Some(p) => !p.is_alive() || p.program != program || p.extra_args != extra_args,
                None => true,
            };
            if needs_spawn {
                *g = None;
                match WarmEmbedProcess::spawn(&program, &extra_args) {
                    Ok(p) => *g = Some(p),
                    Err(e) => {
                        return pf_err(
                            &cmd_name,
                            "EMBED_SPAWN_FAILED",
                            &e,
                            json!({ "program": program.to_string_lossy() }),
                            &[],
                        );
                    }
                }
            }
            let proc = g.as_mut().expect("warm embed process spawned");
            match proc.send_and_recv(&req_val) {
                Ok(resp) => {
                    let is_err = resp.get("status").and_then(Value::as_str) == Some("failed")
                        || resp.get("ok").and_then(Value::as_bool) == Some(false);
                    if is_err {
                        let code = resp
                            .get("error")
                            .and_then(|e| e.get("code"))
                            .and_then(Value::as_str)
                            .unwrap_or("EMBED_ERROR")
                            .to_string();
                        let msg = resp
                            .get("error")
                            .and_then(|e| e.get("message"))
                            .and_then(Value::as_str)
                            .unwrap_or("paperforge-embed returned failure")
                            .to_string();
                        return pf_err(&cmd_name, &code, &msg, resp, &[]);
                    }
                    return pf_ok(&cmd_name, resp);
                }
                Err(e) => {
                    last_err = e;
                    // Tear down broken child before retrying once.
                    if let Some(mut dead) = g.take() {
                        kill_process_tree(&mut dead.child);
                    }
                    if attempt == 1 {
                        break;
                    }
                }
            }
        }

        pf_err(
            &cmd_name,
            "EMBED_IPC_FAILED",
            &format!("paperforge-embed stdio failed after respawn: {last_err}"),
            json!({ "program": program.to_string_lossy() }),
            &[],
        )
    }

    /// Gracefully stop the warm child process if running.
    pub fn shutdown(&self) {
        let taken = self.proc.lock_recover().take();
        drop(taken);
    }

    /// Handle `native.embed.status`.
    pub fn handle_status(&self, params: &Value) -> Value {
        let model_dir = params.get("model_dir").and_then(Value::as_str);
        self.status(model_dir)
    }

    /// Handle `native.embed.search`.
    pub fn handle_search(&self, params: &Value) -> Value {
        let mut body = Map::new();
        for key in [
            "db",
            "query",
            "mode",
            "doc_id",
            "kind",
            "model_dir",
            "model",
            "provider",
            "base_url",
            "dim",
            "offset",
            "max_per_doc",
            "rewrite",
            "rerank",
        ] {
            if let Some(v) = params.get(key).filter(|v| !v.is_null()) {
                body.insert(key.to_string(), v.clone());
            }
        }
        if let Some(limit) = params
            .get("limit")
            .or_else(|| params.get("top_k"))
            .filter(|v| !v.is_null())
        {
            body.insert("limit".to_string(), limit.clone());
        }
        self.call("search", body)
    }

    /// Handle `native.embed.index`.
    pub fn handle_index(&self, params: &Value) -> Value {
        let mut body = Map::new();
        for key in [
            "db",
            "units",
            "model_dir",
            "model",
            "provider",
            "base_url",
            "dim",
            "batch_size",
        ] {
            if let Some(v) = params.get(key).filter(|v| !v.is_null()) {
                body.insert(key.to_string(), v.clone());
            }
        }
        if let Some(input) = params
            .get("input")
            .or_else(|| params.get("units_file"))
            .filter(|v| !v.is_null())
        {
            body.insert("input".to_string(), input.clone());
        }
        self.call("index", body)
    }

    /// Handle `native.embed.relations`.
    pub fn handle_relations(&self, params: &Value) -> Value {
        let mut body = Map::new();
        for key in ["db", "doc_id"] {
            if let Some(v) = params.get(key).filter(|v| !v.is_null()) {
                body.insert(key.to_string(), v.clone());
            }
        }
        if let Some(limit) = params
            .get("limit")
            .or_else(|| params.get("top_k"))
            .filter(|v| !v.is_null())
        {
            body.insert("limit".to_string(), limit.clone());
        }
        self.call("relations", body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf-embed-bridge-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn write_fake_exec(path: &Path) {
        fs::write(path, b"").expect("create fake binary");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(path, perms).unwrap();
        }
    }

    fn find_python() -> Option<String> {
        for cand in ["python", "python3"] {
            if let Ok(out) = Command::new(cand).arg("--version").output() {
                if out.status.success() {
                    return Some(cand.to_string());
                }
            }
        }
        None
    }

    #[test]
    fn resolve_embed_binary_priority_env_sibling_absent() {
        let dir = make_temp_dir("resolve");
        let daemon_dir = dir.join("bin");
        fs::create_dir_all(&daemon_dir).unwrap();
        let fake_daemon = daemon_dir.join(if cfg!(windows) {
            "paperforge-daemon.exe"
        } else {
            "paperforge-daemon"
        });
        write_fake_exec(&fake_daemon);

        // Absent returns None.
        assert_eq!(resolve_embed_binary_with(None, Some(&fake_daemon)), None);
        assert_eq!(
            resolve_embed_binary_with(Some("/nonexistent/paperforge-embed"), Some(&fake_daemon)),
            None
        );

        // Sibling discovered when env unset.
        let sibling = daemon_dir.join(if cfg!(windows) {
            "paperforge-embed.exe"
        } else {
            "paperforge-embed"
        });
        write_fake_exec(&sibling);
        assert_eq!(
            resolve_embed_binary_with(None, Some(&fake_daemon)),
            Some(sibling.clone())
        );

        // PAPERFORGE_EMBED_BIN overrides sibling.
        let env_bin = dir.join(if cfg!(windows) {
            "override-embed.exe"
        } else {
            "override-embed"
        });
        write_fake_exec(&env_bin);
        assert_eq!(
            resolve_embed_binary_with(Some(&env_bin.to_string_lossy()), Some(&fake_daemon)),
            Some(env_bin)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_reports_unavailable_without_error_when_binary_absent() {
        let bridge = EmbedBridge::with_command(
            PathBuf::from("/nonexistent/paperforge-embed-missing"),
            Vec::new(),
        );
        // Spawn fails cleanly with structured error (not panic).
        let search = bridge.handle_search(&json!({ "db": "x.db", "query": "test" }));
        assert_eq!(search["ok"], false);
        assert_eq!(search["error"]["code"], "EMBED_SPAWN_FAILED");

        // Managed status when explicitly pointing to missing binary via nonexistent path helper:
        let res = resolve_embed_binary_with(None, Some(Path::new("/nonexistent/bin/daemon")));
        assert!(res.is_none());
    }

    #[test]
    fn warm_stdio_roundtrip_reuses_pid_and_respawns_after_crash() {
        let Some(py) = find_python() else {
            eprintln!("skipping warm stdio mock test: python not found");
            return;
        };
        let dir = make_temp_dir("stdio");
        let script = dir.join("mock_embed.py");
        let body = r#"import json, os, sys
if sys.argv[1:3] != ["serve", "--stdio"]:
    sys.exit(2)
pid = os.getpid()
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
    if req.get("query") == "__crash__":
        sys.exit(1)
    if op == "search":
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"pid": pid, "query": req.get("query"), "limit": req.get("limit"), "rewrite": req.get("rewrite"), "hits": []},
            "metrics": {"duration_us": 420}
        }), flush=True)
    elif op == "index":
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"pid": pid, "db": req.get("db"), "input": req.get("input"), "units": req.get("units")},
            "metrics": {"docs_total": 1}
        }), flush=True)
    elif op == "relations":
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"pid": pid, "doc_id": req.get("doc_id"), "limit": req.get("limit"), "relations": []},
            "metrics": {"relation_count": 0}
        }), flush=True)
    else:
        print(json.dumps({"id": rid, "status": "failed", "error": {"code": "unknown_op", "message": op}}), flush=True)
"#;
        fs::write(&script, body).unwrap();

        let bridge = EmbedBridge::with_command(
            PathBuf::from(py),
            vec![script.to_string_lossy().into_owned()],
        );

        let st0 = bridge.handle_status(&json!({ "model_dir": "/models" }));
        assert_eq!(st0["ok"], true);
        assert_eq!(st0["data"]["available"], true);
        assert_eq!(st0["data"]["running"], false);
        assert_eq!(st0["data"]["model_dir"], "/models");

        // Search #1 spawns warm process.
        let s1 = bridge.handle_search(&json!({
            "db": "idx.db",
            "query": "auc",
            "top_k": 5,
            "mode": "hybrid",
            "model_dir": "/models",
            "rewrite": true
        }));
        assert_eq!(s1["ok"], true, "s1={s1}");
        let pid1 = s1["data"]["data"]["pid"].as_i64().unwrap();
        assert_eq!(s1["data"]["data"]["limit"], 5);
        assert_eq!(s1["data"]["data"]["rewrite"], true);

        // Search #2 reuses exact same warm PID.
        let s2 = bridge.handle_search(&json!({
            "db": "idx.db",
            "query": "sensitivity",
            "top_k": 8
        }));
        assert_eq!(s2["ok"], true);
        assert_eq!(s2["data"]["data"]["pid"].as_i64().unwrap(), pid1);

        // Index & relations reuse same warm PID.
        let idx = bridge.handle_index(&json!({
            "db": "idx.db",
            "units_file": "units.jsonl",
            "model_dir": "/models"
        }));
        assert_eq!(idx["ok"], true);
        assert_eq!(idx["data"]["data"]["pid"].as_i64().unwrap(), pid1);
        assert_eq!(idx["data"]["data"]["input"], "units.jsonl");

        let rel = bridge.handle_relations(&json!({
            "db": "idx.db",
            "doc_id": "DOC1",
            "top_k": 3
        }));
        assert_eq!(rel["ok"], true);
        assert_eq!(rel["data"]["data"]["pid"].as_i64().unwrap(), pid1);
        assert_eq!(rel["data"]["data"]["limit"], 3);

        // Simulated crash (__crash__) triggers clean respawn with a new PID.
        let crashed = bridge.handle_search(&json!({
            "db": "idx.db",
            "query": "__crash__"
        }));
        assert_eq!(crashed["ok"], false);
        assert_eq!(crashed["error"]["code"], "EMBED_IPC_FAILED");

        let s3 = bridge.handle_search(&json!({
            "db": "idx.db",
            "query": "recovered"
        }));
        assert_eq!(s3["ok"], true, "s3={s3}");
        let pid2 = s3["data"]["data"]["pid"].as_i64().unwrap();
        assert_ne!(pid2, pid1, "expected fresh PID after respawn");

        bridge.shutdown();
        let st1 = bridge.handle_status(&json!({}));
        assert_eq!(st1["data"]["running"], false);

        let _ = fs::remove_dir_all(&dir);
    }
}
