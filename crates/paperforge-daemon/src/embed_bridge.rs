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
use std::collections::{HashMap, HashSet};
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

/// Return the dedicated vector database path (`<engine_dir>/indexes/embed.db`).
/// Never returns `paperforge.db`.
pub fn resolve_embed_db_path(vault: &Path) -> PathBuf {
    crate::query_ops::resolve_engine_dir(vault)
        .join("indexes")
        .join("embed.db")
}

fn default_models_dir() -> Option<PathBuf> {
    if let Ok(root) = std::env::var("PAPERFORGE_MODELS_DIR") {
        let trimmed = root.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                return Some(p);
            }
        }
    }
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

fn resolve_default_model_dir_with(
    env_embed_model_dir: Option<&str>,
    env_fast_embed_dir: Option<&str>,
    models_root: Option<&Path>,
) -> Option<PathBuf> {
    for raw in [env_embed_model_dir, env_fast_embed_dir] {
        if let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) {
            let p = PathBuf::from(s);
            if p.is_dir() {
                return Some(p);
            }
        }
    }
    let root = models_root?;
    if !root.is_dir() {
        return None;
    }
    let potion = root.join("potion-multilingual-128M");
    if potion.is_dir() {
        return Some(potion);
    }
    if root.join("tokenizer.json").is_file() {
        return Some(root.to_path_buf());
    }
    let has_subdir = std::fs::read_dir(root)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .any(|ent| ent.path().is_dir());
    has_subdir.then(|| root.to_path_buf())
}

/// Resolve the default local embedding model directory.
/// Priority:
/// 1. `PAPERFORGE_EMBED_MODEL_DIR`
/// 2. `PAPERFORGE_FAST_EMBED_DIR`
/// 3. `<models_root>/potion-multilingual-128M` (or `<models_root>` if it contains a model dir)
pub fn resolve_default_model_dir() -> Option<PathBuf> {
    let env_embed = std::env::var("PAPERFORGE_EMBED_MODEL_DIR").ok();
    let env_fast = std::env::var("PAPERFORGE_FAST_EMBED_DIR").ok();
    let root = default_models_dir();
    resolve_default_model_dir_with(
        env_embed.as_deref(),
        env_fast.as_deref(),
        root.as_deref(),
    )
}

fn is_missing_or_empty_str(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.trim().is_empty(),
        _ => false,
    }
}

fn inject_default_db_and_model(body: &mut Map<String, Value>, params: &Value, inject_model: bool) {
    if is_missing_or_empty_str(body.get("db")) {
        if let Some(vault_str) = params
            .get("vault")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let db_path = resolve_embed_db_path(Path::new(vault_str));
            body.insert(
                "db".to_string(),
                Value::String(db_path.to_string_lossy().into_owned()),
            );
        }
    }
    if inject_model && is_missing_or_empty_str(body.get("model_dir")) {
        if let Some(md) = resolve_default_model_dir() {
            body.insert(
                "model_dir".to_string(),
                Value::String(md.to_string_lossy().into_owned()),
            );
        }
    }
}

fn extract_first_page(raw_json: &str) -> i64 {
    let Ok(val) = serde_json::from_str::<Value>(raw_json) else {
        return raw_json.trim().parse::<i64>().unwrap_or(1).max(1);
    };
    match val {
        Value::Number(n) => n.as_i64().unwrap_or(1).max(1),
        Value::Array(arr) => arr
            .first()
            .and_then(|item| match item {
                Value::Number(n) => n.as_i64(),
                Value::Object(obj) => obj.get("page").and_then(Value::as_i64),
                Value::String(s) => s.trim().parse::<i64>().ok(),
                _ => None,
            })
            .unwrap_or(1)
            .max(1),
        _ => 1,
    }
}

fn extract_first_block_id(raw_json: &str) -> String {
    let Ok(val) = serde_json::from_str::<Value>(raw_json) else {
        return raw_json.trim().to_string();
    };
    match val {
        Value::String(s) => s,
        Value::Array(arr) => arr
            .first()
            .and_then(|item| match item {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                Value::Object(obj) => obj
                    .get("block_id")
                    .or_else(|| obj.get("id"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                _ => None,
            })
            .unwrap_or_default(),
        _ => String::new(),
    }
}

struct PaperMetaRow {
    title: String,
    year: String,
    first_author: String,
    journal: String,
    domain: String,
}

const EMBED_BATCH_SIZE: usize = 256;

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
            .or_else(|| resolve_default_model_dir().map(|p| p.to_string_lossy().into_owned()));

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
        inject_default_db_and_model(&mut body, params, true);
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
        inject_default_db_and_model(&mut body, params, true);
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
        inject_default_db_and_model(&mut body, params, false);
        self.call("relations", body)
    }

    /// Stream indexable `body_units` and `object_units` from `paperforge.db`
    /// (read-only, bounded 256-unit batches) into the dedicated `embed.db` via
    /// the warm `paperforge-embed serve --stdio` bridge.
    ///
    /// Never writes to or passes `paperforge.db` to `paperforge-embed`.
    pub fn sync_vault_units_to_embed_db(
        &self,
        vault: &Path,
        keys: Option<&[String]>,
        mut on_progress: impl FnMut(usize, usize, &str),
    ) -> Result<Value, String> {
        let pf_db = crate::query_ops::resolve_engine_dir(vault)
            .join("indexes")
            .join("paperforge.db");
        if !pf_db.is_file() {
            return Err(format!("paperforge.db not found at {}", pf_db.display()));
        }
        let conn = crate::query_ops::open_readonly_db(&pf_db)
            .ok_or_else(|| format!("Failed to open read-only {}", pf_db.display()))?;

        let embed_db = resolve_embed_db_path(vault);
        if let Some(parent) = embed_db.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let embed_db_str = embed_db.to_string_lossy().into_owned();
        let model_dir_opt = resolve_default_model_dir();

        let key_filter: Option<HashSet<String>> = keys.and_then(|ks| {
            let set: HashSet<String> = ks
                .iter()
                .map(|k| k.trim().to_string())
                .filter(|k| !k.is_empty())
                .collect();
            (!set.is_empty()).then_some(set)
        });

        let has_papers = crate::query_ops::table_exists(&conn, "papers");
        let has_body = crate::query_ops::table_exists(&conn, "body_units");
        let has_objects = crate::query_ops::table_exists(&conn, "object_units");

        let mut papers_meta: HashMap<String, PaperMetaRow> = HashMap::new();
        if has_papers {
            let mut stmt = conn
                .prepare("SELECT zotero_key, title, year, first_author, journal, domain FROM papers")
                .map_err(|e| format!("Failed to prepare papers query: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        PaperMetaRow {
                            title: r.get::<_, Option<String>>(1).unwrap_or(None).unwrap_or_default(),
                            year: r.get::<_, Option<String>>(2).unwrap_or(None).unwrap_or_default(),
                            first_author: r
                                .get::<_, Option<String>>(3)
                                .unwrap_or(None)
                                .unwrap_or_default(),
                            journal: r.get::<_, Option<String>>(4).unwrap_or(None).unwrap_or_default(),
                            domain: r.get::<_, Option<String>>(5).unwrap_or(None).unwrap_or_default(),
                        },
                    ))
                })
                .map_err(|e| format!("Failed to query papers: {e}"))?;
            for row in rows.flatten() {
                if let Some(ref f) = key_filter {
                    if !f.contains(&row.0) {
                        continue;
                    }
                }
                papers_meta.insert(row.0, row.1);
            }
        }

        let mut total_units = 0usize;
        if has_body {
            if let Some(ref f) = key_filter {
                let mut stmt = conn
                    .prepare("SELECT COUNT(*) FROM body_units WHERE paper_id = ?1 AND indexable != 0")
                    .map_err(|e| format!("Failed to count body_units: {e}"))?;
                for k in f {
                    let c: i64 = stmt.query_row([k], |r| r.get(0)).unwrap_or(0);
                    total_units = total_units.saturating_add(c.max(0) as usize);
                }
            } else {
                let c: i64 = conn
                    .query_row("SELECT COUNT(*) FROM body_units WHERE indexable != 0", [], |r| r.get(0))
                    .unwrap_or(0);
                total_units = total_units.saturating_add(c.max(0) as usize);
            }
        }
        if has_objects {
            if let Some(ref f) = key_filter {
                let mut stmt = conn
                    .prepare("SELECT COUNT(*) FROM object_units WHERE paper_id = ?1 AND indexable != 0")
                    .map_err(|e| format!("Failed to count object_units: {e}"))?;
                for k in f {
                    let c: i64 = stmt.query_row([k], |r| r.get(0)).unwrap_or(0);
                    total_units = total_units.saturating_add(c.max(0) as usize);
                }
            } else {
                let c: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM object_units WHERE indexable != 0",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                total_units = total_units.saturating_add(c.max(0) as usize);
            }
        }

        let mut batch: Vec<Value> = Vec::with_capacity(EMBED_BATCH_SIZE);
        let mut indexed_units = 0usize;
        let mut indexed_papers: HashSet<String> = HashSet::new();
        let mut provider = String::new();
        let mut last_paper_id = String::new();

        let flush = |batch_buf: &mut Vec<Value>,
                     indexed_units_ref: &mut usize,
                     provider_ref: &mut String,
                     item_id: &str,
                     cb: &mut dyn FnMut(usize, usize, &str)|
         -> Result<(), String> {
            if batch_buf.is_empty() {
                return Ok(());
            }
            let count = batch_buf.len();
            let mut req = Map::new();
            req.insert("db".to_string(), Value::String(embed_db_str.clone()));
            req.insert("units".to_string(), Value::Array(std::mem::take(batch_buf)));
            if let Some(ref md) = model_dir_opt {
                req.insert(
                    "model_dir".to_string(),
                    Value::String(md.to_string_lossy().into_owned()),
                );
            }
            let resp = self.handle_index(&Value::Object(req));
            if resp.get("ok").and_then(Value::as_bool) != Some(true) {
                let msg = resp
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("paperforge-embed index batch failed");
                return Err(msg.to_string());
            }
            if provider_ref.is_empty() {
                if let Some(p) = resp
                    .get("data")
                    .and_then(|d| {
                        d.get("data")
                            .and_then(|dd| dd.get("provider"))
                            .or_else(|| d.get("provider"))
                    })
                    .and_then(Value::as_str)
                {
                    *provider_ref = p.to_string();
                }
            }
            *indexed_units_ref = indexed_units_ref.saturating_add(count);
            cb(*indexed_units_ref, total_units.max(*indexed_units_ref), item_id);
            Ok(())
        };

        let make_metadata = |paper_id: &str, page: i64| -> Value {
            if let Some(m) = papers_meta.get(paper_id) {
                json!({
                    "title": m.title,
                    "year": m.year,
                    "first_author": m.first_author,
                    "journal": m.journal,
                    "domain": m.domain,
                    "paper_id": paper_id,
                    "page": page,
                })
            } else {
                json!({
                    "title": "",
                    "year": "",
                    "first_author": "",
                    "journal": "",
                    "domain": "",
                    "paper_id": paper_id,
                    "page": page,
                })
            }
        };

        if has_body {
            let mut stmt = conn
                .prepare(
                    "SELECT unit_id, paper_id, section_path, unit_text, page_span_json, block_span_json FROM body_units WHERE indexable != 0",
                )
                .map_err(|e| format!("Failed to prepare body_units query: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, String>(2).unwrap_or_default(),
                        r.get::<_, String>(3).unwrap_or_default(),
                        r.get::<_, String>(4).unwrap_or_default(),
                        r.get::<_, String>(5).unwrap_or_default(),
                    ))
                })
                .map_err(|e| format!("Failed to query body_units: {e}"))?;
            for row in rows.flatten() {
                let (unit_id, paper_id, section_path, text, page_span, block_span) = row;
                if let Some(ref f) = key_filter {
                    if !f.contains(&paper_id) {
                        continue;
                    }
                }
                if text.trim().is_empty() {
                    continue;
                }
                let page = extract_first_page(&page_span);
                let block_id = extract_first_block_id(&block_span);
                let meta = make_metadata(&paper_id, page);
                indexed_papers.insert(paper_id.clone());
                last_paper_id = paper_id.clone();
                batch.push(json!({
                    "doc_id": paper_id,
                    "unit_id": unit_id,
                    "kind": "body",
                    "section_path": section_path,
                    "page": page,
                    "block_id": block_id,
                    "text": text,
                    "metadata": meta,
                }));
                if batch.len() >= EMBED_BATCH_SIZE {
                    flush(
                        &mut batch,
                        &mut indexed_units,
                        &mut provider,
                        &last_paper_id,
                        &mut on_progress,
                    )?;
                }
            }
        }

        if has_objects {
            let mut stmt = conn
                .prepare(
                    "SELECT unit_id, paper_id, section_path, object_label, caption_text, nearby_body_text, page_span_json, block_span_json FROM object_units WHERE indexable != 0",
                )
                .map_err(|e| format!("Failed to prepare object_units query: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, String>(2).unwrap_or_default(),
                        r.get::<_, String>(3).unwrap_or_default(),
                        r.get::<_, String>(4).unwrap_or_default(),
                        r.get::<_, String>(5).unwrap_or_default(),
                        r.get::<_, String>(6).unwrap_or_default(),
                        r.get::<_, String>(7).unwrap_or_default(),
                    ))
                })
                .map_err(|e| format!("Failed to query object_units: {e}"))?;
            for row in rows.flatten() {
                let (
                    unit_id,
                    paper_id,
                    section_path,
                    object_label,
                    caption_text,
                    nearby_body_text,
                    page_span,
                    block_span,
                ) = row;
                if let Some(ref f) = key_filter {
                    if !f.contains(&paper_id) {
                        continue;
                    }
                }
                let mut text = if !object_label.trim().is_empty() && !caption_text.trim().is_empty() {
                    format!("{}: {}", object_label.trim(), caption_text.trim())
                } else if !caption_text.trim().is_empty() {
                    caption_text.trim().to_string()
                } else {
                    object_label.trim().to_string()
                };
                if !nearby_body_text.trim().is_empty() {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(nearby_body_text.trim());
                }
                if text.trim().is_empty() {
                    continue;
                }
                let page = extract_first_page(&page_span);
                let block_id = extract_first_block_id(&block_span);
                let meta = make_metadata(&paper_id, page);
                indexed_papers.insert(paper_id.clone());
                last_paper_id = paper_id.clone();
                batch.push(json!({
                    "doc_id": paper_id,
                    "unit_id": unit_id,
                    "kind": "object",
                    "section_path": section_path,
                    "page": page,
                    "block_id": block_id,
                    "text": text,
                    "metadata": meta,
                }));
                if batch.len() >= EMBED_BATCH_SIZE {
                    flush(
                        &mut batch,
                        &mut indexed_units,
                        &mut provider,
                        &last_paper_id,
                        &mut on_progress,
                    )?;
                }
            }
        }

        flush(
            &mut batch,
            &mut indexed_units,
            &mut provider,
            &last_paper_id,
            &mut on_progress,
        )?;
        if indexed_units == 0 {
            on_progress(0, 0, "");
        }

        Ok(json!({
            "indexed_units": indexed_units,
            "indexed_papers": indexed_papers.len(),
            "db_path": embed_db_str,
            "provider": if provider.is_empty() { "unknown" } else { provider.as_str() },
        }))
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
        let _env_guard = crate::platform::env_test_lock();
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

    #[test]
    fn resolve_embed_db_path_never_points_at_paperforge_db() {
        let dir = make_temp_dir("dbpath");
        let p = resolve_embed_db_path(&dir);
        assert_eq!(p.file_name().and_then(|s| s.to_str()), Some("embed.db"));
        assert_ne!(p.file_name().and_then(|s| s.to_str()), Some("paperforge.db"));
        assert_eq!(
            p.parent().and_then(|d| d.file_name()).and_then(|s| s.to_str()),
            Some("indexes")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_default_model_dir_prefers_env_then_potion_then_root() {
        let dir = make_temp_dir("modeldir");
        let env_dir = dir.join("env-model");
        let fast_dir = dir.join("fast-model");
        let root = dir.join("models");
        let potion = root.join("potion-multilingual-128M");
        let other = root.join("other-model");
        fs::create_dir_all(&env_dir).unwrap();
        fs::create_dir_all(&fast_dir).unwrap();
        fs::create_dir_all(&other).unwrap();

        // Root with a subdir falls back to root when potion absent.
        assert_eq!(
            resolve_default_model_dir_with(None, None, Some(&root)),
            Some(root.clone())
        );
        // Potion subdir preferred when present.
        fs::create_dir_all(&potion).unwrap();
        assert_eq!(
            resolve_default_model_dir_with(None, None, Some(&root)),
            Some(potion.clone())
        );
        // PAPERFORGE_FAST_EMBED_DIR overrides root.
        assert_eq!(
            resolve_default_model_dir_with(None, Some(&fast_dir.to_string_lossy()), Some(&root)),
            Some(fast_dir.clone())
        );
        // PAPERFORGE_EMBED_MODEL_DIR has highest priority.
        assert_eq!(
            resolve_default_model_dir_with(
                Some(&env_dir.to_string_lossy()),
                Some(&fast_dir.to_string_lossy()),
                Some(&root),
            ),
            Some(env_dir)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_vault_units_streams_bounded_batches_to_embed_db() {
        let _env_guard = crate::platform::env_test_lock();
        let Some(py) = find_python() else {
            eprintln!("skipping sync_vault_units test: python not found");
            return;
        };
        let dir = make_temp_dir("syncunits");
        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        let pf_db = indexes.join("paperforge.db");
        let conn = rusqlite::Connection::open(&pf_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT,
                year TEXT,
                first_author TEXT,
                journal TEXT,
                domain TEXT
            );
            CREATE TABLE body_units (
                unit_id TEXT PRIMARY KEY,
                paper_id TEXT,
                section_path TEXT,
                unit_text TEXT,
                page_span_json TEXT,
                block_span_json TEXT,
                indexable INTEGER
            );
            CREATE TABLE object_units (
                unit_id TEXT PRIMARY KEY,
                paper_id TEXT,
                section_path TEXT,
                object_label TEXT,
                caption_text TEXT,
                nearby_body_text TEXT,
                page_span_json TEXT,
                block_span_json TEXT,
                indexable INTEGER
            );
            INSERT INTO papers VALUES ('P1','Sample Title','2025','Lin','Radiology','MedicalAI');
            INSERT INTO body_units VALUES ('P1:b0','P1','Methods','Text body alpha','[2,3]','[\"blk_7\",\"blk_8\"]',1);
            INSERT INTO body_units VALUES ('P1:b1','P1','Methods','Skip me','[4]','[\"blk_9\"]',0);
            INSERT INTO object_units VALUES ('P1:o0','P1','Results','Figure 1','ROC curve','','[5]','[\"obj_1\"]',1);",
        )
        .unwrap();
        drop(conn);

        let script = dir.join("mock_embed_sync.py");
        let body = r#"import json, sys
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
        assert not str(req.get("db", "")).endswith("paperforge.db"), f"bad db: {req.get('db')}"
        units_list = req.get("units") or []
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"db": req.get("db"), "count": len(units_list), "provider": "mock-hash", "first": units_list[0] if units_list else None}
        }), flush=True)
    elif op == "search":
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"db": req.get("db"), "hits": []}
        }), flush=True)
    else:
        print(json.dumps({"id": rid, "status": "failed", "error": {"code": "bad_op", "message": str(op)}}), flush=True)
"#;
        fs::write(&script, body).unwrap();
        let bridge = EmbedBridge::with_command(
            PathBuf::from(py),
            vec![script.to_string_lossy().into_owned()],
        );

        let mut progress_calls = Vec::new();
        let res = bridge
            .sync_vault_units_to_embed_db(&dir, None, |cur, tot, pid| {
                progress_calls.push((cur, tot, pid.to_string()));
            })
            .expect("sync_vault_units_to_embed_db should succeed");
        assert_eq!(res["indexed_units"], 2);
        assert_eq!(res["indexed_papers"], 1);
        assert_eq!(res["provider"], "mock-hash");
        assert!(res["db_path"].as_str().unwrap().ends_with("embed.db"));
        assert!(!res["db_path"].as_str().unwrap().ends_with("paperforge.db"));
        assert_eq!(progress_calls, vec![(2, 2, "P1".to_string())]);

        // handle_search auto-injects embed.db when vault is supplied without db.
        let s = bridge.handle_search(&json!({ "vault": dir.to_string_lossy(), "query": "roc" }));
        assert_eq!(s["ok"], true, "s={s}");
        assert!(s["data"]["data"]["db"]
            .as_str()
            .unwrap()
            .ends_with("embed.db"));

        bridge.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }
}
