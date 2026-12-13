//! Unified `ActivityRuntime` for Rust-native and Python-worker background ops:
//! fine-grained `ResourceScope` conflict matrix, monotonic `event_seq`,
//! cancellation tokens, and exactly-once `activity.settled` notifications.

use crate::platform::now_unix_secs;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const MAX_SETTLED_HISTORY: usize = 30;
static ACTIVITY_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecutorKind {
    RustNative,
    PythonWorker,
}

impl ExecutorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RustNative => "rust_native",
            Self::PythonWorker => "python_worker",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SubsystemKind {
    StorageTrash,
    DatabaseWrite,
    ZoteroSync,
    RuntimeInstall,
    EmbedBuild,
    OcrPipeline,
}

impl SubsystemKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::StorageTrash => "storage_trash",
            Self::DatabaseWrite => "database_write",
            Self::ZoteroSync => "zotero_sync",
            Self::RuntimeInstall => "runtime_install",
            Self::EmbedBuild => "embed_build",
            Self::OcrPipeline => "ocr_pipeline",
        }
    }
}

pub fn scopes_for_pipeline_kind(kind: &str, scope_key: &str) -> Vec<ResourceScope> {
    match kind {
        "index" | "index.run" => vec![ResourceScope::VaultExclusive],
        "ocr" | "ocr.rebuild_structure" => {
            let mut scopes = vec![ResourceScope::Subsystem(SubsystemKind::OcrPipeline)];
            let clean = scope_key.trim();
            if !clean.is_empty() && clean != "vault" && clean != "all" {
                scopes.push(ResourceScope::Paper(clean.to_string()));
            }
            scopes
        }
        "embed" | "embed.model_install" | "memory" => {
            vec![ResourceScope::Subsystem(SubsystemKind::EmbedBuild)]
        }
        "sync" => vec![ResourceScope::Subsystem(SubsystemKind::ZoteroSync)],
        "runtime.install" | "runtime.upgrade" => {
            vec![ResourceScope::Subsystem(SubsystemKind::RuntimeInstall)]
        }
        _ => vec![ResourceScope::Subsystem(SubsystemKind::DatabaseWrite)],
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResourceScope {
    VaultExclusive,
    Subsystem(SubsystemKind),
    Paper(String),
}

impl ResourceScope {
    pub fn conflicts(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::VaultExclusive, _) | (_, Self::VaultExclusive) => true,
            (Self::Subsystem(a), Self::Subsystem(b)) => a == b,
            (Self::Paper(a), Self::Paper(b)) => a == b,
            _ => false,
        }
    }

    pub fn label(&self) -> String {
        match self {
            Self::VaultExclusive => "vault_exclusive".to_string(),
            Self::Subsystem(s) => format!("subsystem:{}", s.as_str()),
            Self::Paper(k) => format!("paper:{k}"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActivityStatus {
    Running,
    Cancelling,
    Succeeded,
    Failed,
    Cancelled,
}

impl ActivityStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Cancelling => "cancelling",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

#[derive(Clone, Debug)]
pub struct ActivityProgress {
    pub done_files: u64,
    pub total_files: u64,
    pub done_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub eta_sec: f64,
    pub current_path: String,
    pub moved_count: u64,
    pub failed_count: u64,
    pub disk_freed_bytes: u64,
    pub errors: Vec<String>,
}

impl Default for ActivityProgress {
    fn default() -> Self {
        Self {
            done_files: 0,
            total_files: 0,
            done_bytes: 0,
            total_bytes: 0,
            speed_bps: 0,
            eta_sec: 0.0,
            current_path: String::new(),
            moved_count: 0,
            failed_count: 0,
            disk_freed_bytes: 0,
            errors: Vec::new(),
        }
    }
}

pub struct ActivityRecord {
    pub id: String,
    pub kind: String,
    pub op: String,
    pub vault_key: String,
    pub executor: ExecutorKind,
    pub scopes: Vec<ResourceScope>,
    pub status: ActivityStatus,
    pub progress: ActivityProgress,
    pub cancellable: bool,
    pub started_at: f64,
    pub finished_at: Option<f64>,
    pub seq: u64,
    pub cancel: Arc<AtomicBool>,
}

impl ActivityRecord {
    pub fn to_json(&self) -> Value {
        json!({
            "activity_id": self.id,
            "job_id": self.id,
            "seq": self.seq,
            "kind": self.kind,
            "op": self.op,
            "vault": self.vault_key,
            "executor": self.executor.as_str(),
            "scopes": self.scopes.iter().map(ResourceScope::label).collect::<Vec<_>>(),
            "status": self.status.as_str(),
            "cancellable": self.cancellable,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "done_files": self.progress.done_files,
            "total_files": self.progress.total_files,
            "done_bytes": self.progress.done_bytes,
            "total_bytes": self.progress.total_bytes,
            "speed_bps": self.progress.speed_bps,
            "eta_sec": self.progress.eta_sec,
            "current_path": self.progress.current_path,
            "moved_count": self.progress.moved_count,
            "failed_count": self.progress.failed_count,
            "disk_freed_bytes": self.progress.disk_freed_bytes,
            "errors": self.progress.errors,
        })
    }
}

pub struct ActivityRuntime {
    event_seq: AtomicU64,
    active: Mutex<HashMap<String, Arc<Mutex<ActivityRecord>>>>,
    recent_settled: Mutex<VecDeque<Value>>,
}

impl ActivityRuntime {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            event_seq: AtomicU64::new(1),
            active: Mutex::new(HashMap::new()),
            recent_settled: Mutex::new(VecDeque::with_capacity(MAX_SETTLED_HISTORY)),
        })
    }

    pub fn next_seq(&self) -> u64 {
        self.event_seq.fetch_add(1, Ordering::Relaxed)
    }

    pub fn conflict_for(&self, vault_key: &str, requested: &[ResourceScope]) -> Option<(String, String)> {
        let active = self.active.lock().unwrap();
        for rec_arc in active.values() {
            let rec = rec_arc.lock().unwrap();
            if rec.vault_key != vault_key || rec.status.is_terminal() {
                continue;
            }
            for rs in requested {
                if rec.scopes.iter().any(|existing| existing.conflicts(rs)) {
                    return Some((rec.id.clone(), rec.op.clone()));
                }
            }
        }
        None
    }

    pub fn start_activity(
        &self,
        kind: &str,
        op: &str,
        vault_key: &str,
        executor: ExecutorKind,
        scopes: Vec<ResourceScope>,
        cancellable: bool,
    ) -> Result<Arc<Mutex<ActivityRecord>>, (String, String)> {
        if let Some(conflict) = self.conflict_for(vault_key, &scopes) {
            return Err(conflict);
        }
        let id_num = ACTIVITY_COUNTER.fetch_add(1, Ordering::Relaxed);
        let id = format!("act_{op}_{id_num}");
        let rec = Arc::new(Mutex::new(ActivityRecord {
            id: id.clone(),
            kind: kind.to_string(),
            op: op.to_string(),
            vault_key: vault_key.to_string(),
            executor,
            scopes,
            status: ActivityStatus::Running,
            progress: ActivityProgress::default(),
            cancellable,
            started_at: now_unix_secs(),
            finished_at: None,
            seq: self.next_seq(),
            cancel: Arc::new(AtomicBool::new(false)),
        }));
        self.active.lock().unwrap().insert(id, rec.clone());
        Ok(rec)
    }

    pub fn update_progress(
        &self,
        rec_arc: &Arc<Mutex<ActivityRecord>>,
        progress: ActivityProgress,
    ) -> Value {
        let seq = self.next_seq();
        let mut rec = rec_arc.lock().unwrap();
        rec.seq = seq;
        rec.progress = progress;
        rec.to_json()
    }

    /// Transitions an active record into terminal settled state, removes it from
    /// `active`, pushes to bounded `recent_settled`, and returns the settled JSON
    /// so the caller can emit `"activity.settled"` ONCE.
    pub fn finish_activity(
        &self,
        rec_arc: &Arc<Mutex<ActivityRecord>>,
        status: ActivityStatus,
    ) -> Value {
        let seq = self.next_seq();
        let (id, payload) = {
            let mut rec = rec_arc.lock().unwrap();
            rec.seq = seq;
            rec.status = status;
            rec.finished_at = Some(now_unix_secs());
            (rec.id.clone(), rec.to_json())
        };
        self.active.lock().unwrap().remove(&id);
        let mut hist = self.recent_settled.lock().unwrap();
        if hist.len() >= MAX_SETTLED_HISTORY {
            hist.pop_front();
        }
        hist.push_back(payload.clone());
        payload
    }

    /// Mirrors an externally admitted job (e.g. `supervisor.rs` Python worker)
    /// into `ActivityRuntime` so `VaultWorld` and `activity.list` share one live view.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_external_activity(
        &self,
        id: &str,
        kind: &str,
        op: &str,
        vault_key: &str,
        executor: ExecutorKind,
        scopes: Vec<ResourceScope>,
        cancellable: bool,
    ) {
        let rec = Arc::new(Mutex::new(ActivityRecord {
            id: id.to_string(),
            kind: kind.to_string(),
            op: op.to_string(),
            vault_key: vault_key.to_string(),
            executor,
            scopes,
            status: ActivityStatus::Running,
            progress: ActivityProgress::default(),
            cancellable,
            started_at: now_unix_secs(),
            finished_at: None,
            seq: self.next_seq(),
            cancel: Arc::new(AtomicBool::new(false)),
        }));
        self.active.lock().unwrap().insert(id.to_string(), rec);
    }

    pub fn update_external_progress(
        &self,
        id: &str,
        done: u64,
        total: u64,
        current_path: &str,
    ) {
        let rec_opt = self.active.lock().unwrap().get(id).cloned();
        if let Some(rec_arc) = rec_opt {
            let seq = self.next_seq();
            if let Ok(mut rec) = rec_arc.lock() {
                rec.seq = seq;
                rec.progress.done_files = done;
                rec.progress.total_files = total;
                if !current_path.is_empty() {
                    rec.progress.current_path = current_path.to_string();
                }
            }
        }
    }

    pub fn finish_external_activity(
        &self,
        id: &str,
        status: ActivityStatus,
        error: Option<&str>,
    ) -> Option<Value> {
        let rec_arc = self.active.lock().unwrap().remove(id)?;
        let seq = self.next_seq();
        let payload = {
            let mut rec = rec_arc.lock().unwrap();
            rec.seq = seq;
            rec.status = status;
            rec.finished_at = Some(now_unix_secs());
            if let Some(err) = error.filter(|s| !s.is_empty()) {
                rec.progress.errors.push(err.to_string());
                rec.progress.failed_count = rec.progress.failed_count.max(1);
            }
            rec.to_json()
        };
        let mut hist = self.recent_settled.lock().unwrap();
        if hist.len() >= MAX_SETTLED_HISTORY {
            hist.pop_front();
        }
        hist.push_back(payload.clone());
        Some(payload)
    }

    pub fn active_storage_op_json(&self, vault_key: Option<&str>) -> Option<Value> {
        let active = self.active.lock().unwrap();
        for rec_arc in active.values() {
            let rec = rec_arc.lock().unwrap();
            if rec.kind == "storage"
                && !rec.status.is_terminal()
                && vault_key.map(|v| v == rec.vault_key).unwrap_or(true)
            {
                return Some(rec.to_json());
            }
        }
        None
    }

    pub fn cancel(&self, id: &str, vault_key: Option<&str>) -> bool {
        let active = self.active.lock().unwrap();
        let mut found = false;
        for rec_arc in active.values() {
            let mut rec = rec_arc.lock().unwrap();
            if rec.status.is_terminal() || !rec.cancellable {
                continue;
            }
            if !id.is_empty() && rec.id != id {
                continue;
            }
            if let Some(vk) = vault_key {
                if rec.vault_key != vk {
                    continue;
                }
            }
            rec.cancel.store(true, Ordering::Relaxed);
            rec.status = ActivityStatus::Cancelling;
            found = true;
            if !id.is_empty() {
                break;
            }
        }
        found
    }

    pub fn cancel_all(&self) {
        let active = self.active.lock().unwrap();
        for rec_arc in active.values() {
            let rec = rec_arc.lock().unwrap();
            rec.cancel.store(true, Ordering::Relaxed);
        }
    }

    pub fn list_json(&self, vault_key: Option<&str>) -> Value {
        let active_list: Vec<Value> = {
            let active = self.active.lock().unwrap();
            active
                .values()
                .filter_map(|r| {
                    let g = r.lock().unwrap();
                    if vault_key.map(|v| v == g.vault_key).unwrap_or(true) {
                        Some(g.to_json())
                    } else {
                        None
                    }
                })
                .collect()
        };
        let settled_list: Vec<Value> = {
            let hist = self.recent_settled.lock().unwrap();
            hist.iter()
                .rev()
                .filter(|v| {
                    vault_key
                        .map(|vk| v.get("vault").and_then(|x| x.as_str()) == Some(vk))
                        .unwrap_or(true)
                })
                .cloned()
                .collect()
        };
        json!({
            "active": active_list,
            "recent_settled": settled_list,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_matrix_allows_parallel_non_conflicting_ops() {
        let rt = ActivityRuntime::new();
        let r1 = rt
            .start_activity(
                "ocr",
                "ocr.run",
                "/v",
                ExecutorKind::PythonWorker,
                vec![ResourceScope::Paper("K001".into())],
                true,
            )
            .unwrap();
        // Different paper runs in parallel
        let r2 = rt
            .start_activity(
                "ocr",
                "ocr.run",
                "/v",
                ExecutorKind::PythonWorker,
                vec![ResourceScope::Paper("K002".into())],
                true,
            )
            .unwrap();
        // StorageTrash runs in parallel with Paper OCR
        let r3 = rt
            .start_activity(
                "storage",
                "trash_purge",
                "/v",
                ExecutorKind::RustNative,
                vec![ResourceScope::Subsystem(SubsystemKind::StorageTrash)],
                true,
            )
            .unwrap();
        // Second StorageTrash conflicts with r3
        let conflict = rt.start_activity(
            "storage",
            "cache_quarantine",
            "/v",
            ExecutorKind::RustNative,
            vec![ResourceScope::Subsystem(SubsystemKind::StorageTrash)],
            true,
        );
        assert!(conflict.is_err());

        // Settling r3 clears active_storage_op_json immediately
        assert!(rt.active_storage_op_json(Some("/v")).is_some());
        let settled = rt.finish_activity(&r3, ActivityStatus::Succeeded);
        assert_eq!(settled["status"], "succeeded");
        assert!(rt.active_storage_op_json(Some("/v")).is_none());

        rt.finish_activity(&r1, ActivityStatus::Succeeded);
        rt.finish_activity(&r2, ActivityStatus::Succeeded);
    }
}
