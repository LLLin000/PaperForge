//! Arena-indexed in-memory VFS (`FsArena`) with pure bottom-up aggregation,
//! warm checkpoint persistence, and self-write echo suppression.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const CHECKPOINT_REL: &str = "cache/fs-checkpoint-v1.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum ComponentId {
    OcrRaw = 0,
    OcrPages = 1,
    OcrDerived = 2,
    OcrVersions = 3,
    OcrBackups = 4,
    Database = 5,
    DatabaseBackups = 6,
    Annotations = 7,
    IndexJson = 8,
    Backups = 9,
    Trash = 10,
    Cache = 11,
    Other = 12,
}

impl ComponentId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OcrRaw => "ocr_raw",
            Self::OcrPages => "ocr_pages",
            Self::OcrDerived => "ocr_derived",
            Self::OcrVersions => "ocr_versions",
            Self::OcrBackups => "ocr_backups",
            Self::Database => "database",
            Self::DatabaseBackups => "database_backups",
            Self::Annotations => "annotations",
            Self::IndexJson => "index_json",
            Self::Backups => "backups",
            Self::Trash => "trash",
            Self::Cache => "cache",
            Self::Other => "other",
        }
    }

    pub fn safety(self) -> SafetyClass {
        match self {
            Self::OcrRaw | Self::Annotations => SafetyClass::Permanent,
            Self::OcrPages | Self::Cache => SafetyClass::Cache,
            Self::OcrVersions
            | Self::OcrBackups
            | Self::DatabaseBackups
            | Self::Backups
            | Self::Trash => SafetyClass::Recovery,
            Self::OcrDerived | Self::Database | Self::IndexJson | Self::Other => {
                SafetyClass::Rebuildable
            }
        }
    }

    pub fn bucket(self) -> &'static str {
        match self {
            Self::OcrPages | Self::Cache => "cache",
            Self::OcrVersions
            | Self::OcrBackups
            | Self::DatabaseBackups
            | Self::Backups => "backups",
            Self::Trash => "trash",
            _ => "library",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::OcrRaw => "OCR 原始结果 / Raw OCR",
            Self::OcrPages => "整页栅格 / Page rasters",
            Self::OcrDerived => "OCR 派生层 / Derived (structure, figures, fulltext)",
            Self::OcrVersions => "全文版本快照 / Version snapshots",
            Self::OcrBackups => "OCR 备份 / OCR backups",
            Self::Database => "检索数据库 / Search database",
            Self::DatabaseBackups => "数据库备份 / Database backups",
            Self::Annotations => "批注 / Annotations",
            Self::IndexJson => "索引与状态 / Index & state JSON",
            Self::Backups => "引擎备份 / Engine backups",
            Self::Trash => "回收站 / Trash",
            Self::Cache => "缓存 / Cache",
            Self::Other => "其他 / Other",
        }
    }

    pub const ALL: [Self; 13] = [
        Self::OcrRaw,
        Self::OcrPages,
        Self::OcrDerived,
        Self::OcrVersions,
        Self::OcrBackups,
        Self::Database,
        Self::DatabaseBackups,
        Self::Annotations,
        Self::IndexJson,
        Self::Backups,
        Self::Trash,
        Self::Cache,
        Self::Other,
    ];
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum SafetyClass {
    Permanent = 0,
    Rebuildable = 1,
    Cache = 2,
    Recovery = 3,
}

impl SafetyClass {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Permanent => "permanent",
            Self::Rebuildable => "rebuildable",
            Self::Cache => "cache",
            Self::Recovery => "recovery",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[repr(u8)]
pub enum PageCacheKind {
    #[default]
    None = 0,
    ValidPng = 1,
    DamagedPng = 2,
    ProviderOther = 3,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PageCacheStats {
    pub valid_png_pages: u64,
    pub valid_png_bytes: u64,
    pub damaged_png_pages: u64,
    pub damaged_png_bytes: u64,
    pub other_pages: u64,
    pub other_bytes: u64,
}

impl PageCacheStats {
    pub fn total_bytes(&self) -> u64 {
        self.valid_png_bytes + self.damaged_png_bytes + self.other_bytes
    }
    pub fn total_pages(&self) -> u64 {
        self.valid_png_pages + self.damaged_png_pages + self.other_pages
    }
    pub fn add(&mut self, rhs: &Self) {
        self.valid_png_pages += rhs.valid_png_pages;
        self.valid_png_bytes += rhs.valid_png_bytes;
        self.damaged_png_pages += rhs.damaged_png_pages;
        self.damaged_png_bytes += rhs.damaged_png_bytes;
        self.other_pages += rhs.other_pages;
        self.other_bytes += rhs.other_bytes;
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PaperStorageStats {
    pub permanent_bytes: u64,
    pub rebuildable_bytes: u64,
    pub cache_bytes: u64,
    pub recovery_bytes: u64,
    pub valid_png_pages: u64,
    pub valid_png_bytes: u64,
    pub damaged_png_pages: u64,
    pub damaged_png_bytes: u64,
    pub other_page_bytes: u64,
    pub total_files: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct AggStats {
    pub total_bytes: u64,
    pub total_files: u64,
    pub by_component: BTreeMap<String, (u64, u64)>,
    pub page_cache: PageCacheStats,
    pub by_paper: HashMap<String, PaperStorageStats>,
}

#[derive(Clone, Debug)]
pub struct FsNode {
    pub id: u32,
    pub parent: u32,
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub bytes: u64,
    pub files: u64,
    pub mtime: f64,
    pub component: ComponentId,
    pub safety: SafetyClass,
    pub page_cache_kind: PageCacheKind,
    pub paper_key: String,
    pub protected_conflict: bool,
    pub children: Vec<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CheckpointDirEntry {
    name: String,
    rel_path: String,
    is_dir: bool,
    bytes: u64,
    files: u64,
    mtime: f64,
    component: ComponentId,
    protected_conflict: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FsCheckpoint {
    pub version: u32,
    pub created_at: f64,
    pub root_mtime: f64,
    pub agg: AggStats,
    top_entries: Vec<CheckpointDirEntry>,
}

#[derive(Default)]
pub struct EchoSuppressor {
    active_ops: AtomicUsize,
    suppressed_prefixes: Mutex<HashSet<String>>,
}

impl EchoSuppressor {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn begin_bulk(&self, prefix: &str) {
        self.active_ops.fetch_add(1, Ordering::AcqRel);
        if !prefix.is_empty() {
            self.suppressed_prefixes
                .lock()
                .unwrap()
                .insert(prefix.to_string());
        }
    }

    pub fn end_bulk(&self, prefix: &str) {
        let prev = self.active_ops.fetch_sub(1, Ordering::AcqRel);
        if prev <= 1 && !prefix.is_empty() {
            self.suppressed_prefixes.lock().unwrap().remove(prefix);
        } else if !prefix.is_empty() {
            self.suppressed_prefixes.lock().unwrap().remove(prefix);
        }
    }

    pub fn should_ignore_rel(&self, rel: &str) -> bool {
        if self.active_ops.load(Ordering::Acquire) == 0 {
            return false;
        }
        let norm = rel.replace('\\', "/");
        let prefixes = self.suppressed_prefixes.lock().unwrap();
        prefixes.iter().any(|p| norm == *p || norm.starts_with(&format!("{p}/")))
    }
}

pub fn sys_time_to_unix(t: SystemTime) -> f64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub fn is_reparse_or_symlink(md: &fs::Metadata) -> bool {
    if md.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if md.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

pub fn split_rel(rel: &str) -> Vec<String> {
    rel.split(['/', '\\'])
        .filter(|s| !s.is_empty() && *s != ".")
        .map(String::from)
        .collect()
}

pub fn classify_parts(parts: &[&str]) -> (ComponentId, bool, String) {
    let top = parts.first().copied().unwrap_or("");
    let name = parts.last().copied().unwrap_or("");
    let protected_conflict = parts.len() >= 2 && top == "backups" && parts[1] == "legacy-conflicts";
    if top == "ocr" {
        let paper_key = parts.get(1).copied().unwrap_or("").to_string();
        if parts.len() <= 2 {
            return (ComponentId::OcrDerived, false, paper_key);
        }
        let sub = parts[2];
        let comp = if sub == "pages" {
            ComponentId::OcrPages
        } else if matches!(sub, "raw" | "canonical" | "json") {
            ComponentId::OcrRaw
        } else if sub == "versions" {
            ComponentId::OcrVersions
        } else if sub == "backups" {
            ComponentId::OcrBackups
        } else {
            ComponentId::OcrDerived
        };
        return (comp, false, paper_key);
    }
    let comp = if top == "indexes" {
        if name.contains(".bak") {
            ComponentId::DatabaseBackups
        } else if name.starts_with("annotations.db") {
            ComponentId::Annotations
        } else if name.starts_with("paperforge.db") {
            ComponentId::Database
        } else {
            ComponentId::IndexJson
        }
    } else if top == "backups" {
        ComponentId::Backups
    } else if top == "trash" {
        ComponentId::Trash
    } else if top == "cache" {
        ComponentId::Cache
    } else {
        ComponentId::Other
    };
    (comp, protected_conflict, String::new())
}

struct RawSubtree {
    root_rel: String,
    parent_rel: String,
    name: String,
    nodes: Vec<RawNode>,
}

struct RawNode {
    local_idx: u32,
    local_parent: u32,
    name: String,
    rel_path: String,
    is_dir: bool,
    bytes: u64,
    mtime: f64,
    component: ComponentId,
    safety: SafetyClass,
    page_cache_kind: PageCacheKind,
    paper_key: String,
    protected_conflict: bool,
}

pub fn is_os_junk_name(name: &str) -> bool {
    matches!(name, ".DS_Store" | "Thumbs.db" | "desktop.ini" | ".Spotlight-V100" | ".Trashes")
}

fn scan_dir_recursive_raw(
    abs_dir: &Path,
    rel_parts: &mut Vec<String>,
    parent_idx: u32,
    out: &mut Vec<RawNode>,
) {
    let Ok(rd) = fs::read_dir(abs_dir) else {
        return;
    };
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().into_owned();
        if is_os_junk_name(&name) {
            continue;
        }
        let Ok(md) = fs::symlink_metadata(ent.path()) else {
            continue;
        };
        if is_reparse_or_symlink(&md) {
            continue;
        }
        rel_parts.push(name.clone());
        let rel_path = rel_parts.join("/");
        let refs: Vec<&str> = rel_parts.iter().map(String::as_str).collect();
        let (component, protected_conflict, paper_key) = classify_parts(&refs);
        let safety = component.safety();
        let mtime = md.modified().map(sys_time_to_unix).unwrap_or(0.0);
        let is_dir = md.is_dir();

        let mut page_cache_kind = PageCacheKind::None;
        let bytes = if is_dir {
            0
        } else {
            let sz = md.len();
            if component == ComponentId::OcrPages && rel_parts.len() == 4 {
                if name.to_ascii_lowercase().ends_with(".png") {
                    let mut sig = [0u8; 8];
                    let valid = File::open(ent.path())
                        .and_then(|mut f| f.read_exact(&mut sig))
                        .map(|_| &sig == PNG_SIG)
                        .unwrap_or(false);
                    page_cache_kind = if valid {
                        PageCacheKind::ValidPng
                    } else {
                        PageCacheKind::DamagedPng
                    };
                } else {
                    page_cache_kind = PageCacheKind::ProviderOther;
                }
            }
            sz
        };

        let my_idx = out.len() as u32;
        out.push(RawNode {
            local_idx: my_idx,
            local_parent: parent_idx,
            name,
            rel_path,
            is_dir,
            bytes,
            mtime,
            component,
            safety,
            page_cache_kind,
            paper_key,
            protected_conflict,
        });

        if is_dir {
            scan_dir_recursive_raw(&ent.path(), rel_parts, my_idx, out);
        }
        rel_parts.pop();
    }
}

fn scan_subtree_raw(engine_root: &Path, rel_parts: Vec<String>) -> Option<RawSubtree> {
    let abs = rel_parts.iter().fold(engine_root.to_path_buf(), |p, s| p.join(s));
    let md = fs::symlink_metadata(&abs).ok()?;
    if is_reparse_or_symlink(&md) || !md.is_dir() {
        return None;
    }
    let rel_path = rel_parts.join("/");
    let parent_rel = if rel_parts.len() <= 1 {
        String::new()
    } else {
        rel_parts[..rel_parts.len() - 1].join("/")
    };
    let name = rel_parts.last().cloned().unwrap_or_default();
    let refs: Vec<&str> = rel_parts.iter().map(String::as_str).collect();
    let (component, protected_conflict, paper_key) = classify_parts(&refs);
    let mtime = md.modified().map(sys_time_to_unix).unwrap_or(0.0);

    let mut out = Vec::new();
    out.push(RawNode {
        local_idx: 0,
        local_parent: u32::MAX,
        name: name.clone(),
        rel_path: rel_path.clone(),
        is_dir: true,
        bytes: 0,
        mtime,
        component,
        safety: component.safety(),
        page_cache_kind: PageCacheKind::None,
        paper_key,
        protected_conflict,
    });
    let mut parts_mut = rel_parts;
    scan_dir_recursive_raw(&abs, &mut parts_mut, 0, &mut out);
    Some(RawSubtree {
        root_rel: rel_path,
        parent_rel,
        name,
        nodes: out,
    })
}

#[derive(Clone, Debug, Default)]
pub struct FsArena {
    pub nodes: Vec<FsNode>,
    pub by_rel: HashMap<String, u32>,
    pub agg: AggStats,
    pub root_mtime: f64,
    pub is_checkpoint_only: bool,
    pub last_scan_ms: u64,
    checkpoint_top: Vec<CheckpointDirEntry>,
}

impl FsArena {
    pub fn empty() -> Self {
        let root = FsNode {
            id: 0,
            parent: u32::MAX,
            name: String::new(),
            rel_path: String::new(),
            is_dir: true,
            bytes: 0,
            files: 0,
            mtime: 0.0,
            component: ComponentId::Other,
            safety: SafetyClass::Rebuildable,
            page_cache_kind: PageCacheKind::None,
            paper_key: String::new(),
            protected_conflict: false,
            children: Vec::new(),
        };
        let mut by_rel = HashMap::new();
        by_rel.insert(String::new(), 0);
        Self {
            nodes: vec![root],
            by_rel,
            agg: AggStats::default(),
            root_mtime: 0.0,
            is_checkpoint_only: false,
            last_scan_ms: 0,
            checkpoint_top: Vec::new(),
        }
    }

    pub fn scan_full(engine_root: &Path) -> Self {
        let t0 = Instant::now();
        let mut arena = Self::empty();
        if !engine_root.is_dir() {
            return arena;
        }
        arena.root_mtime = fs::symlink_metadata(engine_root)
            .and_then(|m| m.modified())
            .map(sys_time_to_unix)
            .unwrap_or(0.0);

        let Ok(rd) = fs::read_dir(engine_root) else {
            return arena;
        };

        let mut dir_tasks: Vec<Vec<String>> = Vec::new();
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().into_owned();
            if is_os_junk_name(&name) {
                continue;
            }
            let Ok(md) = fs::symlink_metadata(ent.path()) else {
                continue;
            };
            if is_reparse_or_symlink(&md) {
                continue;
            }
            if md.is_dir() {
                if name == "ocr" {
                    let ocr_id = arena.insert_node(
                        0,
                        name.clone(),
                        "ocr".to_string(),
                        true,
                        0,
                        md.modified().map(sys_time_to_unix).unwrap_or(0.0),
                        ComponentId::OcrDerived,
                        PageCacheKind::None,
                        String::new(),
                        false,
                    );
                    if let Ok(ocr_rd) = fs::read_dir(ent.path()) {
                        for oent in ocr_rd.flatten() {
                            let oname = oent.file_name().to_string_lossy().into_owned();
                            let Ok(omd) = fs::symlink_metadata(oent.path()) else {
                                continue;
                            };
                            if is_reparse_or_symlink(&omd) {
                                continue;
                            }
                            if omd.is_dir() {
                                dir_tasks.push(vec!["ocr".to_string(), oname]);
                            } else {
                                arena.insert_node(
                                    ocr_id,
                                    oname.clone(),
                                    format!("ocr/{oname}"),
                                    false,
                                    omd.len(),
                                    omd.modified().map(sys_time_to_unix).unwrap_or(0.0),
                                    ComponentId::OcrDerived,
                                    PageCacheKind::None,
                                    String::new(),
                                    false,
                                );
                            }
                        }
                    }
                } else {
                    dir_tasks.push(vec![name]);
                }
            } else {
                let refs = [name.as_str()];
                let (comp, prot, _) = classify_parts(&refs);
                arena.insert_node(
                    0,
                    name.clone(),
                    name,
                    false,
                    md.len(),
                    md.modified().map(sys_time_to_unix).unwrap_or(0.0),
                    comp,
                    PageCacheKind::None,
                    String::new(),
                    prot,
                );
            }
        }

        let worker_count = dir_tasks.len().clamp(1, 4);
        let queue = Mutex::new(dir_tasks);
        let results: Mutex<Vec<RawSubtree>> = Mutex::new(Vec::new());
        thread::scope(|s| {
            for _ in 0..worker_count {
                s.spawn(|| loop {
                    let next = { queue.lock().unwrap().pop() };
                    let Some(parts) = next else { break };
                    if let Some(sub) = scan_subtree_raw(engine_root, parts) {
                        results.lock().unwrap().push(sub);
                    }
                });
            }
        });

        for sub in results.into_inner().unwrap() {
            arena.attach_raw_subtree(sub);
        }
        arena.recompute_aggregates();
        arena.is_checkpoint_only = false;
        arena.last_scan_ms = t0.elapsed().as_millis() as u64;
        arena
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_node(
        &mut self,
        parent: u32,
        name: String,
        rel_path: String,
        is_dir: bool,
        bytes: u64,
        mtime: f64,
        component: ComponentId,
        page_cache_kind: PageCacheKind,
        paper_key: String,
        protected_conflict: bool,
    ) -> u32 {
        if let Some(&existing) = self.by_rel.get(&rel_path) {
            return existing;
        }
        let id = self.nodes.len() as u32;
        self.nodes.push(FsNode {
            id,
            parent,
            name,
            rel_path: rel_path.clone(),
            is_dir,
            bytes,
            files: if is_dir { 0 } else { 1 },
            mtime,
            component,
            safety: component.safety(),
            page_cache_kind,
            paper_key,
            protected_conflict,
            children: Vec::new(),
        });
        self.by_rel.insert(rel_path, id);
        if (parent as usize) < self.nodes.len() {
            self.nodes[parent as usize].children.push(id);
        }
        id
    }

    fn ensure_dir_chain(&mut self, rel_dir: &str) -> u32 {
        if rel_dir.is_empty() {
            return 0;
        }
        if let Some(&id) = self.by_rel.get(rel_dir) {
            return id;
        }
        let parts = split_rel(rel_dir);
        let mut cur = 0u32;
        let mut cur_parts: Vec<String> = Vec::new();
        for p in parts {
            cur_parts.push(p.clone());
            let rel = cur_parts.join("/");
            if let Some(&id) = self.by_rel.get(&rel) {
                cur = id;
            } else {
                let refs: Vec<&str> = cur_parts.iter().map(String::as_str).collect();
                let (comp, prot, pk) = classify_parts(&refs);
                cur = self.insert_node(
                    cur,
                    p,
                    rel,
                    true,
                    0,
                    0.0,
                    comp,
                    PageCacheKind::None,
                    pk,
                    prot,
                );
            }
        }
        cur
    }

    fn attach_raw_subtree(&mut self, sub: RawSubtree) {
        let parent_id = self.ensure_dir_chain(&sub.parent_rel);
        let mut local_to_global: Vec<u32> = Vec::with_capacity(sub.nodes.len());
        for rn in sub.nodes {
            let gparent = if rn.local_parent == u32::MAX {
                parent_id
            } else {
                local_to_global[rn.local_parent as usize]
            };
            let gid = self.insert_node(
                gparent,
                rn.name,
                rn.rel_path,
                rn.is_dir,
                rn.bytes,
                rn.mtime,
                rn.component,
                rn.page_cache_kind,
                rn.paper_key,
                rn.protected_conflict,
            );
            local_to_global.push(gid);
            let _ = rn.local_idx;
        }
    }

    /// Re-scan a relative directory in place without rebuilding the rest of the arena.
    pub fn rescan_subtree(&mut self, engine_root: &Path, rel_dir: &str) {
        if self.is_checkpoint_only {
            *self = Self::scan_full(engine_root);
            return;
        }
        let norm = split_rel(rel_dir).join("/");
        if norm.is_empty() {
            *self = Self::scan_full(engine_root);
            return;
        }
        self.remove_subtree_nodes(&norm);
        let parts = split_rel(&norm);
        if let Some(sub) = scan_subtree_raw(engine_root, parts) {
            self.attach_raw_subtree(sub);
        }
        self.recompute_aggregates();
    }

    /// Remove individual relative file/dir paths in place after PaperForge's own
    /// quarantine/purge moves (no disk stat needed!).
    pub fn remove_rel_paths_in_place(&mut self, rel_paths: &[String]) {
        if self.is_checkpoint_only || rel_paths.is_empty() {
            return;
        }
        for rel in rel_paths {
            let norm = split_rel(rel).join("/");
            if !norm.is_empty() {
                self.remove_subtree_nodes(&norm);
            }
        }
        self.recompute_aggregates();
    }

    fn remove_subtree_nodes(&mut self, rel_path: &str) {
        let Some(&root_id) = self.by_rel.get(rel_path) else {
            return;
        };
        let parent_id = self.nodes[root_id as usize].parent;
        if (parent_id as usize) < self.nodes.len() {
            self.nodes[parent_id as usize]
                .children
                .retain(|&c| c != root_id);
        }
        let mut stack = vec![root_id];
        while let Some(id) = stack.pop() {
            let node = &mut self.nodes[id as usize];
            if node.rel_path.is_empty() && id != 0 {
                continue;
            }
            self.by_rel.remove(&node.rel_path);
            let children = std::mem::take(&mut node.children);
            node.bytes = 0;
            node.files = 0;
            node.rel_path.clear();
            stack.extend(children);
        }
    }

    /// Single mathematical source of truth: derives every directory total,
    /// component total, page_cache breakdown, and per-paper storage stats bottom-up.
    pub fn recompute_aggregates(&mut self) {
        let mut agg = AggStats::default();
        if self.nodes.is_empty() {
            self.agg = agg;
            return;
        }

        // Reset directory totals before bottom-up pass
        for node in &mut self.nodes {
            if node.is_dir {
                node.bytes = 0;
                node.files = 0;
            }
        }

        // Accumulate leaf stats first and compute bottom-up post-order via explicit stack
        let mut order: Vec<u32> = Vec::with_capacity(self.nodes.len());
        let mut stack = vec![0u32];
        while let Some(id) = stack.pop() {
            order.push(id);
            for &ch in &self.nodes[id as usize].children {
                stack.push(ch);
            }
        }

        for &id in order.iter().rev() {
            let is_dir = self.nodes[id as usize].is_dir;
            if !is_dir {
                let n = &self.nodes[id as usize];
                if n.rel_path.is_empty() {
                    continue;
                }
                agg.total_bytes += n.bytes;
                agg.total_files += 1;
                let comp_ent = agg
                    .by_component
                    .entry(n.component.as_str().to_string())
                    .or_insert((0, 0));
                comp_ent.0 += n.bytes;
                comp_ent.1 += 1;

                match n.page_cache_kind {
                    PageCacheKind::ValidPng => {
                        agg.page_cache.valid_png_pages += 1;
                        agg.page_cache.valid_png_bytes += n.bytes;
                    }
                    PageCacheKind::DamagedPng => {
                        agg.page_cache.damaged_png_pages += 1;
                        agg.page_cache.damaged_png_bytes += n.bytes;
                    }
                    PageCacheKind::ProviderOther => {
                        agg.page_cache.other_pages += 1;
                        agg.page_cache.other_bytes += n.bytes;
                    }
                    PageCacheKind::None => {}
                }

                if !n.paper_key.is_empty() {
                    let ps = agg.by_paper.entry(n.paper_key.clone()).or_default();
                    ps.total_files += 1;
                    match n.safety {
                        SafetyClass::Permanent => ps.permanent_bytes += n.bytes,
                        SafetyClass::Rebuildable => ps.rebuildable_bytes += n.bytes,
                        SafetyClass::Cache => ps.cache_bytes += n.bytes,
                        SafetyClass::Recovery => ps.recovery_bytes += n.bytes,
                    }
                    match n.page_cache_kind {
                        PageCacheKind::ValidPng => {
                            ps.valid_png_pages += 1;
                            ps.valid_png_bytes += n.bytes;
                        }
                        PageCacheKind::DamagedPng => {
                            ps.damaged_png_pages += 1;
                            ps.damaged_png_bytes += n.bytes;
                        }
                        PageCacheKind::ProviderOther => {
                            ps.other_page_bytes += n.bytes;
                        }
                        PageCacheKind::None => {}
                    }
                }
            } else {
                let mut sum_b = 0u64;
                let mut sum_f = 0u64;
                let mut max_m = self.nodes[id as usize].mtime;
                let children = self.nodes[id as usize].children.clone();
                for ch in children {
                    let cn = &self.nodes[ch as usize];
                    if cn.rel_path.is_empty() {
                        continue;
                    }
                    sum_b += cn.bytes;
                    sum_f += cn.files;
                    if cn.mtime > max_m {
                        max_m = cn.mtime;
                    }
                }
                self.nodes[id as usize].bytes = sum_b;
                self.nodes[id as usize].files = sum_f;
                self.nodes[id as usize].mtime = max_m;
            }
        }

        self.agg = agg;
    }

    pub fn browse(
        &self,
        rel_dir: &str,
        sort_by: &str,
        sort_dir: &str,
        query: &str,
        safety_filter: &str,
        offset: usize,
        limit: usize,
        paper_titles: &HashMap<String, String>,
    ) -> Value {
        let norm = split_rel(rel_dir).join("/");
        let mut breadcrumbs = vec![json!({ "name": ".paperforge", "path": "" })];
        if !norm.is_empty() {
            let mut acc = Vec::new();
            for p in norm.split('/') {
                acc.push(p);
                breadcrumbs.push(json!({ "name": p, "path": acc.join("/") }));
            }
        }

        let mut matched: Vec<CheckpointDirEntry> = if self.is_checkpoint_only && norm.is_empty() {
            self.checkpoint_top.clone()
        } else if let Some(&dir_id) = self.by_rel.get(&norm) {
            self.nodes[dir_id as usize]
                .children
                .iter()
                .filter_map(|&cid| {
                    let n = &self.nodes[cid as usize];
                    if n.rel_path.is_empty() {
                        return None;
                    }
                    Some(CheckpointDirEntry {
                        name: n.name.clone(),
                        rel_path: n.rel_path.clone(),
                        is_dir: n.is_dir,
                        bytes: n.bytes,
                        files: n.files,
                        mtime: n.mtime,
                        component: n.component,
                        protected_conflict: n.protected_conflict,
                    })
                })
                .collect()
        } else {
            Vec::new()
        };

        let q_lower = query.trim().to_ascii_lowercase();
        let sf = safety_filter.trim().to_ascii_lowercase();
        matched.retain(|c| {
            if !sf.is_empty() && sf != "all" && c.component.safety().as_str() != sf {
                return false;
            }
            if !q_lower.is_empty() {
                let title = paper_titles
                    .get(&c.name)
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                if !c.name.to_ascii_lowercase().contains(&q_lower) && !title.contains(&q_lower) {
                    return false;
                }
            }
            true
        });

        let desc = sort_dir != "asc";
        matched.sort_by(|a, b| {
            let ord = match sort_by {
                "name" => a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()),
                "mtime" => a
                    .mtime
                    .partial_cmp(&b.mtime)
                    .unwrap_or(std::cmp::Ordering::Equal),
                _ => a.bytes.cmp(&b.bytes),
            };
            if desc {
                ord.reverse()
            } else {
                ord
            }
        });

        let total_entries = matched.len();
        let total_bytes: u64 = matched.iter().map(|c| c.bytes).sum();
        let page_limit = limit.clamp(1, 500);
        let slice: Vec<Value> = matched
            .into_iter()
            .skip(offset)
            .take(page_limit)
            .map(|c| {
                let safety = c.component.safety();
                let reclaimable = matches!(
                    safety,
                    SafetyClass::Cache | SafetyClass::Recovery | SafetyClass::Rebuildable
                ) && !c.protected_conflict
                    && c.component != ComponentId::Trash;
                let title = paper_titles.get(&c.name).cloned().unwrap_or_default();
                json!({
                    "name": c.name,
                    "rel_path": c.rel_path,
                    "is_dir": c.is_dir,
                    "bytes": c.bytes,
                    "files": c.files,
                    "mtime": c.mtime,
                    "component": c.component.as_str(),
                    "safety": safety.as_str(),
                    "bucket": c.component.bucket(),
                    "reclaimable": reclaimable,
                    "protected_conflict": c.protected_conflict,
                    "paper_title": title,
                })
            })
            .collect();

        json!({
            "path": norm,
            "breadcrumbs": breadcrumbs,
            "total_entries": total_entries,
            "total_bytes": total_bytes,
            "offset": offset,
            "limit": page_limit,
            "entries": slice,
        })
    }

    pub fn dir_children_snapshot(&self, rel_dir: &str) -> Vec<(String, String, bool, u64, u64, bool)> {
        let norm = split_rel(rel_dir).join("/");
        let Some(&dir_id) = self.by_rel.get(&norm) else {
            return Vec::new();
        };
        self.nodes[dir_id as usize]
            .children
            .iter()
            .filter_map(|&cid| {
                let n = &self.nodes[cid as usize];
                if n.rel_path.is_empty() {
                    return None;
                }
                Some((
                    n.name.clone(),
                    n.rel_path.clone(),
                    n.is_dir,
                    n.bytes,
                    n.files,
                    n.protected_conflict,
                ))
            })
            .collect()
    }

    pub fn save_checkpoint(&self, engine_root: &Path) {
        if self.is_checkpoint_only {
            return;
        }
        let top_entries: Vec<CheckpointDirEntry> = self.nodes[0]
            .children
            .iter()
            .filter_map(|&cid| {
                let n = &self.nodes[cid as usize];
                if n.rel_path.is_empty() {
                    return None;
                }
                Some(CheckpointDirEntry {
                    name: n.name.clone(),
                    rel_path: n.rel_path.clone(),
                    is_dir: n.is_dir,
                    bytes: n.bytes,
                    files: n.files,
                    mtime: n.mtime,
                    component: n.component,
                    protected_conflict: n.protected_conflict,
                })
            })
            .collect();
        let cp = FsCheckpoint {
            version: 1,
            created_at: sys_time_to_unix(SystemTime::now()),
            root_mtime: self.root_mtime,
            agg: self.agg.clone(),
            top_entries,
        };
        let path = engine_root.join(CHECKPOINT_REL);
        if let Some(p) = path.parent() {
            let _ = fs::create_dir_all(p);
        }
        if let Ok(bytes) = serde_json::to_vec(&cp) {
            let tmp = path.with_extension("json.tmp");
            if fs::write(&tmp, &bytes).is_ok() {
                let _ = fs::rename(&tmp, &path);
            }
        }
    }

    pub fn load_checkpoint(engine_root: &Path) -> Option<Self> {
        let path = engine_root.join(CHECKPOINT_REL);
        let raw = fs::read(path).ok()?;
        let cp: FsCheckpoint = serde_json::from_slice(&raw).ok()?;
        if cp.version != 1 {
            return None;
        }
        let mut arena = Self::empty();
        arena.root_mtime = cp.root_mtime;
        arena.agg = cp.agg;
        arena.is_checkpoint_only = true;
        arena.checkpoint_top = cp.top_entries;
        Some(arena)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arena_bottom_up_aggregation_is_mathematically_exact() {
        let dir = std::env::temp_dir().join(format!("pf-arena-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let pages = dir.join("ocr").join("K001").join("pages");
        fs::create_dir_all(&pages).unwrap();
        let mut png_bytes = PNG_SIG.to_vec();
        png_bytes.extend_from_slice(&[1u8; 40]);
        fs::write(pages.join("page_001.png"), &png_bytes).unwrap();
        fs::write(pages.join("page_002.png"), &[0u8; 20]).unwrap();
        fs::create_dir_all(dir.join("ocr").join("K001").join("raw")).unwrap();
        fs::write(dir.join("ocr").join("K001").join("raw").join("r.json"), &[b'a'; 100]).unwrap();

        let mut arena = FsArena::scan_full(&dir);
        assert_eq!(arena.agg.total_files, 3);
        assert_eq!(arena.agg.total_bytes, 48 + 20 + 100);
        assert_eq!(arena.agg.page_cache.valid_png_pages, 1);
        assert_eq!(arena.agg.page_cache.valid_png_bytes, 48);
        assert_eq!(arena.agg.page_cache.damaged_png_pages, 1);
        assert_eq!(arena.agg.page_cache.damaged_png_bytes, 20);
        assert_eq!(
            arena.agg.by_component.get("ocr_pages").copied().unwrap_or((0, 0)),
            (68, 2)
        );

        // Removing damaged page in-place must immediately zero damaged_png_pages/bytes!
        arena.remove_rel_paths_in_place(&["ocr/K001/pages/page_002.png".to_string()]);
        assert_eq!(arena.agg.page_cache.damaged_png_pages, 0);
        assert_eq!(arena.agg.page_cache.damaged_png_bytes, 0);
        assert_eq!(arena.agg.page_cache.valid_png_pages, 1);
        assert_eq!(arena.agg.total_bytes, 48 + 100);
        let _ = fs::remove_dir_all(&dir);
    }
}
