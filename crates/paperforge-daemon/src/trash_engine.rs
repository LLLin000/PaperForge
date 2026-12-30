//! Atomic batch Trash engine (`TrashBatch`) + automatic legacy flat-manifest
//! rollup + 4-worker parallel purge/restore + windowed listing.
//!
//! Cross-platform (Windows / macOS / Linux): normalizes path separators, skips
//! OS junk files (`.DS_Store`, `Thumbs.db`, `desktop.ini`), supports `EXDEV`
//! cross-mount move fallback, and enforces canonical `.paperforge/trash`
//! containment before any destructive delete.

use crate::fs_arena::{is_os_junk_name, is_reparse_or_symlink, sys_time_to_unix};
use crate::platform::MutexRecoverExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static BATCH_COUNTER: AtomicU64 = AtomicU64::new(1);

fn utc_stamp_compact() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Civil date/time from unix seconds (Howard Hinnant algorithm)
    let z = (secs / 86400) as i64 + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let yr = y + if m <= 2 { 1 } else { 0 };
    let rem = secs % 86400;
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    let ss = rem % 60;
    format!("{yr:04}{m:02}{d:02}-{hh:02}{mm:02}{ss:02}")
}

fn utc_iso_date(stamp_or_iso: &str) -> String {
    if stamp_or_iso.len() >= 10 && stamp_or_iso.as_bytes()[4] == b'-' {
        return stamp_or_iso[..10].to_string();
    }
    if stamp_or_iso.len() >= 8 && stamp_or_iso.bytes().take(8).all(|b| b.is_ascii_digit()) {
        return format!(
            "{}-{}-{}",
            &stamp_or_iso[0..4],
            &stamp_or_iso[4..6],
            &stamp_or_iso[6..8]
        );
    }
    "unknown".to_string()
}

pub fn dir_disk_bytes(path: &Path) -> u64 {
    let Ok(md) = fs::symlink_metadata(path) else {
        return 0;
    };
    if is_reparse_or_symlink(path, &md) {
        return 0;
    }
    if md.is_file() {
        return md.len();
    }
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(rd) = fs::read_dir(&cur) else {
            continue;
        };
        for ent in rd.flatten() {
            let ep = ent.path();
            let Ok(emd) = fs::symlink_metadata(&ep) else {
                continue;
            };
            if is_reparse_or_symlink(&ep, &emd) {
                continue;
            }
            if emd.is_dir() {
                stack.push(ep);
            } else {
                total += emd.len();
            }
        }
    }
    total
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for ent in fs::read_dir(src)? {
        let ent = ent?;
        let sp = ent.path();
        let dp = dst.join(ent.file_name());
        let md = fs::symlink_metadata(&sp)?;
        if is_reparse_or_symlink(&sp, &md) {
            continue;
        }
        if md.is_dir() {
            copy_dir_recursive(&sp, &dp)?;
        } else {
            fs::copy(&sp, &dp)?;
        }
    }
    Ok(())
}

fn is_cross_device_err(e: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        if e.raw_os_error() == Some(18) {
            return true;
        }
    }
    #[cfg(windows)]
    {
        if e.raw_os_error() == Some(17) {
            return true;
        }
    }
    e.to_string().to_ascii_lowercase().contains("cross-device")
}

/// Cross-device safe move (`fs::rename` fast path -> copy + verify + remove ONLY on `EXDEV`).
pub fn move_with_fallback(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let Some(p) = dst.parent() {
        fs::create_dir_all(p)?;
    }
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(e) => {
            if !is_cross_device_err(&e) {
                return Err(e);
            }
            let md = fs::symlink_metadata(src)?;
            if is_reparse_or_symlink(src, &md) {
                return Err(e);
            }
            if md.is_dir() {
                copy_dir_recursive(src, dst)?;
                fs::remove_dir_all(src)?;
            } else {
                let src_len = md.len();
                let copied = fs::copy(src, dst)?;
                if copied != src_len {
                    let _ = fs::remove_file(dst);
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        format!("cross-device copy size mismatch ({copied} != {src_len})"),
                    ));
                }
                fs::remove_file(src)?;
            }
            Ok(())
        }
    }
}

fn remove_dir_if_effectively_empty(dir: &Path) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut junk = Vec::new();
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().into_owned();
        if is_os_junk_name(&name) {
            junk.push(ent.path());
        } else {
            return;
        }
    }
    for j in junk {
        let _ = fs::remove_file(j);
    }
    let _ = fs::remove_dir(dir);
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TrashEntryItem {
    pub trash_id: String,
    pub group_id: String,
    pub category: String,
    pub display_name: String,
    pub paper_key: String,
    pub trashed_at: String,
    pub original_path: String,
    pub payload_path: String,
    pub manifest_dir: Option<PathBuf>,
    pub bytes: u64,
    pub is_batch_entry: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BatchMeta {
    pub batch_id: String,
    pub operation: String,
    pub group: String,
    pub category: String,
    pub display_name: String,
    pub created_at: String,
    pub item_count: u64,
    pub total_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BatchNdjsonEntry {
    pub entry_id: String,
    pub display_name: String,
    pub paper_key: String,
    pub original_path: String,
    pub payload_rel: String,
    pub bytes: u64,
}

#[derive(Clone, Debug)]
pub struct TrashGroup {
    pub group_id: String,
    pub display_name: String,
    pub category: String,
    pub created_at: String,
    pub date_label: String,
    pub item_count: u64,
    pub total_bytes: u64,
    pub is_batch: bool,
    pub batch_dir: Option<PathBuf>,
    pub sample_keys: Vec<String>,
    pub single_trash_id: Option<String>,
    pub items: Vec<TrashEntryItem>,
}

#[derive(Clone, Debug, Default)]
pub struct TrashIndex {
    pub total_items: u64,
    pub total_bytes: u64,
    pub groups: Vec<TrashGroup>,
}

fn category_zh_label(cat: &str) -> &'static str {
    match cat {
        "page_cache" => "页面缓存清理",
        "backups" => "历史备份清理",
        _ => "存储移入清理",
    }
}

impl TrashIndex {
    pub fn scan(engine_root: &Path) -> Self {
        let trash_root = engine_root.join("trash");
        let Ok(top_rd) = fs::read_dir(&trash_root) else {
            return Self::default();
        };

        let mut batch_groups: Vec<TrashGroup> = Vec::new();
        let mut legacy_buckets: BTreeMap<(String, String), Vec<TrashEntryItem>> = BTreeMap::new();

        let mut dirs: Vec<PathBuf> = top_rd
            .flatten()
            .filter(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                !is_os_junk_name(&name) && e.file_type().map(|t| t.is_dir()).unwrap_or(false)
            })
            .map(|e| e.path())
            .collect();
        dirs.sort_by(|a, b| b.file_name().cmp(&a.file_name()));

        for dir in dirs {
            let dname = dir
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();

            // Case 1: New atomic TrashBatch (`batch-<stamp>-<id>/batch.json`)
            if dname.starts_with("batch-") && dir.join("batch.json").is_file() {
                if let Ok(raw) = fs::read_to_string(dir.join("batch.json")) {
                    if let Ok(meta) = serde_json::from_str::<BatchMeta>(&raw) {
                        let mut items = Vec::new();
                        let mut sample_keys = Vec::new();
                        let mut seen_keys = HashSet::new();
                        if let Ok(f) = File::open(dir.join("entries.ndjson")) {
                            for line in BufReader::new(f).lines().map_while(Result::ok) {
                                if line.trim().is_empty() {
                                    continue;
                                }
                                if let Ok(ent) = serde_json::from_str::<BatchNdjsonEntry>(&line) {
                                    if !ent.paper_key.is_empty()
                                        && seen_keys.insert(ent.paper_key.clone())
                                        && sample_keys.len() < 5
                                    {
                                        sample_keys.push(ent.paper_key.clone());
                                    }
                                    let payload_abs = dir.join(&ent.payload_rel);
                                    items.push(TrashEntryItem {
                                        trash_id: ent.entry_id,
                                        group_id: meta.batch_id.clone(),
                                        category: meta.category.clone(),
                                        display_name: ent.display_name,
                                        paper_key: ent.paper_key,
                                        trashed_at: meta.created_at.clone(),
                                        original_path: ent.original_path,
                                        payload_path: payload_abs.to_string_lossy().into_owned(),
                                        manifest_dir: None,
                                        bytes: ent.bytes,
                                        is_batch_entry: true,
                                    });
                                }
                            }
                        }
                        let item_count = if !items.is_empty() {
                            items.len() as u64
                        } else {
                            meta.item_count
                        };
                        let total_bytes = if !items.is_empty() {
                            items.iter().map(|i| i.bytes).sum()
                        } else {
                            meta.total_bytes
                        };
                        batch_groups.push(TrashGroup {
                            group_id: meta.batch_id,
                            display_name: meta.display_name,
                            category: meta.category,
                            date_label: utc_iso_date(&meta.created_at),
                            created_at: meta.created_at,
                            item_count,
                            total_bytes,
                            is_batch: true,
                            batch_dir: Some(dir),
                            sample_keys,
                            single_trash_id: None,
                            items,
                        });
                        continue;
                    }
                }
            }

            // Case 2: Legacy stamp folders (`YYYYMMDD/` -> `<item_id>/manifest.json`)
            // Collect item directories first, then parse manifest.json in 4-thread parallel below
            let Ok(entries_rd) = fs::read_dir(&dir) else {
                continue;
            };
            let mut legacy_dirs: Vec<(String, String, PathBuf)> = Vec::new();
            for ent in entries_rd.flatten() {
                let ename = ent.file_name().to_string_lossy().into_owned();
                if is_os_junk_name(&ename) || !ent.file_type().map(|t| t.is_dir()).unwrap_or(false)
                {
                    continue;
                }
                legacy_dirs.push((dname.clone(), ename, ent.path()));
            }
            if !legacy_dirs.is_empty() {
                let queue = Mutex::new(legacy_dirs);
                let parsed: Mutex<Vec<TrashEntryItem>> = Mutex::new(Vec::new());
                let workers = 4;
                thread::scope(|s| {
                    for _ in 0..workers {
                        s.spawn(|| {
                            let mut local = Vec::new();
                            loop {
                                let next = { queue.lock_recover().pop() };
                                let Some((stamp_name, ename, ed)) = next else { break };
                                let mf_path = ed.join("manifest.json");
                                let Ok(raw) = fs::read_to_string(&mf_path) else {
                                    continue;
                                };
                                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                                    continue;
                                };
                                let trash_id = val
                                    .get("trash_id")
                                    .and_then(|v| v.as_str())
                                    .map(String::from)
                                    .unwrap_or_else(|| ename.clone());
                                let op = val
                                    .get("operation")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let cat = val
                                    .get("category")
                                    .and_then(|v| v.as_str())
                                    .map(String::from)
                                    .unwrap_or_else(|| {
                                        if op.contains("ocr_page_cache") {
                                            "page_cache".to_string()
                                        } else if op.contains("backup") {
                                            "backups".to_string()
                                        } else {
                                            "other".to_string()
                                        }
                                    });
                                let orig = val
                                    .get("original_path")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let payload = val
                                    .get("trash_path")
                                    .and_then(|v| v.as_str())
                                    .map(String::from)
                                    .unwrap_or_else(|| ed.join("payload").to_string_lossy().into_owned());
                                let disp = val
                                    .get("display_name")
                                    .and_then(|v| v.as_str())
                                    .map(String::from)
                                    .unwrap_or_else(|| {
                                        Path::new(&orig)
                                            .file_name()
                                            .map(|s| s.to_string_lossy().into_owned())
                                            .unwrap_or_else(|| trash_id.clone())
                                    });
                                let bytes = val
                                    .get("bytes")
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or_else(|| dir_disk_bytes(Path::new(&payload)));
                                let trashed_at = val
                                    .get("trashed_at")
                                    .and_then(|v| v.as_str())
                                    .map(String::from)
                                    .unwrap_or_else(|| utc_iso_date(&stamp_name));
                                let date_label = utc_iso_date(if !trashed_at.is_empty() {
                                    &trashed_at
                                } else {
                                    &stamp_name
                                });
                                let gid = format!("legacy:{cat}:{date_label}");
                                local.push(TrashEntryItem {
                                    trash_id,
                                    group_id: gid,
                                    category: cat,
                                    display_name: disp,
                                    paper_key: val
                                        .get("paper_key")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                    trashed_at,
                                    original_path: orig,
                                    payload_path: payload,
                                    manifest_dir: Some(ed),
                                    bytes,
                                    is_batch_entry: false,
                                });
                            }
                            if !local.is_empty() {
                                parsed.lock_recover().extend(local);
                            }
                        });
                    }
                });
                for it in parsed.into_inner_recover() {
                    legacy_buckets
                        .entry((it.trashed_at.clone().chars().take(10).collect(), it.category.clone()))
                        .or_default()
                        .push(it);
                }
            }
        }

        let mut groups = batch_groups;
        for ((date_label, cat), items) in legacy_buckets.into_iter().rev() {
            let gid = format!("legacy:{cat}:{date_label}");
            let total_bytes: u64 = items.iter().map(|i| i.bytes).sum();
            let item_count = items.len() as u64;
            let mut sample_keys = Vec::new();
            let mut seen = HashSet::new();
            for it in &items {
                if !it.paper_key.is_empty() && seen.insert(it.paper_key.clone()) {
                    sample_keys.push(it.paper_key.clone());
                    if sample_keys.len() >= 5 {
                        break;
                    }
                }
            }
            let single_trash_id = if item_count == 1 {
                Some(items[0].trash_id.clone())
            } else {
                None
            };
            let display_name = if item_count == 1 {
                items[0].display_name.clone()
            } else {
                format!("{}（{}）", category_zh_label(&cat), date_label)
            };
            let created_at = items
                .first()
                .map(|i| i.trashed_at.clone())
                .unwrap_or_else(|| date_label.clone());
            groups.push(TrashGroup {
                group_id: gid,
                display_name,
                category: cat,
                created_at,
                date_label,
                item_count,
                total_bytes,
                is_batch: false,
                batch_dir: None,
                sample_keys,
                single_trash_id,
                items,
            });
        }

        groups.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        let total_items: u64 = groups.iter().map(|g| g.item_count).sum();
        let total_bytes: u64 = groups.iter().map(|g| g.total_bytes).sum();
        Self {
            total_items,
            total_bytes,
            groups,
        }
    }

    pub fn summary_json(&self) -> Value {
        let groups_json: Vec<Value> = self
            .groups
            .iter()
            .take(100)
            .map(|g| {
                json!({
                    "group_id": g.group_id,
                    "display_name": g.display_name,
                    "category": g.category,
                    "created_at": g.created_at,
                    "date_label": g.date_label,
                    "item_count": g.item_count,
                    "total_bytes": g.total_bytes,
                    "is_batch": g.is_batch,
                    "sample_keys": g.sample_keys,
                    "single_trash_id": g.single_trash_id,
                    "can_restore": true,
                })
            })
            .collect();
        json!({
            "total_items": self.total_items,
            "total_bytes": self.total_bytes,
            "group_count": self.groups.len(),
            "groups": groups_json,
        })
    }

    pub fn save_checkpoint(&self, engine_root: &Path) {
        let cp = self.summary_json();
        let path = engine_root.join("cache").join("trash-checkpoint-v1.json");
        if let Ok(bytes) = serde_json::to_vec(&cp) {
            let _ = crate::platform::atomic_write_bytes(&path, &bytes);
        }
    }

    pub fn load_checkpoint(engine_root: &Path) -> Option<Self> {
        let path = engine_root.join("cache").join("trash-checkpoint-v1.json");
        let raw = fs::read(path).ok()?;
        let val: Value = serde_json::from_slice(&raw).ok()?;
        let total_items = val.get("total_items").and_then(|v| v.as_u64()).unwrap_or(0);
        let total_bytes = val.get("total_bytes").and_then(|v| v.as_u64()).unwrap_or(0);
        let mut groups = Vec::new();
        if let Some(arr) = val.get("groups").and_then(|v| v.as_array()) {
            for g in arr {
                let gid = g
                    .get("group_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let is_batch = g.get("is_batch").and_then(|v| v.as_bool()).unwrap_or(false);
                let batch_dir = if is_batch
                    && !gid.is_empty()
                    && !gid.contains('/')
                    && !gid.contains('\\')
                    && !gid.contains("..")
                {
                    let cand = engine_root.join("trash").join(&gid);
                    cand.is_dir().then_some(cand)
                } else {
                    None
                };
                groups.push(TrashGroup {
                    group_id: gid,
                    display_name: g.get("display_name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    category: g.get("category").and_then(|v| v.as_str()).unwrap_or("other").to_string(),
                    created_at: g.get("created_at").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    date_label: g.get("date_label").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    item_count: g.get("item_count").and_then(|v| v.as_u64()).unwrap_or(0),
                    total_bytes: g.get("total_bytes").and_then(|v| v.as_u64()).unwrap_or(0),
                    is_batch,
                    batch_dir,
                    sample_keys: g
                        .get("sample_keys")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                        .unwrap_or_default(),
                    single_trash_id: g.get("single_trash_id").and_then(|v| v.as_str()).map(String::from),
                    items: Vec::new(),
                });
            }
        }
        Some(Self {
            total_items,
            total_bytes,
            groups,
        })
    }

    pub fn list_group_items(
        &self,
        group_id: &str,
        query: &str,
        offset: usize,
        limit: usize,
    ) -> Value {
        let q = query.trim().to_ascii_lowercase();
        let mut matched: Vec<&TrashEntryItem> = Vec::new();
        for g in &self.groups {
            if !group_id.is_empty() && group_id != "all" && g.group_id != group_id {
                continue;
            }
            for it in &g.items {
                if !q.is_empty()
                    && !it.display_name.to_ascii_lowercase().contains(&q)
                    && !it.paper_key.to_ascii_lowercase().contains(&q)
                    && !it.original_path.to_ascii_lowercase().contains(&q)
                {
                    continue;
                }
                matched.push(it);
            }
        }
        let total = matched.len();
        let page_limit = limit.clamp(1, 500);
        let items: Vec<Value> = matched
            .into_iter()
            .skip(offset)
            .take(page_limit)
            .map(|it| {
                json!({
                    "trash_id": it.trash_id,
                    "group_id": it.group_id,
                    "category": it.category,
                    "display_name": it.display_name,
                    "paper_key": it.paper_key,
                    "trashed_at": it.trashed_at,
                    "original_path": it.original_path,
                    "bytes": it.bytes,
                })
            })
            .collect();
        json!({
            "group_id": group_id,
            "total": total,
            "offset": offset,
            "limit": page_limit,
            "items": items,
        })
    }
}

/// Move a batch of files/dirs into ONE atomic `TrashBatch` directory inside
/// `.paperforge/trash/batch-<ts>-<id>/`. Calls `on_progress(done, total, done_bytes, total_bytes, path, moved, failed)`.
pub fn quarantine_into_batch<F>(
    engine_root: &Path,
    targets: Vec<(PathBuf, String, u64)>, // (abs_path, paper_key, est_bytes)
    operation: &str,
    category: &str,
    display_name: &str,
    cancel: &AtomicBool,
    mut on_progress: F,
) -> (u64, u64, Vec<String>, Option<String>)
where
    F: FnMut(u64, u64, u64, u64, &str, u64, u64),
{
    let total_files = targets.len() as u64;
    let total_bytes: u64 = targets.iter().map(|(_, _, b)| *b).sum();
    if total_files == 0 {
        return (0, 0, Vec::new(), None);
    }

    let seq = BATCH_COUNTER.fetch_add(1, Ordering::Relaxed);
    let stamp = utc_stamp_compact();
    let batch_id = format!("batch-{stamp}-{:04x}", (seq & 0xffff));
    let batch_dir = engine_root.join("trash").join(&batch_id);
    if let Err(e) = fs::create_dir_all(batch_dir.join("payload")) {
        return (0, total_files, vec![e.to_string()], None);
    }
    let ndjson_path = batch_dir.join("entries.ndjson");
    let Ok(nd_file) = File::create(&ndjson_path) else {
        return (0, total_files, vec!["cannot create entries.ndjson".into()], None);
    };
    let mut writer = BufWriter::new(nd_file);

    let mut done_f = 0u64;
    let mut done_b = 0u64;
    let mut moved = 0u64;
    let mut failed = 0u64;
    let mut moved_bytes = 0u64;
    let mut errs = Vec::new();
    let mut last_emit = Instant::now();

    for (idx, (src, pkey, est_bytes)) in targets.into_iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let sz = if est_bytes > 0 { est_bytes } else { dir_disk_bytes(&src) };
        let fname = src
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| format!("item_{idx}"));
        let bucket = format!("{:02x}", idx & 0xff);
        let payload_rel = format!("payload/{bucket}/{idx:06}_{fname}");
        let dst = batch_dir.join(&payload_rel);

        match move_with_fallback(&src, &dst) {
            Ok(()) => {
                moved += 1;
                moved_bytes += sz;
                let rec = BatchNdjsonEntry {
                    entry_id: format!("{batch_id}:{idx}"),
                    display_name: fname,
                    paper_key: pkey,
                    original_path: src.to_string_lossy().into_owned(),
                    payload_rel,
                    bytes: sz,
                };
                if let Ok(line) = serde_json::to_string(&rec) {
                    let _ = writeln!(writer, "{line}");
                }
            }
            Err(e) => {
                failed += 1;
                if errs.len() < 10 {
                    errs.push(e.to_string());
                }
            }
        }

        done_f += 1;
        done_b += sz;
        if last_emit.elapsed() >= Duration::from_millis(100) || done_f == total_files {
            last_emit = Instant::now();
            on_progress(
                done_f,
                total_files,
                done_b,
                total_bytes,
                &src.to_string_lossy(),
                moved,
                failed,
            );
        }
    }

    let _ = writer.flush();
    drop(writer);

    if moved == 0 {
        let _ = fs::remove_dir_all(&batch_dir);
        return (0, failed, errs, None);
    }

    let created_at = format!(
        "{:.0}",
        sys_time_to_unix(SystemTime::now())
    );
    let _ = created_at;
    let iso_now = format!(
        "{}-{}-{}T{}:{}:{}Z",
        &stamp[0..4],
        &stamp[4..6],
        &stamp[6..8],
        &stamp[9..11],
        &stamp[11..13],
        &stamp[13..15]
    );
    let meta = BatchMeta {
        batch_id: batch_id.clone(),
        operation: operation.to_string(),
        group: category.to_string(),
        category: category.to_string(),
        display_name: display_name.to_string(),
        created_at: iso_now,
        item_count: moved,
        total_bytes: moved_bytes,
    };
    match serde_json::to_vec_pretty(&meta) {
        Ok(bytes) => {
            if let Err(e) =
                crate::platform::atomic_write_bytes(&batch_dir.join("batch.json"), &bytes)
            {
                if errs.len() < 10 {
                    errs.push(format!("failed to write batch.json for {batch_id}: {e}"));
                }
            }
        }
        Err(e) => {
            if errs.len() < 10 {
                errs.push(format!("failed to serialize batch.json for {batch_id}: {e}"));
            }
        }
    }

    (moved, failed, errs, Some(batch_id))
}

#[derive(Clone, Debug)]
pub enum PurgeTarget {
    BatchDir(PathBuf, u64, String),
    LegacyItem {
        manifest_dir: PathBuf,
        bytes: u64,
        label: String,
    },
}

/// Parallel 4-worker fail-closed Trash purge. Validates canonical containment inside
/// `<engine_root>/trash` for every item before removal.
pub fn purge_targets_parallel<F>(
    engine_root: &Path,
    targets: Vec<PurgeTarget>,
    cancel: &AtomicBool,
    mut on_progress: F,
) -> (u64, u64, u64, Vec<String>)
where
    F: FnMut(u64, u64, u64, u64, &str, u64, u64),
{
    let total_files = targets.len() as u64;
    let total_bytes: u64 = targets
        .iter()
        .map(|t| match t {
            PurgeTarget::BatchDir(_, b, _) => *b,
            PurgeTarget::LegacyItem { bytes, .. } => *bytes,
        })
        .sum();
    if total_files == 0 {
        return (0, 0, 0, Vec::new());
    }
    let Ok(canon_trash) = fs::canonicalize(engine_root.join("trash")) else {
        return (0, total_files, 0, vec!["trash root missing".into()]);
    };

    let done_f = AtomicU64::new(0);
    let done_b = AtomicU64::new(0);
    let moved = AtomicU64::new(0);
    let failed = AtomicU64::new(0);
    let freed = AtomicU64::new(0);
    let errs: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let last_label: Mutex<String> = Mutex::new(String::new());
    let parent_stamps: Mutex<HashSet<PathBuf>> = Mutex::new(HashSet::new());

    let queue = Mutex::new(targets);
    let workers = total_files.min(4).max(1) as usize;
    let emitter_done = AtomicBool::new(false);

    thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| loop {
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                let next = { queue.lock_recover().pop() };
                let Some(target) = next else { break };
                let (path, sz, lbl, maybe_stamp) = match target {
                    PurgeTarget::BatchDir(p, b, l) => (p, b, l, None),
                    PurgeTarget::LegacyItem {
                        manifest_dir,
                        bytes,
                        label,
                    } => {
                        let stamp = manifest_dir.parent().map(Path::to_path_buf);
                        (manifest_dir, bytes, label, stamp)
                    }
                };
                let res: Result<(), String> = (|| {
                    let cm = fs::canonicalize(&path).map_err(|e| e.to_string())?;
                    if cm == canon_trash || !cm.starts_with(&canon_trash) {
                        return Err("refusing purge outside trash root".into());
                    }
                    fs::remove_dir_all(&cm).map_err(|e| e.to_string())?;
                    Ok(())
                })();
                match res {
                    Ok(()) => {
                        moved.fetch_add(1, Ordering::Relaxed);
                        freed.fetch_add(sz, Ordering::Relaxed);
                        if let Some(st) = maybe_stamp {
                            parent_stamps.lock_recover().insert(st);
                        }
                    }
                    Err(e) => {
                        failed.fetch_add(1, Ordering::Relaxed);
                        let mut eg = errs.lock_recover();
                        if eg.len() < 10 {
                            eg.push(e);
                        }
                    }
                }
                done_f.fetch_add(1, Ordering::Relaxed);
                done_b.fetch_add(sz, Ordering::Relaxed);
                *last_label.lock_recover() = lbl;
            });
        }

        while !emitter_done.load(Ordering::Relaxed) {
            let df = done_f.load(Ordering::Relaxed);
            let db = done_b.load(Ordering::Relaxed);
            let mv = moved.load(Ordering::Relaxed);
            let fl = failed.load(Ordering::Relaxed);
            let lbl = last_label.lock_recover().clone();
            on_progress(df, total_files, db, total_bytes, &lbl, mv, fl);
            if df >= total_files || cancel.load(Ordering::Relaxed) {
                emitter_done.store(true, Ordering::Relaxed);
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
    });

    for stamp_dir in parent_stamps.into_inner_recover() {
        remove_dir_if_effectively_empty(&stamp_dir);
    }

    (
        moved.load(Ordering::Relaxed),
        failed.load(Ordering::Relaxed),
        freed.load(Ordering::Relaxed),
        errs.into_inner_recover(),
    )
}

pub fn restore_entries<F>(
    engine_root: &Path,
    items: Vec<TrashEntryItem>,
    cancel: &AtomicBool,
    mut on_progress: F,
) -> (u64, u64, Vec<String>)
where
    F: FnMut(u64, u64, u64, u64, &str, u64, u64),
{
    let total_files = items.len() as u64;
    let total_bytes: u64 = items.iter().map(|i| i.bytes).sum();
    if total_files == 0 {
        return (0, 0, Vec::new());
    }
    let Ok(canon_trash) = fs::canonicalize(engine_root.join("trash")) else {
        return (0, total_files, vec!["trash root missing".into()]);
    };

    let mut done_f = 0u64;
    let mut done_b = 0u64;
    let mut moved = 0u64;
    let mut failed = 0u64;
    let mut errs = Vec::new();
    let mut last_emit = Instant::now();
    let mut touched_batches: HashMap<String, HashSet<String>> = HashMap::new();

    let canon_eng = fs::canonicalize(engine_root).ok();
    let canon_vault = canon_eng.as_ref().and_then(|e| e.parent().map(Path::to_path_buf));

    for it in items {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let res: Result<(), String> = (|| {
            if it.original_path.trim().is_empty() {
                return Err("missing original_path".into());
            }
            let src = PathBuf::from(&it.payload_path);
            let canon_src = fs::canonicalize(&src).map_err(|e| e.to_string())?;
            if !canon_src.starts_with(&canon_trash) {
                return Err("refusing restore outside trash root".into());
            }
            let dst = PathBuf::from(&it.original_path);
            if dst
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return Err(format!("PATH_ESCAPE: refusing restore path with '..': {}", dst.display()));
            }
            if let Ok(md) = fs::symlink_metadata(&dst) {
                if is_reparse_or_symlink(&dst, &md) {
                    return Err(format!("UNSAFE_PATH: refusing symlink destination: {}", dst.display()));
                }
                return Err(format!("destination already exists: {}", dst.display()));
            }
            // Verify destination parent resolves inside vault root (or engine root) without symlink escape.
            if let Some(ref allowed_root) = canon_vault.as_ref().or(canon_eng.as_ref()) {
                let mut probe = dst.parent();
                let mut checked = false;
                while let Some(p) = probe {
                    if let Ok(md) = fs::symlink_metadata(p) {
                        if is_reparse_or_symlink(p, &md) {
                            return Err(format!(
                                "UNSAFE_PATH: refusing symlink ancestor on restore: {}",
                                p.display()
                            ));
                        }
                        if let Ok(cp) = fs::canonicalize(p) {
                            if !cp.starts_with(allowed_root) {
                                return Err(format!(
                                    "PATH_ESCAPE: refusing restore outside vault boundary: {}",
                                    dst.display()
                                ));
                            }
                            checked = true;
                            break;
                        }
                    }
                    probe = p.parent();
                }
                if !checked && !dst.starts_with(allowed_root) {
                    return Err(format!(
                        "PATH_ESCAPE: refusing restore outside vault boundary: {}",
                        dst.display()
                    ));
                }
            }
            move_with_fallback(&canon_src, &dst).map_err(|e| e.to_string())?;
            if let Some(ref mdir) = it.manifest_dir {
                let _ = fs::remove_dir_all(mdir);
                if let Some(p) = mdir.parent() {
                    remove_dir_if_effectively_empty(p);
                }
            } else if it.is_batch_entry {
                touched_batches
                    .entry(it.group_id.clone())
                    .or_default()
                    .insert(it.trash_id.clone());
            }
            Ok(())
        })();
        match res {
            Ok(()) => moved += 1,
            Err(e) => {
                failed += 1;
                if errs.len() < 10 {
                    errs.push(e);
                }
            }
        }
        done_f += 1;
        done_b += it.bytes;
        if last_emit.elapsed() >= Duration::from_millis(100) || done_f == total_files {
            last_emit = Instant::now();
            on_progress(
                done_f,
                total_files,
                done_b,
                total_bytes,
                &it.display_name,
                moved,
                failed,
            );
        }
    }

    // Rewrite affected batch manifests / prune emptied batches
    for (batch_id, restored_ids) in touched_batches {
        let batch_dir = engine_root.join("trash").join(&batch_id);
        let nd_path = batch_dir.join("entries.ndjson");
        let Ok(f) = File::open(&nd_path) else {
            continue;
        };
        let mut remaining: Vec<BatchNdjsonEntry> = Vec::new();
        for line in BufReader::new(f).lines().map_while(Result::ok) {
            if let Ok(ent) = serde_json::from_str::<BatchNdjsonEntry>(&line) {
                if !restored_ids.contains(&ent.entry_id) {
                    remaining.push(ent);
                }
            }
        }
        if remaining.is_empty() {
            if let Err(e) = fs::remove_dir_all(&batch_dir) {
                if errs.len() < 10 {
                    errs.push(format!("failed to remove emptied trash batch {batch_id}: {e}"));
                }
            }
        } else {
            let mut nd_bytes = Vec::new();
            for ent in &remaining {
                if let Ok(l) = serde_json::to_string(ent) {
                    nd_bytes.extend_from_slice(l.as_bytes());
                    nd_bytes.push(b'\n');
                }
            }
            if let Err(e) = crate::platform::atomic_write_bytes(&nd_path, &nd_bytes) {
                if errs.len() < 10 {
                    errs.push(format!(
                        "failed to update entries.ndjson for {batch_id}: {e}"
                    ));
                }
            }
            if let Ok(raw) = fs::read_to_string(batch_dir.join("batch.json")) {
                if let Ok(mut meta) = serde_json::from_str::<BatchMeta>(&raw) {
                    meta.item_count = remaining.len() as u64;
                    meta.total_bytes = remaining.iter().map(|r| r.bytes).sum();
                    match serde_json::to_vec_pretty(&meta) {
                        Ok(bytes) => {
                            if let Err(e) = crate::platform::atomic_write_bytes(
                                &batch_dir.join("batch.json"),
                                &bytes,
                            ) {
                                if errs.len() < 10 {
                                    errs.push(format!(
                                        "failed to update batch.json for {batch_id}: {e}"
                                    ));
                                }
                            }
                        }
                        Err(e) => {
                            if errs.len() < 10 {
                                errs.push(format!(
                                    "failed to serialize batch.json for {batch_id}: {e}"
                                ));
                            }
                        }
                    }
                }
            }
        }
    }

    (moved, failed, errs)
}

/// Permanently remove specific `entry_id`s inside a `TrashBatch` directory,
/// rewriting `entries.ndjson` + `batch.json` or removing the batch if empty.
pub fn purge_batch_entries(
    engine_root: &Path,
    batch_id: &str,
    entry_ids: &HashSet<String>,
) -> (u64, u64, u64, Vec<String>) {
    let Ok(canon_trash) = fs::canonicalize(engine_root.join("trash")) else {
        return (0, entry_ids.len() as u64, 0, vec!["trash root missing".into()]);
    };
    let batch_dir = engine_root.join("trash").join(batch_id);
    let Ok(canon_batch) = fs::canonicalize(&batch_dir) else {
        return (0, entry_ids.len() as u64, 0, vec!["batch dir missing".into()]);
    };
    if canon_batch == canon_trash || !canon_batch.starts_with(&canon_trash) {
        return (0, entry_ids.len() as u64, 0, vec!["refusing purge outside trash root".into()]);
    }
    let nd_path = canon_batch.join("entries.ndjson");
    let Ok(f) = File::open(&nd_path) else {
        return (0, entry_ids.len() as u64, 0, vec!["entries.ndjson missing".into()]);
    };

    let mut moved = 0u64;
    let mut failed = 0u64;
    let mut freed = 0u64;
    let mut errs = Vec::new();
    let mut remaining: Vec<BatchNdjsonEntry> = Vec::new();

    for line in BufReader::new(f).lines().map_while(Result::ok) {
        let Ok(ent) = serde_json::from_str::<BatchNdjsonEntry>(&line) else {
            continue;
        };
        if !entry_ids.contains(&ent.entry_id) {
            remaining.push(ent);
            continue;
        }
        let payload = canon_batch.join(&ent.payload_rel);
        let res: Result<(), String> = (|| {
            let cp = fs::canonicalize(&payload).map_err(|e| e.to_string())?;
            if !cp.starts_with(&canon_batch) {
                return Err("refusing purge outside batch".into());
            }
            if cp.is_dir() {
                fs::remove_dir_all(&cp).map_err(|e| e.to_string())?;
            } else {
                fs::remove_file(&cp).map_err(|e| e.to_string())?;
            }
            Ok(())
        })();
        match res {
            Ok(()) => {
                moved += 1;
                freed += ent.bytes;
            }
            Err(e) => {
                failed += 1;
                if errs.len() < 10 {
                    errs.push(e);
                }
                remaining.push(ent);
            }
        }
    }

    if remaining.is_empty() {
        let _ = fs::remove_dir_all(&canon_batch);
    } else if moved > 0 {
        let mut nd_bytes = Vec::new();
        for ent in &remaining {
            if let Ok(l) = serde_json::to_string(ent) {
                nd_bytes.extend_from_slice(l.as_bytes());
                nd_bytes.push(b'\n');
            }
        }
        if let Err(e) = crate::platform::atomic_write_bytes(&nd_path, &nd_bytes) {
            if errs.len() < 10 {
                errs.push(format!(
                    "failed to update entries.ndjson for {batch_id}: {e}"
                ));
            }
        }
        if let Ok(raw) = fs::read_to_string(canon_batch.join("batch.json")) {
            if let Ok(mut meta) = serde_json::from_str::<BatchMeta>(&raw) {
                meta.item_count = remaining.len() as u64;
                meta.total_bytes = remaining.iter().map(|r| r.bytes).sum();
                match serde_json::to_vec_pretty(&meta) {
                    Ok(bytes) => {
                        if let Err(e) = crate::platform::atomic_write_bytes(
                            &canon_batch.join("batch.json"),
                            &bytes,
                        ) {
                            if errs.len() < 10 {
                                errs.push(format!(
                                    "failed to update batch.json for {batch_id}: {e}"
                                ));
                            }
                        }
                    }
                    Err(e) => {
                        if errs.len() < 10 {
                            errs.push(format!(
                                "failed to serialize batch.json for {batch_id}: {e}"
                            ));
                        }
                    }
                }
            }
        }
    }

    (moved, failed, freed, errs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quarantine_batch_rollup_and_parallel_purge() {
        let dir = std::env::temp_dir().join(format!("pf-trash-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("ocr/K1/pages")).unwrap();
        let f1 = dir.join("ocr/K1/pages/page_001.png");
        let f2 = dir.join("ocr/K1/pages/page_002.png");
        fs::write(&f1, &[1u8; 64]).unwrap();
        fs::write(&f2, &[2u8; 32]).unwrap();

        let cancel = AtomicBool::new(false);
        let (moved, failed, errs, bid) = quarantine_into_batch(
            &dir,
            vec![(f1.clone(), "K1".into(), 64), (f2.clone(), "K1".into(), 32)],
            "ocr_page_cache_quarantine",
            "page_cache",
            "页面缓存清理",
            &cancel,
            |_, _, _, _, _, _, _| {},
        );
        assert_eq!(moved, 2);
        assert_eq!(failed, 0, "errs={errs:?}");
        assert!(bid.is_some());

        let idx = TrashIndex::scan(&dir);
        assert_eq!(idx.total_items, 2);
        assert_eq!(idx.total_bytes, 96);
        assert_eq!(idx.groups.len(), 1);
        assert!(idx.groups[0].is_batch);

        // Restore one item cleanly
        let one = vec![idx.groups[0].items[0].clone()];
        let (rm, rf, rerr) = restore_entries(&dir, one, &cancel, |_, _, _, _, _, _, _| {});
        assert_eq!(rm, 1);
        assert_eq!(rf, 0, "rerr={rerr:?}");
        assert!(f1.is_file() || f2.is_file());

        let idx2 = TrashIndex::scan(&dir);
        assert_eq!(idx2.total_items, 1);

        // Single-entry purge inside TrashBatch
        let bid_str = bid.unwrap();
        let mut del_ids = HashSet::new();
        del_ids.insert(idx2.groups[0].items[0].trash_id.clone());
        let (pm, pf, freed, perr) = purge_batch_entries(&dir, &bid_str, &del_ids);
        assert_eq!(pm, 1);
        assert_eq!(pf, 0, "perr={perr:?}");
        assert!(freed > 0);
        assert_eq!(TrashIndex::scan(&dir).total_items, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_flat_items_auto_rollup_into_group() {
        let dir = std::env::temp_dir().join(format!("pf-trash-legacy-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        for i in 0..5 {
            let mdir = dir.join("trash/20261212").join(format!("item_{i}"));
            fs::create_dir_all(mdir.join("payload")).unwrap();
            fs::write(mdir.join("payload/p.png"), &[9u8; 10]).unwrap();
            let mf = json!({
                "trash_id": format!("t{i}"),
                "operation": "ocr_page_cache_quarantine",
                "category": "page_cache",
                "paper_key": "K99",
                "trashed_at": "2026-12-12T10:00:00Z",
                "original_path": format!("/tmp/page_{i}.png"),
                "trash_path": mdir.join("payload/p.png").to_string_lossy(),
                "bytes": 10
            });
            fs::write(mdir.join("manifest.json"), mf.to_string()).unwrap();
        }
        let idx = TrashIndex::scan(&dir);
        assert_eq!(idx.total_items, 5);
        assert_eq!(idx.total_bytes, 50);
        assert_eq!(idx.groups.len(), 1);
        assert_eq!(idx.groups[0].group_id, "legacy:page_cache:2026-12-12");
        assert_eq!(idx.groups[0].item_count, 5);

        let page = idx.list_group_items("legacy:page_cache:2026-12-12", "", 1, 2);
        assert_eq!(page["total"], 5);
        assert_eq!(page["items"].as_array().unwrap().len(), 2);

        let targets: Vec<PurgeTarget> = idx.groups[0]
            .items
            .iter()
            .filter_map(|it| {
                it.manifest_dir.clone().map(|md| PurgeTarget::LegacyItem {
                    manifest_dir: md,
                    bytes: it.bytes,
                    label: it.display_name.clone(),
                })
            })
            .collect();
        let cancel = AtomicBool::new(false);
        let (pm, pf, freed, _) = purge_targets_parallel(&dir, targets, &cancel, |_, _, _, _, _, _, _| {});
        assert_eq!(pm, 5);
        assert_eq!(pf, 0);
        assert_eq!(freed, 50);
        assert_eq!(TrashIndex::scan(&dir).total_items, 0);
        let _ = fs::remove_dir_all(&dir);
    }
}
