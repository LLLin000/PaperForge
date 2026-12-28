//! In-process native Rust engine handlers powered by `paperforge-ground` and
//! `paperforge-zotero`.
//!
//! All handlers in this module are strictly read-only, perform zero subprocess
//! spawning, and keep `SdkBridge` strictly OCR-only (`["ocr"]`).

use crate::config_ops::{pf_err, pf_ok};
use crate::query_ops::resolve_engine_dir;
use paperforge_ground::{
    load_blocks_jsonl, load_inventory_json, GroundRequest, GroundingIndex, ObjectKind,
};
use paperforge_zotero::discover::{
    auto_detect_zotero_data_dir, detect_zotero_location, read_zotero_base_attachment_path,
    ZoteroLocationStatus,
};
use paperforge_zotero::sqlite;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Resolve the Zotero data directory honoring explicit environment overrides
/// (`ZOTERO_DATA_DIR` / `PAPERFORGE_ZOTERO_DATA_DIR`) before falling back to
/// host-profile auto-detection (`paperforge_zotero::discover::auto_detect_zotero_data_dir`).
/// Setting the env var to `""` or `"none"` explicitly disables host fallback.
pub(crate) fn env_or_auto_detect_zotero_data_dir() -> Option<PathBuf> {
    for key in ["ZOTERO_DATA_DIR", "PAPERFORGE_ZOTERO_DATA_DIR"] {
        if let Ok(raw) = std::env::var(key) {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
                return None;
            }
            return Some(crate::config_ops::expand_tilde(trimmed));
        }
    }
    auto_detect_zotero_data_dir()
}

pub(crate) struct ZoteroBackupSnapshot {
    dir: PathBuf,
}

impl Drop for ZoteroBackupSnapshot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn zotero_backup_timeout() -> Duration {
    let ms = std::env::var("PF_ZOTERO_BACKUP_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(8_000);
    Duration::from_millis(ms)
}

/// Capture a lock-free Zotero SQLite snapshot via SQLite's online backup API.
/// Never copies `-shm`, avoiding Windows `ERROR_LOCK_VIOLATION` (os error 33)
/// when Zotero holds an active WAL write transaction.
/// Bounded by `PF_ZOTERO_BACKUP_TIMEOUT_MS` (default 8s) so an active write lock
/// never causes an infinite `SQLITE_BUSY` retry loop.
pub(crate) fn capture_zotero_backup_snapshot(zotero_dir: &Path) -> Result<ZoteroBackupSnapshot, String> {
    let src_db = zotero_dir.join("zotero.sqlite");
    if !src_db.is_file() {
        return Err(format!("zotero.sqlite not found in {}", zotero_dir.display()));
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let snap_dir = std::env::temp_dir().join(format!(
        "pf-zotero-backup-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&snap_dir).map_err(|e| format!("create snapshot dir: {e}"))?;
    let dst_db = snap_dir.join("zotero.sqlite");

    let src = Connection::open_with_flags(
        &src_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| {
        let _ = fs::remove_dir_all(&snap_dir);
        format!("open source zotero.sqlite read-only: {e}")
    })?;
    let timeout = zotero_backup_timeout();
    let busy_slice = timeout.min(Duration::from_millis(500));
    let _ = src.busy_timeout(busy_slice);

    let mut dst = Connection::open(&dst_db).map_err(|e| {
        let _ = fs::remove_dir_all(&snap_dir);
        format!("create backup snapshot sqlite: {e}")
    })?;
    {
        let backup = rusqlite::backup::Backup::new(&src, &mut dst).map_err(|e| {
            let _ = fs::remove_dir_all(&snap_dir);
            format!("init sqlite backup: {e}")
        })?;
        let deadline = std::time::Instant::now() + timeout;
        loop {
            match backup.step(100) {
                Ok(rusqlite::backup::StepResult::Done) => break,
                Ok(rusqlite::backup::StepResult::More) => {
                    if std::time::Instant::now() >= deadline {
                        let _ = fs::remove_dir_all(&snap_dir);
                        return Err(format!(
                            "Zotero database backup timed out after {}ms (WAL write in progress; retry shortly)",
                            timeout.as_millis()
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                Ok(rusqlite::backup::StepResult::Busy)
                | Ok(rusqlite::backup::StepResult::Locked) => {
                    if std::time::Instant::now() >= deadline {
                        let _ = fs::remove_dir_all(&snap_dir);
                        return Err(format!(
                            "Zotero database is busy/locked after {}ms (WAL write in progress; retry shortly)",
                            timeout.as_millis()
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Ok(_) => {
                    if std::time::Instant::now() >= deadline {
                        let _ = fs::remove_dir_all(&snap_dir);
                        return Err(format!(
                            "Zotero database backup timed out after {}ms",
                            timeout.as_millis()
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(rusqlite::Error::SqliteFailure(err, _))
                    if matches!(
                        err.code,
                        rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                    ) =>
                {
                    if std::time::Instant::now() >= deadline {
                        let _ = fs::remove_dir_all(&snap_dir);
                        return Err(format!(
                            "Zotero database is busy/locked after {}ms (WAL write in progress; retry shortly)",
                            timeout.as_millis()
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(e) => {
                    let _ = fs::remove_dir_all(&snap_dir);
                    return Err(format!("run sqlite backup: {e}"));
                }
            }
        }
    }
    drop(dst);
    drop(src);
    Ok(ZoteroBackupSnapshot { dir: snap_dir })
}

/// Reusable Zotero SQLite read session for a single `sync` pass.
/// Captures at most ONE bounded online backup snapshot if Zotero holds a WAL lock,
/// then reuses that snapshot across collection listing, scoped read, and full-library check.
pub(crate) struct ZoteroSyncSession {
    orig_dir: PathBuf,
    snapshot: Option<ZoteroBackupSnapshot>,
}

impl ZoteroSyncSession {
    pub(crate) fn new(orig_dir: &Path) -> Self {
        Self {
            orig_dir: orig_dir.to_path_buf(),
            snapshot: None,
        }
    }

    fn effective_dir(&self) -> &Path {
        self.snapshot
            .as_ref()
            .map(|s| s.dir.as_path())
            .unwrap_or(self.orig_dir.as_path())
    }

    fn ensure_snapshot(&mut self) -> Result<&Path, String> {
        if self.snapshot.is_none() {
            let snap = capture_zotero_backup_snapshot(&self.orig_dir)?;
            self.snapshot = Some(snap);
        }
        Ok(self.effective_dir())
    }

    pub(crate) fn list_collections(
        &mut self,
        library_ids: Option<&[i64]>,
    ) -> Result<sqlite::CollectionListing, String> {
        match sqlite::list_collections(self.effective_dir(), library_ids) {
            Ok(listing) => Ok(listing),
            Err(first_err) => {
                if self.snapshot.is_some() || !self.orig_dir.join("zotero.sqlite").is_file() {
                    return Err(first_err.to_string());
                }
                let snap_dir = self
                    .ensure_snapshot()
                    .map_err(|backup_err| format!("{first_err}; backup fallback failed: {backup_err}"))?
                    .to_path_buf();
                sqlite::list_collections(&snap_dir, library_ids).map_err(|e| e.to_string())
            }
        }
    }

    pub(crate) fn read_library(
        &mut self,
        opts: &paperforge_zotero::LibraryOptions,
    ) -> Result<paperforge_zotero::ZoteroLibrary, String> {
        match sqlite::read_library(self.effective_dir(), opts) {
            Ok(lib) => Ok(lib),
            Err(first_err) => {
                if self.snapshot.is_some() || !self.orig_dir.join("zotero.sqlite").is_file() {
                    return Err(first_err.to_string());
                }
                let snap_dir = self
                    .ensure_snapshot()
                    .map_err(|backup_err| format!("{first_err}; backup fallback failed: {backup_err}"))?
                    .to_path_buf();
                sqlite::read_library(&snap_dir, opts).map_err(|e| e.to_string())
            }
        }
    }
}

pub(crate) fn list_collections_lock_free(
    dir: &Path,
    library_ids: Option<&[i64]>,
) -> Result<sqlite::CollectionListing, String> {
    match sqlite::list_collections(dir, library_ids) {
        Ok(listing) => Ok(listing),
        Err(first_err) => {
            if !dir.join("zotero.sqlite").is_file() {
                return Err(first_err.to_string());
            }
            let snap = capture_zotero_backup_snapshot(dir)
                .map_err(|backup_err| format!("{first_err}; backup fallback failed: {backup_err}"))?;
            sqlite::list_collections(&snap.dir, library_ids).map_err(|e| e.to_string())
        }
    }
}

pub(crate) fn read_library_lock_free(
    dir: &Path,
    opts: &paperforge_zotero::LibraryOptions,
) -> Result<paperforge_zotero::ZoteroLibrary, String> {
    match sqlite::read_library(dir, opts) {
        Ok(lib) => Ok(lib),
        Err(first_err) => {
            if !dir.join("zotero.sqlite").is_file() {
                return Err(first_err.to_string());
            }
            let snap = capture_zotero_backup_snapshot(dir)
                .map_err(|backup_err| format!("{first_err}; backup fallback failed: {backup_err}"))?;
            sqlite::read_library(&snap.dir, opts).map_err(|e| e.to_string())
        }
    }
}

/// Run a read-only SQLite closure against `<dir>/zotero.sqlite`, automatically
/// falling back to a lock-free RAII online backup snapshot if Zotero holds an
/// active WAL write lock (avoiding Windows `ERROR_LOCK_VIOLATION`).
pub(crate) fn with_zotero_sqlite_readonly<T, F>(dir: &Path, mut f: F) -> Result<T, String>
where
    F: FnMut(&Connection) -> Result<T, String>,
{
    let db_path = dir.join("zotero.sqlite");
    if !db_path.is_file() {
        return Err(format!("zotero.sqlite not found in {}", dir.display()));
    }
    let open_ro = |p: &Path| -> Result<Connection, String> {
        let conn = Connection::open_with_flags(
            p,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("open zotero.sqlite read-only: {e}"))?;
        let _ = conn.busy_timeout(Duration::from_millis(1500));
        Ok(conn)
    };
    match open_ro(&db_path).and_then(|conn| f(&conn)) {
        Ok(val) => Ok(val),
        Err(first_err) => {
            let snap = capture_zotero_backup_snapshot(dir)
                .map_err(|backup_err| format!("{first_err}; backup fallback failed: {backup_err}"))?;
            let conn = open_ro(&snap.dir.join("zotero.sqlite"))?;
            f(&conn)
        }
    }
}

fn non_empty_str<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = params
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s);
        }
    }
    None
}

fn is_safe_paper_key(key: &str) -> bool {
    !key.is_empty()
        && !key.contains('\0')
        && !key.contains('/')
        && !key.contains('\\')
        && key != "."
        && key != ".."
        && !key.contains("..")
}

fn resolve_ocr_artifact(ocr_dir: &Path, filename: &str) -> Option<PathBuf> {
    crate::ocr_artifact::resolve_ocr_artifact(ocr_dir, filename)
}

fn resolve_ocr_dir_from_params(params: &Value) -> Result<PathBuf, Value> {
    if let Some(dir) = non_empty_str(params, &["ocr_dir"]) {
        return Ok(PathBuf::from(dir));
    }
    let vault = non_empty_str(params, &["vault"]);
    let key = non_empty_str(params, &["key", "paper_key"]);
    match (vault, key) {
        (Some(v), Some(k)) => {
            if !is_safe_paper_key(k) {
                return Err(pf_err(
                    "native.ground.quote",
                    "INVALID_KEY",
                    "Paper key contains forbidden path characters.",
                    json!({ "key": k }),
                    &[],
                ));
            }
            Ok(resolve_engine_dir(Path::new(v)).join("ocr").join(k))
        }
        _ => Err(pf_err(
            "native.ground.quote",
            "INVALID_PARAMS",
            "Provide 'ocr_dir' or both 'vault' and 'key'.",
            json!({}),
            &[
                "Pass 'ocr_dir' pointing directly to a paper's OCR directory.",
                "Or pass 'vault' and 'key' to resolve '<engine_dir>/ocr/<key>'.",
            ],
        )),
    }
}

/// Ground a quote, object ID (`figure_id` / `table_id`), or `anchor_id` against
/// a paper's structured OCR artifacts (`blocks.structured.jsonl` plus optional
/// `figure_inventory.json` and `table_inventory.json`).
pub fn handle_native_ground_quote(params: &Value) -> Value {
    let ocr_dir = match resolve_ocr_dir_from_params(params) {
        Ok(dir) => dir,
        Err(err) => return err,
    };

    let quote = non_empty_str(params, &["quote"]).unwrap_or("");
    let object_id = non_empty_str(params, &["object_id", "figure_id", "table_id"]).unwrap_or("");
    let anchor_id = non_empty_str(params, &["anchor_id"]).unwrap_or("");
    if quote.is_empty() && object_id.is_empty() && anchor_id.is_empty() {
        return pf_err(
            "native.ground.quote",
            "INVALID_PARAMS",
            "Provide at least one of 'quote', 'object_id'/'figure_id'/'table_id', or 'anchor_id'.",
            json!({}),
            &[],
        );
    }

    let blocks_path = crate::ocr_artifact::resolve_structured_blocks(&ocr_dir);
    let fig_inv_path = crate::ocr_artifact::resolve_figure_inventory(&ocr_dir);
    let tbl_inv_path = crate::ocr_artifact::resolve_table_inventory(&ocr_dir);

    if blocks_path.is_none() && fig_inv_path.is_none() && tbl_inv_path.is_none() {
        return pf_err(
            "native.ground.quote",
            "OCR_ARTIFACTS_NOT_FOUND",
            "No blocks.structured.jsonl or object inventory found in OCR directory.",
            json!({ "ocr_dir": ocr_dir.to_string_lossy() }),
            &["Run OCR for this paper before grounding."],
        );
    }

    let blocks = match blocks_path {
        Some(ref p) => match load_blocks_jsonl(p) {
            Ok(b) => b,
            Err(e) => {
                return pf_err(
                    "native.ground.quote",
                    "OCR_BLOCKS_LOAD_FAILED",
                    &format!("Failed to load blocks.structured.jsonl: {e}"),
                    json!({ "path": p.to_string_lossy() }),
                    &[],
                );
            }
        },
        None => Vec::new(),
    };

    let mut objects = Vec::new();
    if let Some(ref p) = fig_inv_path {
        match load_inventory_json(p, ObjectKind::Figure) {
            Ok(mut entries) => objects.append(&mut entries),
            Err(e) => {
                return pf_err(
                    "native.ground.quote",
                    "OBJECT_INVENTORY_LOAD_FAILED",
                    &format!("Failed to load figure_inventory.json: {e}"),
                    json!({ "path": p.to_string_lossy() }),
                    &[],
                );
            }
        }
    }
    if let Some(ref p) = tbl_inv_path {
        match load_inventory_json(p, ObjectKind::Table) {
            Ok(mut entries) => objects.append(&mut entries),
            Err(e) => {
                return pf_err(
                    "native.ground.quote",
                    "OBJECT_INVENTORY_LOAD_FAILED",
                    &format!("Failed to load table_inventory.json: {e}"),
                    json!({ "path": p.to_string_lossy() }),
                    &[],
                );
            }
        }
    }

    let index = GroundingIndex::build(blocks, objects);
    let page_hint = params
        .get("page_hint")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .filter(|&p| p > 0);
    let section_hint = non_empty_str(params, &["section_hint"]).unwrap_or("");
    let strict_verify = params
        .get("strict_verify")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let req = GroundRequest {
        quote: quote.to_string(),
        figure_id: object_id.to_string(),
        anchor_id: anchor_id.to_string(),
        page_hint,
        section_hint: section_hint.to_string(),
        strict_verify,
    };

    match index.ground(&req) {
        Ok(result) => pf_ok(
            "native.ground.quote",
            json!({
                "ocr_dir": ocr_dir.to_string_lossy(),
                "indexed_blocks": index.block_count(),
                "indexed_objects": index.object_count(),
                "result": result,
            }),
        ),
        Err(e) => pf_err(
            "native.ground.quote",
            "GROUNDING_FAILED",
            &e.to_string(),
            json!({
                "ocr_dir": ocr_dir.to_string_lossy(),
                "indexed_blocks": index.block_count(),
                "indexed_objects": index.object_count(),
            }),
            &[],
        ),
    }
}

/// Discover the Zotero data directory, `zotero.sqlite` path, linked attachment
/// base path, and (when `vault` is provided) vault-relative location status.
pub fn handle_native_zotero_discover(params: &Value) -> Value {
    let vault = non_empty_str(params, &["vault"]).map(PathBuf::from);
    let configured_dir =
        non_empty_str(params, &["zotero_data_dir", "zotero_dir"]).map(PathBuf::from);

    let (location_status, detected_dir, junction_path, target_dir) = if let Some(ref vp) = vault {
        match detect_zotero_location(vp, configured_dir.as_deref()) {
            ZoteroLocationStatus::InsideVault { zotero_dir } => {
                ("inside_vault", Some(zotero_dir), None, None)
            }
            ZoteroLocationStatus::OutsideWithJunction {
                junction_path,
                target_dir,
            } => (
                "outside_with_junction",
                Some(target_dir.clone()),
                Some(junction_path),
                Some(target_dir),
            ),
            ZoteroLocationStatus::OutsideNoJunction { zotero_dir } => {
                ("outside_no_junction", Some(zotero_dir), None, None)
            }
            ZoteroLocationStatus::Missing => ("missing", None, None, None),
        }
    } else {
        let candidate = configured_dir.or_else(env_or_auto_detect_zotero_data_dir);
        let valid = candidate.filter(|d| d.join("zotero.sqlite").is_file());
        if let Some(dir) = valid {
            ("detected", Some(dir), None, None)
        } else {
            ("missing", None, None, None)
        }
    };

    let base_attachment_path = detected_dir
        .as_deref()
        .and_then(|d| read_zotero_base_attachment_path(Some(d)))
        .or_else(|| read_zotero_base_attachment_path(None));
    let sqlite_path = detected_dir.as_ref().map(|d| d.join("zotero.sqlite"));

    pf_ok(
        "native.zotero.discover",
        json!({
            "found": detected_dir.is_some(),
            "location_status": location_status,
            "zotero_data_dir": detected_dir.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "sqlite_path": sqlite_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "base_attachment_path": base_attachment_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "junction_path": junction_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "target_dir": target_dir.as_ref().map(|p| p.to_string_lossy().into_owned()),
        }),
    )
}

/// Read the Zotero collection hierarchy using a lock-free RAII SQLite snapshot.
pub fn handle_native_zotero_collections(params: &Value, vault: Option<&Path>) -> Value {
    let explicit_dir =
        non_empty_str(params, &["zotero_data_dir", "zotero_dir"]).map(PathBuf::from);
    let vault_cfg_dir = if explicit_dir.is_none() {
        vault.and_then(|v| {
            crate::config_ops::load_canonical_config(v)
                .ok()
                .and_then(|cfg| {
                    cfg.doc
                        .get("zotero_data_dir")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from)
                })
        })
    } else {
        None
    };
    let zotero_dir = explicit_dir
        .or(vault_cfg_dir)
        .or_else(env_or_auto_detect_zotero_data_dir);

    let Some(dir) = zotero_dir else {
        return pf_err(
            "native.zotero.collections",
            "ZOTERO_NOT_FOUND",
            "Could not auto-detect a Zotero data directory containing zotero.sqlite.",
            json!({}),
            &["Pass 'zotero_data_dir' explicitly or ensure Zotero is installed."],
        );
    };

    let library_ids: Option<Vec<i64>> = params.get("library_ids").and_then(|v| {
        v.as_array().map(|arr| {
            arr.iter()
                .filter_map(Value::as_i64)
                .collect::<Vec<_>>()
        })
    });

    match list_collections_lock_free(&dir, library_ids.as_deref()) {
        Ok(listing) => {
            if !listing.found {
                return pf_err(
                    "native.zotero.collections",
                    "ZOTERO_SQLITE_NOT_FOUND",
                    "zotero.sqlite was not found in the specified directory.",
                    json!({ "zotero_data_dir": dir.to_string_lossy() }),
                    &["Verify 'zotero_data_dir' points to the folder containing zotero.sqlite."],
                );
            }
            pf_ok(
                "native.zotero.collections",
                json!({
                    "found": true,
                    "snapshot_mode": "lock_free_ro",
                    "zotero_data_dir": listing.zotero_dir.to_string_lossy(),
                    "total_papers": listing.total_papers,
                    "count": listing.collections.len(),
                    "collections": listing.collections,
                }),
            )
        }
        Err(e) => pf_err(
            "native.zotero.collections",
            "ZOTERO_READ_FAILED",
            &format!("Failed to read Zotero collections via lock-free snapshot: {e}"),
            json!({ "zotero_data_dir": dir.to_string_lossy() }),
            &[],
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sdk_bridge::SdkBridge;
    use paperforge_sdk::ToolCommand;
    use rusqlite::Connection;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf-native-engines-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn seed_ocr_dir(dir: &Path) {
        let structure = dir.join("structure");
        fs::create_dir_all(&structure).expect("create structure dir");

        let blocks = [
            json!({
                "block_id": "1",
                "page": 1,
                "role": "text",
                "text": "Mean sensitivity reached 94.2% across the external validation cohort.",
                "bbox": [0.1, 0.2, 0.9, 0.3],
                "section_path": "Abstract"
            }),
            json!({
                "block_id": "2",
                "page": 2,
                "role": "text",
                "text": "All patients provided written informed consent prior to imaging.",
                "bbox": [0.1, 0.15, 0.85, 0.25],
                "section_path": "Methods"
            }),
        ];
        let body = blocks
            .iter()
            .map(|v| serde_json::to_string(v).expect("serialize block"))
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(structure.join("blocks.structured.jsonl"), format!("{body}\n"))
            .expect("write blocks.structured.jsonl");

        let fig_inv = json!({
            "matched_figures": [
                {
                    "figure_id": "figure_001",
                    "label": "Fig 1",
                    "page": 3,
                    "bbox": [0.12, 0.18, 0.88, 0.62],
                    "caption_text": "Fig. 1. ROC curves for external validation.",
                    "status": "matched",
                    "confidence": 0.98
                }
            ]
        });
        fs::write(
            structure.join("figure_inventory.json"),
            serde_json::to_string_pretty(&fig_inv).expect("serialize fig_inv"),
        )
        .expect("write figure_inventory.json");
    }

    fn seed_zotero_sqlite(dir: &Path) {
        let db_path = dir.join("zotero.sqlite");
        let conn = Connection::open(&db_path).expect("create zotero.sqlite");
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
             CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
             CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER NOT NULL, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
             CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
             CREATE TABLE collections (
                 collectionID INTEGER PRIMARY KEY,
                 collectionName TEXT NOT NULL,
                 parentCollectionID INTEGER,
                 key TEXT NOT NULL,
                 libraryID INTEGER NOT NULL
             );
             CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
             CREATE TABLE collectionItems (collectionID INTEGER NOT NULL, itemID INTEGER NOT NULL);

             INSERT INTO libraries VALUES (1, 'user');
             INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
             INSERT INTO items VALUES (1, 1, 'ITEM0001', 1), (2, 1, 'ITEM0002', 1), (3, 1, 'ITEM0003', 1), (4, 2, 'ATT00001', 1);
             INSERT INTO deletedItems VALUES (3);

             INSERT INTO collections VALUES (10, 'Radiology', NULL, 'COLROOT1', 1);
             INSERT INTO collections VALUES (11, 'MRI', 10, 'COLSUB01', 1);
             INSERT INTO collectionItems VALUES (10, 1), (11, 2), (11, 3);",
        )
        .expect("seed zotero schema");
        drop(conn);
    }

    #[test]
    fn ground_quote_resolves_verbatim_text_and_fig_1_object() {
        let dir = make_temp_dir("ground");
        seed_ocr_dir(&dir);

        // 1. Quote grounding
        let quote_resp = handle_native_ground_quote(&json!({
            "ocr_dir": dir.to_string_lossy(),
            "quote": "Mean sensitivity reached 94.2% across the external validation cohort.",
            "page_hint": 1,
            "section_hint": "Abstract",
            "strict_verify": true
        }));
        assert_eq!(quote_resp["ok"], true, "quote_resp={quote_resp}");
        assert_eq!(quote_resp["command"], "native.ground.quote");
        assert_eq!(quote_resp["data"]["indexed_blocks"], 2);
        assert_eq!(quote_resp["data"]["indexed_objects"], 1);
        let qres = &quote_resp["data"]["result"];
        assert_eq!(qres["status"], "exact", "qres={qres}");
        assert_eq!(qres["page"], 1);
        assert!(
            qres["rects"].as_array().is_some_and(|r| !r.is_empty()),
            "expected non-empty rects: {qres}"
        );

        // 2. Object grounding via `Fig 1` alias
        let fig_resp = handle_native_ground_quote(&json!({
            "ocr_dir": dir.to_string_lossy(),
            "object_id": "Fig 1"
        }));
        assert_eq!(fig_resp["ok"], true, "fig_resp={fig_resp}");
        let fres = &fig_resp["data"]["result"];
        assert_eq!(fres["status"], "exact", "fres={fres}");
        assert_eq!(fres["stage"], "exact_object");
        assert_eq!(fres["page"], 3);
        assert_eq!(fres["figure_id"], "figure_001");
        assert!(
            fres["rects"].as_array().is_some_and(|r| !r.is_empty()),
            "expected non-empty figure rects: {fres}"
        );

        // 3. Vault + key resolution
        let vault = make_temp_dir("ground-vault");
        let paper_ocr = vault.join(".paperforge").join("ocr").join("KEY123");
        seed_ocr_dir(&paper_ocr);
        let vk_resp = handle_native_ground_quote(&json!({
            "vault": vault.to_string_lossy(),
            "key": "KEY123",
            "figure_id": "Fig 1"
        }));
        assert_eq!(vk_resp["ok"], true, "vk_resp={vk_resp}");
        assert_eq!(vk_resp["data"]["result"]["page"], 3);

        // 4. Reject path-traversal key
        let bad_key = handle_native_ground_quote(&json!({
            "vault": vault.to_string_lossy(),
            "key": "../escape",
            "quote": "hello"
        }));
        assert_eq!(bad_key["ok"], false);
        assert_eq!(bad_key["error"]["code"], "INVALID_KEY");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn zotero_discover_and_collections_use_lock_free_snapshot() {
        let dir = make_temp_dir("zotero");
        let vault = dir.join("vault");
        let zot_dir = vault.join(".paperforge").join("Zotero");
        fs::create_dir_all(&zot_dir).expect("create zotero dir");
        seed_zotero_sqlite(&zot_dir);

        // Verify discover classifies in-vault Zotero dir cleanly.
        let disc = handle_native_zotero_discover(&json!({
            "vault": vault.to_string_lossy()
        }));
        assert_eq!(disc["ok"], true, "disc={disc}");
        assert_eq!(disc["data"]["found"], true);
        assert_eq!(disc["data"]["location_status"], "inside_vault");

        // Verify collections reads hierarchy via lock-free RAII snapshot and excludes deleted item 3.
        let cols_resp = handle_native_zotero_collections(
            &json!({
                "zotero_data_dir": zot_dir.to_string_lossy()
            }),
            None,
        );
        assert_eq!(cols_resp["ok"], true, "cols_resp={cols_resp}");
        assert_eq!(cols_resp["data"]["found"], true);
        assert_eq!(cols_resp["data"]["snapshot_mode"], "lock_free_ro");
        assert_eq!(cols_resp["data"]["total_papers"], 2);
        assert_eq!(cols_resp["data"]["count"], 2);

        let cols = cols_resp["data"]["collections"]
            .as_array()
            .expect("collections array");
        let root = cols
            .iter()
            .find(|c| c["key"] == "COLROOT1")
            .expect("root collection");
        assert_eq!(root["name"], "Radiology");
        assert_eq!(root["path"], "Radiology");
        assert_eq!(root["direct_item_count"], 1);
        assert_eq!(root["item_count"], 2);
        assert_eq!(root["top_level"], true);

        let sub = cols
            .iter()
            .find(|c| c["key"] == "COLSUB01")
            .expect("sub collection");
        assert_eq!(sub["name"], "MRI");
        assert_eq!(sub["parent_key"], "COLROOT1");
        assert_eq!(sub["path"], "Radiology/MRI");
        assert_eq!(sub["direct_item_count"], 1);
        assert_eq!(sub["item_count"], 1);
        assert_eq!(sub["top_level"], false);

        // Missing directory returns structured pf_err.
        let missing = handle_native_zotero_collections(
            &json!({
                "zotero_data_dir": dir.join("missing").to_string_lossy()
            }),
            None,
        );
        assert_eq!(missing["ok"], false);
        assert_eq!(missing["error"]["code"], "ZOTERO_SQLITE_NOT_FOUND");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_ocr_artifact_searches_derived_then_structure_then_root() {
        let dir = make_temp_dir("artifact-order");
        let name = "blocks.structured.jsonl";

        assert_eq!(resolve_ocr_artifact(&dir, name), None);

        // Flat root fallback.
        let root_file = dir.join(name);
        fs::write(&root_file, "{}\n").expect("write root file");
        assert_eq!(resolve_ocr_artifact(&dir, name), Some(root_file.clone()));

        // structure/ beats root.
        let structure_dir = dir.join("structure");
        fs::create_dir_all(&structure_dir).expect("create structure dir");
        let structure_file = structure_dir.join(name);
        fs::write(&structure_file, "{}\n").expect("write structure file");
        assert_eq!(
            resolve_ocr_artifact(&dir, name),
            Some(structure_file.clone())
        );

        // derived/ beats structure/ and root.
        let derived_dir = dir.join("derived");
        fs::create_dir_all(&derived_dir).expect("create derived dir");
        let derived_file = derived_dir.join(name);
        fs::write(&derived_file, "{}\n").expect("write derived file");
        assert_eq!(resolve_ocr_artifact(&dir, name), Some(derived_file));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ground_quote_works_on_paperforge_ocr_rs_derived_fixture() {
        let dir = make_temp_dir("ground-derived");
        let derived = dir.join("derived");
        fs::create_dir_all(&derived).expect("create derived dir");

        let blocks = [json!({
            "doc_id": "DOCRS1",
            "block_id": "b1",
            "page": 1,
            "text": "The zero-Python native pipeline achieved 96.4% specificity on the test set.",
            "bbox": { "x0": 0.1, "y0": 0.2, "x1": 0.9, "y1": 0.3, "space": "normalized" },
            "role": "text",
            "zone": "body",
            "reading_order": 0,
            "_object_owner_id": null,
            "_object_owner_family": null,
            "_object_association_reason": null,
            "_object_consumed": false,
            "heading_level": null,
            "confidence": 0.99
        })];
        let body = blocks
            .iter()
            .map(|v| serde_json::to_string(v).expect("serialize block"))
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(derived.join("blocks.structured.jsonl"), format!("{body}\n"))
            .expect("write derived blocks.structured.jsonl");

        let fig_inv = json!({
            "matched_figures": [
                {
                    "figure_id": "figure_001",
                    "figure_number": 1,
                    "page": 2,
                    "legend_block_id": "b2",
                    "asset_block_ids": ["b3"],
                    "inner_text_block_ids": [],
                    "text": "Fig. 1. Calibration curve for the native model.",
                    "crop_bbox": { "x0": 0.1, "y0": 0.15, "x1": 0.9, "y1": 0.65, "space": "normalized" },
                    "image_path": "objects/figure_001.png",
                    "association_status": "matched",
                    "confidence": 0.95
                }
            ]
        });
        fs::write(
            derived.join("figure_inventory.json"),
            serde_json::to_string_pretty(&fig_inv).expect("serialize fig_inv"),
        )
        .expect("write derived figure_inventory.json");

        let tbl_inv = json!({
            "tables": [
                {
                    "table_id": "table_001",
                    "table_number": 1,
                    "page": 3,
                    "caption_block_id": "b4",
                    "asset_block_ids": ["b5"],
                    "caption_text": "Table 1. Baseline patient characteristics.",
                    "crop_bbox": { "x0": 0.08, "y0": 0.12, "x1": 0.92, "y1": 0.48, "space": "normalized" },
                    "assistive_text": "<table><tr><th>Metric</th><th>Value</th></tr></table>",
                    "has_asset": true,
                    "status": "matched",
                    "confidence": 0.97
                }
            ]
        });
        fs::write(
            derived.join("table_inventory.json"),
            serde_json::to_string_pretty(&tbl_inv).expect("serialize tbl_inv"),
        )
        .expect("write derived table_inventory.json");

        // Verbatim quote grounding from derived/blocks.structured.jsonl.
        let quote_resp = handle_native_ground_quote(&json!({
            "ocr_dir": dir.to_string_lossy(),
            "quote": "The zero-Python native pipeline achieved 96.4% specificity on the test set.",
            "page_hint": 1,
            "strict_verify": true
        }));
        assert_eq!(quote_resp["ok"], true, "quote_resp={quote_resp}");
        assert_eq!(quote_resp["data"]["indexed_blocks"], 1);
        assert_eq!(quote_resp["data"]["result"]["status"], "exact");
        assert_eq!(quote_resp["data"]["result"]["page"], 1);

        // Assert indexed_objects includes both figure_001 and table_001 using
        // paperforge-ground v0.2.1 SpaceBBox / crop_bbox / text / figure_number support.
        let fig_resp = handle_native_ground_quote(&json!({
            "ocr_dir": dir.to_string_lossy(),
            "object_id": "Fig 1"
        }));
        assert_eq!(fig_resp["ok"], true, "fig_resp={fig_resp}");
        assert_eq!(
            fig_resp["data"]["indexed_objects"], 2,
            "fig_resp={fig_resp}"
        );
        assert_eq!(
            fig_resp["data"]["result"]["status"], "exact",
            "fig_resp={fig_resp}"
        );
        assert_eq!(fig_resp["data"]["result"]["page"], 2);
        assert_eq!(fig_resp["data"]["result"]["figure_id"], "figure_001");

        let tbl_resp = handle_native_ground_quote(&json!({
            "ocr_dir": dir.to_string_lossy(),
            "table_id": "Table 1"
        }));
        assert_eq!(tbl_resp["ok"], true, "tbl_resp={tbl_resp}");
        assert_eq!(
            tbl_resp["data"]["result"]["status"], "exact",
            "tbl_resp={tbl_resp}"
        );
        assert_eq!(tbl_resp["data"]["result"]["page"], 3);
        assert_eq!(tbl_resp["data"]["result"]["figure_id"], "table_001");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sdk_bridge_remains_strictly_ocr_only() {
        let bridge = SdkBridge::with_ocr_command(ToolCommand::new("nonexistent-paperforge-ocr"));
        assert_eq!(bridge.registered_tools(), vec!["ocr".to_string()]);
        let managed = SdkBridge::new_managed();
        assert_eq!(managed.registered_tools(), vec!["ocr".to_string()]);
    }

    #[test]
    fn zotero_lock_free_snapshot_succeeds_under_active_wal_write_lock() {
        let dir = make_temp_dir("wal-lock");
        let db_path = dir.join("zotero.sqlite");
        let writer = Connection::open(&db_path).expect("open writer");
        writer
            .execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
                 CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
                 CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER NOT NULL, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
                 CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
                 CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT NOT NULL, parentCollectionID INTEGER, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
                 CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
                 CREATE TABLE collectionItems (collectionID INTEGER NOT NULL, itemID INTEGER NOT NULL);
                 CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
                 CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE itemData (itemID INTEGER NOT NULL, fieldID INTEGER NOT NULL, valueID INTEGER NOT NULL);
                 CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT NOT NULL);
                 CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER DEFAULT 0);
                 CREATE TABLE itemCreators (itemID INTEGER NOT NULL, creatorID INTEGER NOT NULL, creatorTypeID INTEGER NOT NULL, orderIndex INTEGER NOT NULL);
                 CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
                 CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL);
                 CREATE TABLE itemTags (itemID INTEGER NOT NULL, tagID INTEGER NOT NULL);
                 INSERT INTO libraries VALUES (1, 'user');
                 INSERT INTO itemTypes VALUES (1, 'journalArticle');
                 INSERT INTO collections VALUES (1, 'Oncology', NULL, 'COL00001', 1);
                 INSERT INTO items VALUES (1, 1, 'KEYWAL01', 1);
                 INSERT INTO collectionItems VALUES (1, 1);",
            )
            .expect("seed zotero db");
        writer.execute_batch("BEGIN IMMEDIATE; INSERT INTO tags VALUES (1, 'locked');").expect("lock wal");
        let listing = list_collections_lock_free(&dir, None).expect("collections must read lock-free");
        assert!(listing.found);
        assert_eq!(listing.collections.len(), 1);
        assert_eq!(listing.collections[0].name, "Oncology");
        writer.execute_batch("ROLLBACK;").ok();
        drop(writer);
        let _ = fs::remove_dir_all(&dir);
    }
}
