//! Unified SQLite Literature Organizer inside `paperforge.db` (`org.*` RPCs).
//!
//! Architecture & safety invariants:
//! - Lives directly inside `paperforge.db` (`org_folders` + `org_memberships`) — ZERO
//!   separate SQLite file, ZERO impact on `vec_*`, `body_units`, `object_units`, or
//!   `build_state` (0 vector rebuilds, `<0.5ms` ACID transactions).
//! - Atomic disaster-recovery snapshot at `.paperforge/config/org-snapshot.json` written
//!   on every folder/membership mutation and auto-restored whenever `org_folders` is empty
//!   while the snapshot exists.
//! - Single atomic read-only Frontmatter projection (`projects: [...]`) updates ONLY the
//!   affected paper `.md` files after `org.assign`, `org.folder.rename`, or `org.folder.delete`,
//!   preserving 100% of user YAML fields and Markdown body byte-for-byte.
//! - `org.folder.delete` cascades subfolders and memberships in SQLite and updates `projects:`
//!   on affected notes, NEVER deleting papers, PDFs, or Markdown notes.

use crate::config_ops::{pf_err, pf_ok};
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::platform::acquire_advisory_lock;
use crate::query_ops::{resolve_engine_dir, table_exists};
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DB_WRITE_LOCK_TIMEOUT_MS: u64 = 10_000;
const MAX_ORG_CACHE_VAULTS: usize = 16;
static ID_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileSig {
    exists: bool,
    len: u64,
    mtime_nanos: u128,
}

impl FileSig {
    fn from_path(path: &Path) -> Self {
        match fs::metadata(path) {
            Ok(md) => {
                let mtime_nanos = md
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                Self {
                    exists: true,
                    len: md.len(),
                    mtime_nanos,
                }
            }
            Err(_) => Self {
                exists: false,
                len: 0,
                mtime_nanos: 0,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct OrgTreeFingerprint {
    db: FileSig,
    wal: FileSig,
    formal_lib: FileSig,
    snapshot: FileSig,
    state_seq: i64,
}

#[derive(Debug, Clone)]
struct CachedOrgTree {
    fingerprint: OrgTreeFingerprint,
    envelope: Value,
    last_access: u64,
}

static ORG_CACHE_CLOCK: AtomicU64 = AtomicU64::new(1);
static ORG_TREE_CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedOrgTree>>> = OnceLock::new();

fn org_tree_cache() -> &'static Mutex<HashMap<PathBuf, CachedOrgTree>> {
    ORG_TREE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn canonical_vault_key(vault: &Path) -> PathBuf {
    crate::db_pool::canonical_path_cached(vault)
}

fn compute_org_tree_fingerprint(vault: &Path) -> OrgTreeFingerprint {
    let engine = resolve_engine_dir(vault);
    let indexes = engine.join("indexes");
    let db = FileSig::from_path(&indexes.join("paperforge.db"));
    let wal = FileSig::from_path(&indexes.join("paperforge.db-wal"));
    let formal_lib = FileSig::from_path(&indexes.join("formal-library.json"));
    let snapshot = FileSig::from_path(&snapshot_path(vault));
    let (state_seq, _) = crate::query_ops::read_state_seq(vault);
    OrgTreeFingerprint {
        db,
        wal,
        formal_lib,
        snapshot,
        state_seq,
    }
}

/// Immediately invalidate cached `org.tree` responses for one vault or all vaults.
pub fn invalidate_org_cache(vault: Option<&Path>) {
    let mut cache = org_tree_cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(v) = vault {
        let key = canonical_vault_key(v);
        cache.remove(&key);
        drop(cache);
        let db_path = resolve_engine_dir(v).join("indexes").join("paperforge.db");
        crate::db_pool::invalidate_db_path(&db_path);
    } else {
        cache.clear();
        drop(cache);
        crate::db_pool::invalidate_all();
    }
}

fn store_org_tree_cache(vault: &Path, fp: OrgTreeFingerprint, envelope: &Value) {
    let key = canonical_vault_key(vault);
    let tick = ORG_CACHE_CLOCK.fetch_add(1, Ordering::Relaxed);
    let mut cache = org_tree_cache().lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= MAX_ORG_CACHE_VAULTS && !cache.contains_key(&key) {
        if let Some(oldest_key) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.last_access)
            .map(|(k, _)| k.clone())
        {
            cache.remove(&oldest_key);
        }
    }
    cache.insert(
        key,
        CachedOrgTree {
            fingerprint: fp,
            envelope: envelope.clone(),
            last_access: tick,
        },
    );
}

pub const PF_INBOX_SLOT_KEY: &str = "pf_inbox";
pub const PF_INBOX_DEFAULT_NAME: &str = "pf-inbox";
pub const PF_INBOX_ESCALATED_NAME: &str = "PF-INBOX";
pub const PF_INBOX_MANAGED_MARKER: &str = "__pf_managed_inbox_v1__";

pub const ORG_SCHEMA_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS org_folders (
    id         TEXT PRIMARY KEY,
    parent_id  TEXT,
    name       TEXT NOT NULL,
    color      TEXT DEFAULT '',
    sort_order INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_memberships (
    folder_id  TEXT NOT NULL,
    paper_key  TEXT NOT NULL,
    added_at   TEXT NOT NULL,
    PRIMARY KEY (folder_id, paper_key),
    FOREIGN KEY (folder_id) REFERENCES org_folders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS org_engine_state (
    slot           TEXT PRIMARY KEY,
    state          TEXT NOT NULL,
    managed_marker TEXT NOT NULL,
    zotero_key     TEXT DEFAULT '',
    zotero_name    TEXT NOT NULL,
    base_rel_path  TEXT NOT NULL,
    collision_from TEXT DEFAULT '',
    user_override  INTEGER DEFAULT 0,
    updated_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_folders_parent ON org_folders(parent_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_org_memberships_paper ON org_memberships(paper_key);
"#;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InboxEngineState {
    pub slot: String,
    /// State machine phase:
    /// `uninitialized` | `bound_default` | `bound_escalated` | `bound_custom` | `rebound_by_key` | `missing_in_zotero`
    pub state: String,
    /// Special ownership marker distinguishing PaperForge-managed inbox from user collections/files.
    pub managed_marker: String,
    /// Immutable Zotero `collectionKey` once created/bound (empty before first creation).
    #[serde(default)]
    pub zotero_key: String,
    /// Resolved Zotero collection name (`pf-inbox`, escalated `PF-INBOX` / `PF-INBOX-2`, or explicit user choice).
    pub zotero_name: String,
    /// Managed Obsidian Base relative path (`Bases/pf-inbox.base`, escalated `Bases/PF-INBOX.base`, etc.).
    pub base_rel_path: String,
    /// Non-empty when auto-escalated because an unmanaged user collection/file already held this name.
    #[serde(default)]
    pub collision_from: String,
    /// True when the user explicitly selected a custom Zotero collection in Settings Tab 5.
    #[serde(default)]
    pub user_override: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveZoteroCol {
    pub key: String,
    pub name: String,
    pub path: String,
    pub parent_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgFolderRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgMembershipRow {
    pub folder_id: String,
    pub paper_key: String,
    pub added_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct OrgSnapshotFile {
    version: u32,
    updated_at: String,
    folders: Vec<OrgFolderRow>,
    memberships: Vec<OrgMembershipRow>,
    #[serde(default)]
    inbox_state: Option<InboxEngineState>,
}

fn now_utc_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs();
    format_unix_iso_utc(secs)
}

fn next_folder_id() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis();
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("fld_{ms:x}_{seq}")
}

fn snapshot_path(vault: &Path) -> PathBuf {
    resolve_engine_dir(vault)
        .join("config")
        .join("org-snapshot.json")
}

fn quarantine_corrupt_snapshot(snap_file: &Path) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs();
    let Some(parent) = snap_file.parent() else {
        return;
    };
    let mut quarantine = parent.join(format!("org-snapshot.corrupt.{ts}.json"));
    let mut suffix = 1u32;
    while quarantine.exists() {
        quarantine = parent.join(format!("org-snapshot.corrupt.{ts}.{suffix}.json"));
        suffix += 1;
    }
    let _ = fs::rename(snap_file, &quarantine);
}

/// Ensure `org_folders` and `org_memberships` tables exist on an open connection.
pub fn ensure_org_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(ORG_SCHEMA_DDL)
}

fn open_org_rw_db(vault: &Path) -> Result<(Connection, crate::platform::AdvisoryFileLock), String> {
    let engine = resolve_engine_dir(vault);
    let indexes_dir = engine.join("indexes");
    fs::create_dir_all(&indexes_dir)
        .map_err(|e| format!("Failed to create indexes directory: {e}"))?;
    let db_path = indexes_dir.join("paperforge.db");
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let lock = acquire_advisory_lock(&lock_path, DB_WRITE_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("Failed to acquire paperforge.db write lock: {e}"))?;

    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Failed to open paperforge.db: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_millis(5000));
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;",
    )
    .map_err(|e| format!("Failed to configure paperforge.db pragmas: {e}"))?;
    ensure_org_tables(&conn)
        .map_err(|e| format!("Failed to initialize organizer tables: {e}"))?;
    Ok((conn, lock))
}

/// Auto-restore `org_folders`, `org_memberships`, and `org_engine_state` from
/// `.paperforge/config/org-snapshot.json` if empty in SQLite while a snapshot exists.
pub fn maybe_restore_org_snapshot(conn: &mut Connection, vault: &Path) -> Result<bool, String> {
    ensure_org_tables(conn).map_err(|e| format!("Failed to ensure org tables: {e}"))?;
    let existing_folders: i64 = conn
        .query_row("SELECT COUNT(*) FROM org_folders", [], |r| r.get(0))
        .unwrap_or(0);
    let existing_engine: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM org_engine_state WHERE slot = ?1",
            [PF_INBOX_SLOT_KEY],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if existing_folders > 0 && existing_engine > 0 {
        return Ok(false);
    }
    let snap_file = snapshot_path(vault);
    if !snap_file.is_file() {
        return Ok(false);
    }
    let raw = match fs::read_to_string(&snap_file) {
        Ok(s) => s,
        Err(_) => return Ok(false),
    };
    let snap: OrgSnapshotFile = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => {
            quarantine_corrupt_snapshot(&snap_file);
            return Ok(false);
        }
    };
    let restore_folders = existing_folders == 0 && !snap.folders.is_empty();
    let restore_inbox = existing_engine == 0 && snap.inbox_state.is_some();
    if !restore_folders && !restore_inbox {
        return Ok(false);
    }

    // Pause FK checks BEFORE starting the transaction (SQLite ignores PRAGMA foreign_keys
    // inside an active transaction) and unconditionally restore ON after commit/rollback.
    conn.execute_batch("PRAGMA foreign_keys=OFF;")
        .map_err(|e| format!("Failed to pause FK during snapshot restore: {e}"))?;
    let res = (|| -> Result<bool, String> {
        let tx = conn
            .transaction()
            .map_err(|e| format!("Failed to begin org snapshot restore tx: {e}"))?;
        if restore_folders {
            let mut valid_folder_ids = HashSet::with_capacity(snap.folders.len());
            {
                let mut folder_stmt = tx
                    .prepare_cached(
                        "INSERT OR IGNORE INTO org_folders (id, parent_id, name, color, sort_order, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    )
                    .map_err(|e| format!("Failed to prepare org_folder restore: {e}"))?;
                for f in &snap.folders {
                    if f.id.trim().is_empty() || f.name.trim().is_empty() {
                        continue;
                    }
                    folder_stmt
                        .execute(params![
                            f.id,
                            f.parent_id,
                            f.name,
                            f.color,
                            f.sort_order,
                            f.created_at,
                            f.updated_at,
                        ])
                        .map_err(|e| format!("Failed to restore org_folder {}: {e}", f.id))?;
                    valid_folder_ids.insert(f.id.as_str());
                }
            }
            {
                let mut mem_stmt = tx
                    .prepare_cached(
                        "INSERT OR IGNORE INTO org_memberships (folder_id, paper_key, added_at)
                         VALUES (?1, ?2, ?3)",
                    )
                    .map_err(|e| format!("Failed to prepare org_membership restore: {e}"))?;
                for m in &snap.memberships {
                    if m.folder_id.trim().is_empty()
                        || m.paper_key.trim().is_empty()
                        || !valid_folder_ids.contains(m.folder_id.as_str())
                    {
                        continue;
                    }
                    mem_stmt
                        .execute(params![m.folder_id, m.paper_key, m.added_at])
                        .map_err(|e| format!("Failed to restore org_membership: {e}"))?;
                }
            }
        }
        if restore_inbox {
            if let Some(ref st) = snap.inbox_state {
                tx.execute(
                    "INSERT OR IGNORE INTO org_engine_state
                     (slot, state, managed_marker, zotero_key, zotero_name, base_rel_path, collision_from, user_override, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        if st.slot.trim().is_empty() {
                            PF_INBOX_SLOT_KEY
                        } else {
                            st.slot.as_str()
                        },
                        st.state,
                        if st.managed_marker.trim().is_empty() {
                            PF_INBOX_MANAGED_MARKER
                        } else {
                            st.managed_marker.as_str()
                        },
                        st.zotero_key,
                        st.zotero_name,
                        st.base_rel_path,
                        st.collision_from,
                        if st.user_override { 1i64 } else { 0i64 },
                        st.updated_at,
                    ],
                )
                .map_err(|e| format!("Failed to restore org_engine_state: {e}"))?;
            }
        }
        tx.commit()
            .map_err(|e| format!("Failed to commit org snapshot restore: {e}"))?;
        invalidate_org_cache(Some(vault));
        Ok(true)
    })();
    let _ = conn.execute_batch("PRAGMA foreign_keys=ON;");
    res
}

fn load_all_folders(conn: &Connection) -> Result<Vec<OrgFolderRow>, String> {
    if !table_exists(conn, "org_folders") {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare(
            "SELECT id, parent_id, name, COALESCE(color, ''), COALESCE(sort_order, 0), created_at, updated_at
             FROM org_folders
             ORDER BY sort_order ASC, LOWER(name) ASC, id ASC",
        )
        .map_err(|e| format!("Failed to query org_folders: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            let pid = r
                .get::<_, Option<String>>(1)?
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Ok(OrgFolderRow {
                id: r.get(0)?,
                parent_id: pid,
                name: r.get(2)?,
                color: r.get(3)?,
                sort_order: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })
        .map_err(|e| format!("Failed to map org_folders: {e}"))?;
    Ok(rows.filter_map(Result::ok).collect())
}

fn load_all_memberships(conn: &Connection) -> Result<Vec<OrgMembershipRow>, String> {
    if !table_exists(conn, "org_memberships") {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare(
            "SELECT folder_id, paper_key, added_at
             FROM org_memberships
             ORDER BY paper_key ASC, folder_id ASC",
        )
        .map_err(|e| format!("Failed to query org_memberships: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(OrgMembershipRow {
                folder_id: r.get(0)?,
                paper_key: r.get(1)?,
                added_at: r.get(2)?,
            })
        })
        .map_err(|e| format!("Failed to map org_memberships: {e}"))?;
    Ok(rows.filter_map(Result::ok).collect())
}

/// Compute hierarchical folder path (`"Parent/Child"`) for every folder ID (cycle-safe).
pub fn compute_folder_paths(folders: &[OrgFolderRow]) -> HashMap<String, String> {
    let by_id: HashMap<&str, &OrgFolderRow> = folders.iter().map(|f| (f.id.as_str(), f)).collect();
    let mut out = HashMap::with_capacity(folders.len());
    for f in folders {
        let mut chain: Vec<&str> = vec![f.name.as_str()];
        let mut seen: HashSet<&str> = HashSet::new();
        seen.insert(f.id.as_str());
        let mut cur_parent = f.parent_id.as_deref();
        while let Some(pid) = cur_parent {
            if !seen.insert(pid) {
                break;
            }
            let Some(p) = by_id.get(pid) else {
                break;
            };
            chain.push(p.name.as_str());
            cur_parent = p.parent_id.as_deref();
        }
        chain.reverse();
        out.insert(f.id.clone(), chain.join("/"));
    }
    out
}

fn load_inbox_state(conn: &Connection) -> Option<InboxEngineState> {
    if !table_exists(conn, "org_engine_state") {
        return None;
    }
    conn.query_row(
        "SELECT slot, state, managed_marker, COALESCE(zotero_key, ''), zotero_name, base_rel_path,
                COALESCE(collision_from, ''), COALESCE(user_override, 0), updated_at
         FROM org_engine_state
         WHERE slot = ?1",
        [PF_INBOX_SLOT_KEY],
        |r| {
            Ok(InboxEngineState {
                slot: r.get(0)?,
                state: r.get(1)?,
                managed_marker: r.get(2)?,
                zotero_key: r.get(3)?,
                zotero_name: r.get(4)?,
                base_rel_path: r.get(5)?,
                collision_from: r.get(6)?,
                user_override: r.get::<_, i64>(7)? != 0,
                updated_at: r.get(8)?,
            })
        },
    )
    .ok()
}

fn save_inbox_state(conn: &Connection, st: &InboxEngineState) -> Result<(), String> {
    ensure_org_tables(conn).map_err(|e| format!("Failed to ensure org_engine_state: {e}"))?;
    conn.execute(
        "INSERT INTO org_engine_state
         (slot, state, managed_marker, zotero_key, zotero_name, base_rel_path, collision_from, user_override, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(slot) DO UPDATE SET
           state = excluded.state,
           managed_marker = excluded.managed_marker,
           zotero_key = excluded.zotero_key,
           zotero_name = excluded.zotero_name,
           base_rel_path = excluded.base_rel_path,
           collision_from = excluded.collision_from,
           user_override = excluded.user_override,
           updated_at = excluded.updated_at",
        params![
            st.slot,
            st.state,
            st.managed_marker,
            st.zotero_key,
            st.zotero_name,
            st.base_rel_path,
            st.collision_from,
            if st.user_override { 1i64 } else { 0i64 },
            st.updated_at,
        ],
    )
    .map_err(|e| format!("Failed to persist org_engine_state: {e}"))?;
    Ok(())
}

/// Persist disaster-recovery snapshot `.paperforge/config/org-snapshot.json` atomically.
pub fn write_org_snapshot(conn: &Connection, vault: &Path) -> Result<(), String> {
    let folders = load_all_folders(conn)?;
    let memberships = load_all_memberships(conn)?;
    let inbox_state = load_inbox_state(conn);
    let snap = OrgSnapshotFile {
        version: 2,
        updated_at: now_utc_iso(),
        folders,
        memberships,
        inbox_state,
    };
    let bytes = serde_json::to_vec_pretty(&snap)
        .map_err(|e| format!("Failed to serialize org-snapshot.json: {e}"))?;
    crate::platform::atomic_write_bytes(&snapshot_path(vault), &bytes)
        .map_err(|e| e.to_string())
}

fn inbox_state_logical_eq(a: &InboxEngineState, b: &InboxEngineState) -> bool {
    a.slot == b.slot
        && a.state == b.state
        && a.managed_marker == b.managed_marker
        && a.zotero_key == b.zotero_key
        && a.zotero_name == b.zotero_name
        && a.base_rel_path == b.base_rel_path
        && a.collision_from == b.collision_from
        && a.user_override == b.user_override
}

fn is_top_level_col(c: &LiveZoteroCol) -> bool {
    c.parent_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
        && !c.path.trim().contains('/')
}

fn is_escalated_inbox_name(name: &str) -> bool {
    if name == format!("{PF_INBOX_ESCALATED_NAME}-managed") {
        return true;
    }
    if let Some(rest) = name.strip_prefix(&format!("{PF_INBOX_ESCALATED_NAME}-")) {
        if let Ok(n) = rest.parse::<u32>() {
            return (2..=99).contains(&n);
        }
    }
    false
}

fn exact_col_exists(cols: &[LiveZoteroCol], candidate: &str) -> bool {
    find_exact_col(cols, candidate).is_some()
}

fn find_exact_col<'a>(cols: &'a [LiveZoteroCol], candidate: &str) -> Option<&'a LiveZoteroCol> {
    let cand = candidate.trim();
    if cand.is_empty() {
        return None;
    }
    if cand.contains('/') {
        return cols.iter().find(|c| c.path.trim() == cand);
    }
    cols.iter().find(|c| {
        is_top_level_col(c)
            && (c.path.trim() == cand || (c.path.trim().is_empty() && c.name.trim() == cand))
    })
}

fn needs_snapshot_restore_readonly(
    conn_opt: Option<&Connection>,
    vault: &Path,
    check_folders: bool,
    check_inbox: bool,
) -> bool {
    let snap_file = snapshot_path(vault);
    if !snap_file.is_file() {
        return false;
    }
    let existing_folders: i64 = if check_folders {
        conn_opt
            .filter(|c| table_exists(c, "org_folders"))
            .and_then(|c| c.query_row("SELECT COUNT(*) FROM org_folders", [], |r| r.get(0)).ok())
            .unwrap_or(0)
    } else {
        1
    };
    let existing_engine: i64 = if check_inbox {
        conn_opt
            .filter(|c| table_exists(c, "org_engine_state"))
            .and_then(|c| {
                c.query_row(
                    "SELECT COUNT(*) FROM org_engine_state WHERE slot = ?1",
                    [PF_INBOX_SLOT_KEY],
                    |r| r.get(0),
                )
                .ok()
            })
            .unwrap_or(0)
    } else {
        1
    };
    if (!check_folders || existing_folders > 0) && (!check_inbox || existing_engine > 0) {
        return false;
    }
    let Ok(raw) = fs::read_to_string(&snap_file) else {
        return false;
    };
    let Ok(snap) = serde_json::from_str::<OrgSnapshotFile>(&raw) else {
        // Corrupt snapshot needs RW path to quarantine.
        return true;
    };
    let restore_folders = check_folders && existing_folders == 0 && !snap.folders.is_empty();
    let restore_inbox = check_inbox && existing_engine == 0 && snap.inbox_state.is_some();
    restore_folders || restore_inbox
}

fn resolve_base_dir_rel(cfg_doc: &Map<String, Value>) -> String {
    let raw = cfg_doc
        .get("vault_config")
        .and_then(Value::as_object)
        .and_then(|vc| vc.get("base_dir").or_else(|| vc.get("bases_dir")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            cfg_doc
                .get("base_dir")
                .or_else(|| cfg_doc.get("bases_dir"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("Bases");
    let cleaned = raw.replace('\\', "/").trim_matches('/').to_string();
    if cleaned.is_empty() {
        "Bases".to_string()
    } else {
        cleaned
    }
}

fn base_file_has_managed_marker(path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let head: String = raw.lines().take(12).collect::<Vec<_>>().join("\n");
    head.contains(PF_INBOX_MANAGED_MARKER) || head.contains("paperforge-base-view: inbox")
}

fn find_case_insensitive_collision(dir: &Path, target_filename: &str) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.eq_ignore_ascii_case(target_filename) {
            return Some(entry.path());
        }
    }
    None
}

fn resolve_managed_base_rel_path(
    vault: &Path,
    cfg_doc: &Map<String, Value>,
    escalated: bool,
    prev_rel: Option<&str>,
) -> String {
    let base_dir_rel = resolve_base_dir_rel(cfg_doc);
    // Keep existing managed Base file if it already belongs to PaperForge.
    if let Some(prev) = prev_rel.map(str::trim).filter(|s| !s.is_empty()) {
        let abs = vault.join(prev);
        if abs.is_file() && base_file_has_managed_marker(&abs) {
            return prev.to_string();
        }
    }
    let primary_stem = if escalated {
        PF_INBOX_ESCALATED_NAME
    } else {
        PF_INBOX_DEFAULT_NAME
    };
    let mut candidates = vec![primary_stem.to_string()];
    if !escalated {
        candidates.push(PF_INBOX_ESCALATED_NAME.to_string());
    }
    for n in 2..=9 {
        candidates.push(format!("{PF_INBOX_ESCALATED_NAME}-{n}"));
    }
    let base_dir_abs = vault.join(&base_dir_rel);
    for stem in candidates {
        let filename = format!("{stem}.base");
        let rel = format!("{base_dir_rel}/{filename}");
        let abs = vault.join(&rel);
        // Check both exact path AND case-insensitive sibling entries so Windows/macOS
        // (case-insensitive filesystems) and Linux/iCloud/OneDrive sync vaults never collide.
        if let Some(existing) = find_case_insensitive_collision(&base_dir_abs, &filename) {
            if base_file_has_managed_marker(&existing) {
                if let Some(existing_name) = existing.file_name().and_then(|s| s.to_str()) {
                    return format!("{base_dir_rel}/{existing_name}");
                }
                return rel;
            }
            continue;
        }
        if !abs.exists() || base_file_has_managed_marker(&abs) {
            return rel;
        }
    }
    format!("{base_dir_rel}/{PF_INBOX_ESCALATED_NAME}.base")
}

/// Read live Zotero collections directly from an already-resolved Zotero data directory (lock-free).
/// Returns `None` when `zotero.sqlite` cannot be read.
pub fn live_zotero_cols_from_dir(zdir: &Path) -> Option<Vec<LiveZoteroCol>> {
    let listing = crate::native_engines::list_collections_lock_free(zdir, None).ok()?;
    if !listing.found {
        return None;
    }
    Some(
        listing
            .collections
            .into_iter()
            .map(|c| LiveZoteroCol {
                key: c.key,
                name: c.name,
                path: c.path,
                parent_key: c.parent_key,
            })
            .collect(),
    )
}

/// Read live Zotero collections from `cfg_doc.zotero_data_dir` (lock-free).
/// Returns `None` when Zotero directory is unconfigured or offline.
pub fn live_zotero_cols_from_cfg(cfg_doc: &Map<String, Value>) -> Option<Vec<LiveZoteroCol>> {
    let zdir = cfg_doc
        .get("zotero_data_dir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)?;
    live_zotero_cols_from_dir(&zdir)
}

/// Unified state-machine reconciliation for PaperForge's managed inbox (`pf-inbox`).
///
/// Single source of truth inside `paperforge.db` (`org_engine_state`) + `org-snapshot.json`:
/// - Default name is `pf-inbox` (avoids colliding with user's own `Inbox` or `PaperForge` collections).
/// - If an unmanaged user Zotero collection named `pf-inbox` ALREADY exists at initial binding,
///   automatically escalates to `PF-INBOX` (or `PF-INBOX-2`...) with `state = "bound_escalated"`
///   and `collision_from = "pf-inbox"`.
/// - Once created/bound in Zotero, tracks ownership by immutable `zotero_key` + special marker
///   `__pf_managed_inbox_v1__`, following user renames (`rebound_by_key`) without breaking.
/// - Same collision-safe marker check applies to `Bases/pf-inbox.base` -> `Bases/PF-INBOX.base`.
pub fn reconcile_inbox_state(
    vault: &Path,
    cfg_doc: &Map<String, Value>,
    live_cols: Option<&[LiveZoteroCol]>,
) -> InboxEngineState {
    // Read-only fast path: never acquire the 10s exclusive `paperforge.db.write.lock`
    // unless a snapshot restore or actual state transition must be persisted.
    let db_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db");
    let ro_conn = crate::query_ops::open_readonly_db(&db_path);
    let mut prev: Option<InboxEngineState> = ro_conn.as_ref().and_then(load_inbox_state);
    if prev.is_none() && needs_snapshot_restore_readonly(ro_conn.as_ref(), vault, false, true) {
        drop(ro_conn);
        if let Ok((mut conn, _lock)) = open_org_rw_db(vault) {
            let _ = maybe_restore_org_snapshot(&mut conn, vault);
            prev = load_inbox_state(&conn);
        }
    } else {
        drop(ro_conn);
    }

    let raw_cfg_col = cfg_doc
        .get("fetch_default_collection")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let force_override = cfg_doc
        .get("fetch_default_collection_override")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    // Empty defers to the unified auto-managed state machine (`pf-inbox` -> `PF-INBOX` -> `PF-INBOX-2..99`).
    // Auto-escalated names (`PF-INBOX-2..99` / `PF-INBOX-managed`) also defer unless explicitly forced
    // via `fetch_default_collection_override = true` so escalation is never misclassified as `user_override`.
    // Any other non-empty explicit config value (including explicit user selection of `"pf-inbox"` or
    // `"PF-INBOX"` in Settings, where auto-managed saves `""`) is honored as `bound_custom` (`user_override = true`).
    let explicit_custom = if raw_cfg_col.is_empty() {
        None
    } else if !force_override && is_escalated_inbox_name(raw_cfg_col) {
        None
    } else {
        Some(raw_cfg_col.to_string())
    };

    let now = now_utc_iso();
    let next: InboxEngineState = if let Some(custom) = explicit_custom {
        let resolved_col = live_cols.and_then(|cols| {
            cols.iter()
                .find(|c| c.key.eq_ignore_ascii_case(&custom))
                .or_else(|| find_exact_col(cols, &custom))
        });
        let zkey = resolved_col
            .map(|c| c.key.clone())
            .unwrap_or_else(|| {
                prev.as_ref()
                    .filter(|p| p.user_override && p.zotero_name == custom)
                    .map(|p| p.zotero_key.clone())
                    .unwrap_or_default()
            });
        let zname = resolved_col
            .map(|c| {
                if !c.path.trim().is_empty() {
                    c.path.clone()
                } else {
                    c.name.clone()
                }
            })
            .unwrap_or(custom);
        let base_rel = resolve_managed_base_rel_path(
            vault,
            cfg_doc,
            false,
            prev.as_ref().map(|p| p.base_rel_path.as_str()),
        );
        InboxEngineState {
            slot: PF_INBOX_SLOT_KEY.to_string(),
            state: "bound_custom".to_string(),
            managed_marker: PF_INBOX_MANAGED_MARKER.to_string(),
            zotero_key: zkey,
            zotero_name: zname,
            base_rel_path: base_rel,
            collision_from: String::new(),
            user_override: true,
            updated_at: now,
        }
    } else {
        // Automatic managed mode (`pf-inbox` -> `PF-INBOX` -> `PF-INBOX-2`...)
        let reusable_prev = prev.as_ref().filter(|p| !p.user_override);

        if let Some(p) = reusable_prev.filter(|p| !p.zotero_key.trim().is_empty()) {
            // Authoritative key-bound state: follow immutable Zotero collectionKey!
            if let Some(cols) = live_cols {
                if let Some(live) = cols
                    .iter()
                    .find(|c| c.key.eq_ignore_ascii_case(&p.zotero_key))
                {
                    let live_name = if !live.path.trim().is_empty() {
                        live.path.clone()
                    } else {
                        live.name.clone()
                    };
                    let state = if live_name != p.zotero_name {
                        "rebound_by_key".to_string()
                    } else if p.state == "missing_in_zotero" || p.state == "uninitialized" {
                        if p.collision_from.is_empty() {
                            "bound_default".to_string()
                        } else {
                            "bound_escalated".to_string()
                        }
                    } else {
                        p.state.clone()
                    };
                    let escalated = !p.collision_from.is_empty()
                        || live_name.starts_with(PF_INBOX_ESCALATED_NAME);
                    let base_rel = resolve_managed_base_rel_path(
                        vault,
                        cfg_doc,
                        escalated,
                        Some(&p.base_rel_path),
                    );
                    InboxEngineState {
                        slot: PF_INBOX_SLOT_KEY.to_string(),
                        state,
                        managed_marker: PF_INBOX_MANAGED_MARKER.to_string(),
                        zotero_key: live.key.clone(),
                        zotero_name: live_name,
                        base_rel_path: base_rel,
                        collision_from: p.collision_from.clone(),
                        user_override: false,
                        updated_at: now,
                    }
                } else {
                    // Managed Zotero collection was deleted in Zotero: clear stale key,
                    // keep safe non-colliding name ready for next creation.
                    let mut zname = p.zotero_name.clone();
                    let mut collision_from = p.collision_from.clone();
                    if exact_col_exists(cols, &zname) {
                        collision_from = PF_INBOX_DEFAULT_NAME.to_string();
                        zname = pick_free_escalated_name(cols);
                    }
                    let escalated = !collision_from.is_empty()
                        || zname.starts_with(PF_INBOX_ESCALATED_NAME);
                    let base_rel = resolve_managed_base_rel_path(
                        vault,
                        cfg_doc,
                        escalated,
                        Some(&p.base_rel_path),
                    );
                    InboxEngineState {
                        slot: PF_INBOX_SLOT_KEY.to_string(),
                        state: "missing_in_zotero".to_string(),
                        managed_marker: PF_INBOX_MANAGED_MARKER.to_string(),
                        zotero_key: String::new(),
                        zotero_name: zname,
                        base_rel_path: base_rel,
                        collision_from,
                        user_override: false,
                        updated_at: now,
                    }
                }
            } else {
                // Zotero offline: keep bound state intact.
                p.clone()
            }
        } else if let Some(p) = reusable_prev.filter(|p| p.state == "missing_in_zotero") {
            // Previously deleted in Zotero: preserve `zotero_name` and keep `state = "missing_in_zotero"`
            // across subsequent reconciles until the collection is explicitly recreated/rebound.
            if let Some(cols) = live_cols {
                if let Some(live) = find_exact_col(cols, &p.zotero_name) {
                    let escalated = !p.collision_from.is_empty()
                        || p.zotero_name.starts_with(PF_INBOX_ESCALATED_NAME);
                    let base_rel = resolve_managed_base_rel_path(
                        vault,
                        cfg_doc,
                        escalated,
                        Some(&p.base_rel_path),
                    );
                    InboxEngineState {
                        slot: PF_INBOX_SLOT_KEY.to_string(),
                        state: if p.collision_from.is_empty() {
                            "bound_default".to_string()
                        } else {
                            "bound_escalated".to_string()
                        },
                        managed_marker: PF_INBOX_MANAGED_MARKER.to_string(),
                        zotero_key: live.key.clone(),
                        zotero_name: if !live.path.trim().is_empty() {
                            live.path.clone()
                        } else {
                            live.name.clone()
                        },
                        base_rel_path: base_rel,
                        collision_from: p.collision_from.clone(),
                        user_override: false,
                        updated_at: now,
                    }
                } else {
                    p.clone()
                }
            } else {
                p.clone()
            }
        } else if let Some(p) = reusable_prev
            .filter(|p| p.state == "bound_default" || p.state == "bound_escalated")
        {
            // Already resolved & reserved name when Zotero had no conflicting collection:
            // if our reserved exact name now exists in Zotero, bind its immutable key!
            if let Some(cols) = live_cols {
                if let Some(live) = find_exact_col(cols, &p.zotero_name) {
                    let escalated = !p.collision_from.is_empty()
                        || p.zotero_name.starts_with(PF_INBOX_ESCALATED_NAME);
                    let base_rel = resolve_managed_base_rel_path(
                        vault,
                        cfg_doc,
                        escalated,
                        Some(&p.base_rel_path),
                    );
                    InboxEngineState {
                        slot: PF_INBOX_SLOT_KEY.to_string(),
                        state: p.state.clone(),
                        managed_marker: PF_INBOX_MANAGED_MARKER.to_string(),
                        zotero_key: live.key.clone(),
                        zotero_name: if !live.path.trim().is_empty() {
                            live.path.clone()
                        } else {
                            live.name.clone()
                        },
                        base_rel_path: base_rel,
                        collision_from: p.collision_from.clone(),
                        user_override: false,
                        updated_at: now,
                    }
                } else {
                    p.clone()
                }
            } else {
                p.clone()
            }
        } else if let Some(cols) = live_cols {
            // First-time Zotero inspection (prev is None / uninitialized / missing_in_zotero / former custom):
            // If an unmanaged user collection named `pf-inbox` already exists -> escalate to `PF-INBOX`!
            if exact_col_exists(cols, PF_INBOX_DEFAULT_NAME) {
                let escalated_name = pick_free_escalated_name(cols);
                let base_rel = resolve_managed_base_rel_path(
                    vault,
                    cfg_doc,
                    true,
                    prev.as_ref().map(|p| p.base_rel_path.as_str()),
                );
                InboxEngineState {
                    slot: PF_INBOX_SLOT_KEY.to_string(),
                    state: "bound_escalated".to_string(),
                    managed_marker: PF_INBOX_MANAGED_MARKER.to_string(),
                    zotero_key: String::new(),
                    zotero_name: escalated_name,
                    base_rel_path: base_rel,
                    collision_from: PF_INBOX_DEFAULT_NAME.to_string(),
                    user_override: false,
                    updated_at: now,
                }
            } else {
                let base_rel = resolve_managed_base_rel_path(
                    vault,
                    cfg_doc,
                    false,
                    prev.as_ref().map(|p| p.base_rel_path.as_str()),
                );
                InboxEngineState {
                    slot: PF_INBOX_SLOT_KEY.to_string(),
                    state: "bound_default".to_string(),
                    managed_marker: PF_INBOX_MANAGED_MARKER.to_string(),
                    zotero_key: String::new(),
                    zotero_name: PF_INBOX_DEFAULT_NAME.to_string(),
                    base_rel_path: base_rel,
                    collision_from: String::new(),
                    user_override: false,
                    updated_at: now,
                }
            }
        } else {
            // Zotero not yet configured/available: mark uninitialized with default `pf-inbox`.
            let base_rel = resolve_managed_base_rel_path(
                vault,
                cfg_doc,
                false,
                prev.as_ref().map(|p| p.base_rel_path.as_str()),
            );
            InboxEngineState {
                slot: PF_INBOX_SLOT_KEY.to_string(),
                state: "uninitialized".to_string(),
                managed_marker: PF_INBOX_MANAGED_MARKER.to_string(),
                zotero_key: String::new(),
                zotero_name: PF_INBOX_DEFAULT_NAME.to_string(),
                base_rel_path: base_rel,
                collision_from: String::new(),
                user_override: false,
                updated_at: now,
            }
        }
    };

    let changed = match &prev {
        Some(p) => !inbox_state_logical_eq(p, &next),
        None => true,
    };
    if changed {
        if let Ok((mut conn, _lock)) = open_org_rw_db(vault) {
            let _ = maybe_restore_org_snapshot(&mut conn, vault);
            if save_inbox_state(&conn, &next).is_ok() {
                let _ = write_org_snapshot(&conn, vault);
                let _ = bump_vault_state_seq(vault, "org.inbox.reconcile", &[]);
                invalidate_org_cache(Some(vault));
            }
        }
    }
    next
}

fn pick_free_escalated_name(cols: &[LiveZoteroCol]) -> String {
    if !exact_col_exists(cols, PF_INBOX_ESCALATED_NAME) {
        return PF_INBOX_ESCALATED_NAME.to_string();
    }
    for n in 2..=99 {
        let cand = format!("{PF_INBOX_ESCALATED_NAME}-{n}");
        if !exact_col_exists(cols, &cand) {
            return cand;
        }
    }
    format!("{PF_INBOX_ESCALATED_NAME}-managed")
}

/// Convenience wrapper loading canonical `paperforge.json` and live Zotero collections.
pub fn reconcile_inbox_state_from_vault(vault: &Path) -> InboxEngineState {
    let cfg_doc = crate::config_ops::load_canonical_config(vault)
        .map(|c| c.doc)
        .unwrap_or_default();
    let live_cols = live_zotero_cols_from_cfg(&cfg_doc);
    reconcile_inbox_state(vault, &cfg_doc, live_cols.as_deref())
}

/// After `fetch.run` creates/attaches to the managed inbox collection in Zotero,
/// capture its immutable Zotero `collectionKey` into `org_engine_state` + `org-snapshot.json`.
pub fn bind_inbox_collection_after_fetch(
    vault: &Path,
    cfg_doc: &Map<String, Value>,
    target_name_or_key: &str,
) -> InboxEngineState {
    let live_cols = live_zotero_cols_from_cfg(cfg_doc);
    let mut state = reconcile_inbox_state(vault, cfg_doc, live_cols.as_deref());
    let target = target_name_or_key.trim();
    if target.is_empty() {
        return state;
    }
    if let Some(cols) = live_cols.as_deref() {
        let matched = cols
            .iter()
            .find(|c| c.key.eq_ignore_ascii_case(target))
            .or_else(|| find_exact_col(cols, target));
        if let Some(live) = matched {
            let live_name = if !live.path.trim().is_empty() {
                live.path.clone()
            } else {
                live.name.clone()
            };
            if state.zotero_key != live.key || state.zotero_name != live_name {
                state.zotero_key = live.key.clone();
                state.zotero_name = live_name;
                if state.state == "uninitialized" || state.state == "missing_in_zotero" {
                    state.state = if state.collision_from.is_empty() {
                        "bound_default".to_string()
                    } else {
                        "bound_escalated".to_string()
                    };
                }
                state.updated_at = now_utc_iso();
                if let Ok((conn, _lock)) = open_org_rw_db(vault) {
                    if save_inbox_state(&conn, &state).is_ok() {
                        let _ = write_org_snapshot(&conn, vault);
                        let _ = bump_vault_state_seq(vault, "org.inbox.bind", &[]);
                        invalidate_org_cache(Some(vault));
                    }
                }
            }
        }
    }
    state
}

/// Find the live Zotero collection belonging to our managed inbox state
/// (authoritative by `zotero_key` when bound; exact case-sensitive fallback only before key binding).
pub fn find_managed_inbox_live_col<'a>(
    cols: &'a [LiveZoteroCol],
    inbox_state: &InboxEngineState,
) -> Option<&'a LiveZoteroCol> {
    if !inbox_state.zotero_key.trim().is_empty() {
        return cols
            .iter()
            .find(|c| c.key.eq_ignore_ascii_case(&inbox_state.zotero_key));
    }
    find_exact_col(cols, &inbox_state.zotero_name)
}

/// Exact ownership match for managed inbox pills / out-of-scope filtering.
/// Strictly key-authoritative when both `collection_key` and `inbox_state.zotero_key` are present
/// (a mismatched key returns `false` immediately without falling through to a same-named sibling),
/// and strictly case-sensitive when comparing names so escalated `PF-INBOX` NEVER collides with
/// a user's pre-existing lowercase `pf-inbox` collection!
pub fn matches_managed_inbox(
    collection_path: &str,
    collection_key: Option<&str>,
    inbox_state: &InboxEngineState,
) -> bool {
    if let (Some(ck), false) = (
        collection_key.map(str::trim).filter(|s| !s.is_empty()),
        inbox_state.zotero_key.trim().is_empty(),
    ) {
        return ck.eq_ignore_ascii_case(&inbox_state.zotero_key);
    }
    let c = collection_path.trim();
    let target = inbox_state.zotero_name.trim();
    if c.is_empty() || target.is_empty() {
        return false;
    }
    c == target
        || c.strip_prefix(target)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Create the managed Inbox Base file (`Bases/pf-inbox.base`, or escalated `Bases/PF-INBOX.base`)
/// carrying `# paperforge-managed: __pf_managed_inbox_v1__`. Never overwrites an existing file.
pub fn ensure_managed_inbox_base(
    vault: &Path,
    lit_dir_rel: &str,
    inbox_state: &InboxEngineState,
) -> Result<bool, String> {
    let rel = inbox_state.base_rel_path.trim();
    if rel.is_empty() {
        return Ok(false);
    }
    let inbox_path = vault.join(rel);
    if inbox_path.exists() {
        let broken_unindented = fs::read_to_string(&inbox_path)
            .ok()
            .is_some_and(|s| crate::sync_ops::is_broken_unindented_base_yaml(&s));
        if !broken_unindented {
            return Ok(false);
        }
    }
    let clean_filter = lit_dir_rel
        .trim()
        .replace('\\', "/")
        .trim_matches('/')
        .replace('"', "\\\"");
    let folder_filter = if clean_filter.is_empty() {
        "Resources/Literature".to_string()
    } else {
        clean_filter
    };
    let view_name = inbox_state.zotero_name.replace('"', "\\\"");
    let content = [
        "# paperforge-base-schema: 2".to_string(),
        format!("# paperforge-managed: {PF_INBOX_MANAGED_MARKER}"),
        "# paperforge-base-view: inbox".to_string(),
        format!("# paperforge-inbox-slot: {PF_INBOX_SLOT_KEY}"),
        "filters:".to_string(),
        "  and:".to_string(),
        format!("    - file.inFolder(\"{folder_filter}\")"),
        "    - file.ext == \"md\"".to_string(),
        "    - \"!zotero_key.isEmpty()\"".to_string(),
        "properties:".to_string(),
        "  zotero_key:".to_string(),
        "    displayName: \"Zotero Key\"".to_string(),
        "  title:".to_string(),
        "    displayName: \"标题\"".to_string(),
        "  year:".to_string(),
        "    displayName: \"年份\"".to_string(),
        "  first_author:".to_string(),
        "    displayName: \"第一作者\"".to_string(),
        "  journal:".to_string(),
        "    displayName: \"期刊\"".to_string(),
        "  impact_factor:".to_string(),
        "    displayName: \"IF\"".to_string(),
        "  projects:".to_string(),
        "    displayName: \"项目归属\"".to_string(),
        "  domain:".to_string(),
        "    displayName: \"领域\"".to_string(),
        "  has_pdf:".to_string(),
        "    displayName: \"附件\"".to_string(),
        "  do_ocr:".to_string(),
        "    displayName: \"OCR\"".to_string(),
        "  analyze:".to_string(),
        "    displayName: \"精读\"".to_string(),
        "  ocr_status:".to_string(),
        "    displayName: \"状态\"".to_string(),
        "  ocr_time:".to_string(),
        "    displayName: \"解析时间\"".to_string(),
        "  deep_reading_status:".to_string(),
        "    displayName: \"精读状态\"".to_string(),
        "  pdf_path:".to_string(),
        "    displayName: \"PDF 路径\"".to_string(),
        "views:".to_string(),
        format!("  # PAPERFORGE_VIEW: {view_name}"),
        "  - type: paperforge-table".to_string(),
        format!("    name: \"{view_name}\""),
        "    order:".to_string(),
        "      - title".to_string(),
        "      - projects".to_string(),
        "      - first_author".to_string(),
        "      - year".to_string(),
        "      - journal".to_string(),
        "      - impact_factor".to_string(),
        "      - ocr_status".to_string(),
        String::new(),
    ]
    .join("\n");
    crate::platform::atomic_write_bytes(&inbox_path, content.as_bytes())
        .map_err(|e| format!("Failed to write managed inbox Base ({rel}): {e}"))?;
    Ok(true)
}

/// Single fast read of all paper -> `(sorted hierarchical paths, sorted folder_ids)`.
/// Used by `handle_base_snapshot_with_bg` and `sync_ops`.
pub fn read_all_org_project_paths(conn: &Connection) -> HashMap<String, (Vec<String>, Vec<String>)> {
    let Ok(folders) = load_all_folders(conn) else {
        return HashMap::new();
    };
    if folders.is_empty() {
        return HashMap::new();
    }
    let Ok(memberships) = load_all_memberships(conn) else {
        return HashMap::new();
    };
    let paths = compute_folder_paths(&folders);
    let mut by_paper: HashMap<String, (BTreeSet<String>, BTreeSet<String>)> = HashMap::new();
    for m in memberships {
        if let Some(p) = paths.get(&m.folder_id) {
            let entry = by_paper.entry(m.paper_key).or_default();
            entry.0.insert(p.clone());
            entry.1.insert(m.folder_id);
        }
    }
    by_paper
        .into_iter()
        .map(|(k, (ps, ids))| (k, (ps.into_iter().collect(), ids.into_iter().collect())))
        .collect()
}

/// Read sorted unique hierarchical folder paths for a single `paper_key`.
pub fn read_paper_org_project_paths(conn: &Connection, paper_key: &str) -> Vec<String> {
    let Ok(folders) = load_all_folders(conn) else {
        return Vec::new();
    };
    if folders.is_empty() || !table_exists(conn, "org_memberships") {
        return Vec::new();
    }
    let paths = compute_folder_paths(&folders);
    let Ok(mut stmt) =
        conn.prepare("SELECT folder_id FROM org_memberships WHERE paper_key = ?1")
    else {
        return Vec::new();
    };
    let mut set = BTreeSet::new();
    if let Ok(rows) = stmt.query_map([paper_key], |r| r.get::<_, String>(0)) {
        for fid in rows.flatten() {
            if let Some(p) = paths.get(&fid) {
                set.insert(p.clone());
            }
        }
    }
    set.into_iter().collect()
}

/// Resolve an `org_folder` filter string (matching exact folder `id`, exact `name`,
/// exact hierarchical `path`, OR `path/` subtree prefix, case-insensitive) into matching
/// folder IDs for native SQL JOIN filtering.
pub fn resolve_matching_folder_ids(conn: &Connection, filter: &str) -> Vec<String> {
    let q = filter.trim();
    if q.is_empty() {
        return Vec::new();
    }
    let Ok(folders) = load_all_folders(conn) else {
        return Vec::new();
    };
    if folders.is_empty() {
        return Vec::new();
    }
    let paths = compute_folder_paths(&folders);
    let q_lower = q.to_lowercase();

    // First find direct anchor matches (by id, path, or name)
    let mut matched: HashSet<String> = HashSet::new();
    let mut matched_paths: Vec<String> = Vec::new();
    for f in &folders {
        let fpath = paths.get(&f.id).map(String::as_str).unwrap_or("");
        let fpath_lower = fpath.to_lowercase();
        let prefix = format!("{q_lower}/");
        if (f.id == q
            || f.name.to_lowercase() == q_lower
            || fpath_lower == q_lower
            || fpath_lower.starts_with(&prefix))
            && matched.insert(f.id.clone())
            && !fpath_lower.is_empty()
        {
            matched_paths.push(fpath_lower);
        }
    }
    // Include descendant folders when matched by folder ID or parent folder name
    if !matched_paths.is_empty() {
        for f in &folders {
            let fpath_lower = paths
                .get(&f.id)
                .map(|s| s.to_lowercase())
                .unwrap_or_default();
            if matched_paths
                .iter()
                .any(|mp| fpath_lower.starts_with(&format!("{mp}/")))
            {
                matched.insert(f.id.clone());
            }
        }
    }
    let mut ids: Vec<String> = matched.into_iter().collect();
    ids.sort();
    ids
}

fn collect_descendant_folder_ids(folders: &[OrgFolderRow], root_id: &str) -> Vec<String> {
    let mut children_by_parent: HashMap<&str, Vec<&str>> = HashMap::new();
    for f in folders {
        if let Some(pid) = f.parent_id.as_deref() {
            children_by_parent.entry(pid).or_default().push(f.id.as_str());
        }
    }
    let mut out = Vec::new();
    let mut stack = vec![root_id];
    let mut visited = HashSet::new();
    while let Some(cur) = stack.pop() {
        if !visited.insert(cur) {
            continue;
        }
        out.push(cur.to_string());
        if let Some(kids) = children_by_parent.get(cur) {
            for k in kids {
                stack.push(k);
            }
        }
    }
    out
}

fn yaml_escape_scalar(raw: &str) -> String {
    let escaped = raw
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\r', '\n'], " ");
    format!("\"{escaped}\"")
}

/// Pure function: update ONLY `projects:` inside the leading YAML frontmatter block
/// (`--- ... ---`), preserving 100% of user YAML keys, comments, line endings, and body.
/// Returns `Some(updated_content)` when a change is needed, or `None` if already identical
/// or if the file has no valid leading YAML frontmatter.
pub fn update_frontmatter_projects(content: &str, projects: &[String]) -> Option<String> {
    let eol = if content.contains("\r\n") { "\r\n" } else { "\n" };
    let has_bom = content.starts_with('\u{feff}');
    let body_src = content.strip_prefix('\u{feff}').unwrap_or(content);

    // Must start with `---\n` or `---\r\n`
    let after_open = body_src
        .strip_prefix("---\r\n")
        .or_else(|| body_src.strip_prefix("---\n"))?;

    // Locate closing `---` line
    let mut fm_lines: Vec<&str> = Vec::new();
    let mut rest_start_byte: Option<usize> = None;
    let mut offset = 0usize;
    for chunk in after_open.split_inclusive('\n') {
        let stripped = chunk.trim_end_matches(['\r', '\n']);
        if stripped == "---" {
            rest_start_byte = Some(offset + chunk.len());
            break;
        }
        fm_lines.push(stripped);
        offset += chunk.len();
    }
    // Handle case where closing `---` is at EOF with no trailing newline
    if rest_start_byte.is_none() && offset < after_open.len() {
        let tail = after_open[offset..].trim_end_matches(['\r', '\n']);
        if tail == "---" {
            rest_start_byte = Some(after_open.len());
        }
    }
    let rest_idx = rest_start_byte?;
    let trailing_body = &after_open[rest_idx..];

    // Build replacement lines for `projects:`
    let mut replacement: Vec<String> = Vec::new();
    if projects.is_empty() {
        replacement.push("projects: []".to_string());
    } else {
        replacement.push("projects:".to_string());
        for p in projects {
            replacement.push(format!("  - {}", yaml_escape_scalar(p)));
        }
    }

    // Find existing top-level `projects:` block (including indented list items / continuation lines)
    let mut new_fm_lines: Vec<String> = Vec::with_capacity(fm_lines.len() + replacement.len());
    let mut found_projects = false;
    let mut i = 0usize;
    while i < fm_lines.len() {
        let line = fm_lines[i];
        let is_projects_key = !line.starts_with(' ')
            && !line.starts_with('\t')
            && line
                .strip_prefix("projects:")
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t'));
        if is_projects_key && !found_projects {
            found_projects = true;
            new_fm_lines.extend(replacement.iter().cloned());
            i += 1;
            // Skip all indented list/continuation lines belonging to old `projects:`
            while i < fm_lines.len() {
                let next = fm_lines[i];
                if next.starts_with(' ') || next.starts_with('\t') {
                    i += 1;
                } else {
                    break;
                }
            }
            continue;
        }
        new_fm_lines.push(line.to_string());
        i += 1;
    }

    if !found_projects {
        // Insert right after `collection_tags:` block if present, else at end of frontmatter.
        let mut insert_at = new_fm_lines.len();
        for idx in 0..new_fm_lines.len() {
            let line = &new_fm_lines[idx];
            if !line.starts_with(' ')
                && !line.starts_with('\t')
                && line.starts_with("collection_tags:")
            {
                let mut end = idx + 1;
                while end < new_fm_lines.len()
                    && (new_fm_lines[end].starts_with(' ') || new_fm_lines[end].starts_with('\t'))
                {
                    end += 1;
                }
                insert_at = end;
                break;
            }
        }
        new_fm_lines.splice(insert_at..insert_at, replacement);
    }

    let mut rebuilt = String::with_capacity(content.len() + 64);
    if has_bom {
        rebuilt.push('\u{feff}');
    }
    rebuilt.push_str("---");
    rebuilt.push_str(eol);
    for l in &new_fm_lines {
        rebuilt.push_str(l);
        rebuilt.push_str(eol);
    }
    rebuilt.push_str("---");
    if !trailing_body.is_empty() || after_open[..rest_idx].ends_with('\n') {
        rebuilt.push_str(eol);
    }
    rebuilt.push_str(trailing_body);

    if rebuilt == content {
        None
    } else {
        Some(rebuilt)
    }
}

fn lookup_note_path_for_paper(vault: &Path, conn: &Connection, paper_key: &str) -> Option<PathBuf> {
    let mut raw_rel = String::new();
    if table_exists(conn, "papers") {
        if let Ok(mut stmt) = conn.prepare_cached(
            "SELECT COALESCE(main_note_path, ''), COALESCE(note_path, '') FROM papers WHERE zotero_key = ?1",
        ) {
            if let Ok((mp, np)) = stmt.query_row([paper_key], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                if !mp.trim().is_empty() {
                    raw_rel = mp.trim().to_string();
                } else if !np.trim().is_empty() {
                    raw_rel = np.trim().to_string();
                }
            }
        }
    }
    if raw_rel.is_empty() && table_exists(conn, "workspace_registry") {
        if let Ok(mut stmt) = conn.prepare_cached(
            "SELECT COALESCE(main_note_relpath, '') FROM workspace_registry WHERE zotero_key = ?1",
        ) {
            if let Ok(mp) = stmt.query_row([paper_key], |r| r.get::<_, String>(0)) {
                if !mp.trim().is_empty() {
                    raw_rel = mp.trim().to_string();
                }
            }
        }
    }
    if raw_rel.is_empty() {
        return None;
    }
    let p = PathBuf::from(&raw_rel);
    if p.is_absolute() {
        Some(p)
    } else {
        Some(vault.join(&p))
    }
}

/// Atomically project `projects: [...]` into YAML frontmatter of ONLY `affected_keys`.
/// Returns `(updated_notes, projection_warnings)` so read/write/missing-note failures
/// are surfaced to the caller instead of being silently swallowed.
fn project_frontmatter_for_keys(
    vault: &Path,
    conn: &Connection,
    affected_keys: &BTreeSet<String>,
) -> (usize, Vec<String>) {
    if affected_keys.is_empty() {
        return (0, Vec::new());
    }
    let all_projects = read_all_org_project_paths(conn);
    let mut updated = 0usize;
    let mut warnings: Vec<String> = Vec::new();
    for key in affected_keys {
        let Some(note_path) = lookup_note_path_for_paper(vault, conn, key) else {
            continue;
        };
        if !note_path.is_file() {
            warnings.push(format!("{key}: note file missing at {}", note_path.display()));
            continue;
        }
        let raw = match fs::read_to_string(&note_path) {
            Ok(s) => s,
            Err(e) => {
                warnings.push(format!(
                    "{key}: failed to read note {}: {e}",
                    note_path.display()
                ));
                continue;
            }
        };
        let proj_paths = all_projects
            .get(key)
            .map(|(paths, _)| paths.as_slice())
            .unwrap_or(&[]);
        let Some(next_content) = update_frontmatter_projects(&raw, proj_paths) else {
            continue;
        };
        match crate::platform::atomic_write_bytes(&note_path, next_content.as_bytes()) {
            Ok(()) => updated += 1,
            Err(e) => warnings.push(format!(
                "{key}: failed to write note {}: {e}",
                note_path.display()
            )),
        }
    }
    (updated, warnings)
}

fn build_tree_value(conn: &Connection, vault: &Path) -> Result<Value, String> {
    let folders = load_all_folders(conn)?;
    let memberships = load_all_memberships(conn)?;
    let paths = compute_folder_paths(&folders);

    let has_papers_table = table_exists(conn, "papers");
    let live_paper_keys: Option<HashSet<String>> = if has_papers_table {
        let mut keys = HashSet::new();
        if let Ok(mut stmt) = conn.prepare("SELECT zotero_key FROM papers") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for k in rows.flatten() {
                    if !k.trim().is_empty() {
                        keys.insert(k);
                    }
                }
            }
        }
        Some(keys)
    } else {
        None
    };

    let mut count_by_folder: HashMap<&str, usize> = HashMap::new();
    let mut memberships_by_paper: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut categorized_papers: HashSet<String> = HashSet::new();

    for m in &memberships {
        if let Some(ref live) = live_paper_keys {
            if !live.contains(&m.paper_key) {
                continue;
            }
        }
        *count_by_folder.entry(m.folder_id.as_str()).or_insert(0) += 1;
        memberships_by_paper
            .entry(m.paper_key.clone())
            .or_default()
            .push(m.folder_id.clone());
        categorized_papers.insert(m.paper_key.clone());
    }

    let folder_json: Vec<Value> = folders
        .iter()
        .map(|f| {
            let path = paths.get(&f.id).cloned().unwrap_or_else(|| f.name.clone());
            let count = count_by_folder.get(f.id.as_str()).copied().unwrap_or(0);
            json!({
                "id": f.id,
                "parent_id": f.parent_id,
                "name": f.name,
                "color": f.color,
                "sort_order": f.sort_order,
                "path": path,
                "count": count,
            })
        })
        .collect();

    // Compute counts: total, uncategorized, missing_pdf
    let (total, uncategorized, missing_pdf) = if has_papers_table {
        let t: i64 = conn
            .query_row("SELECT COUNT(*) FROM papers", [], |r| r.get(0))
            .unwrap_or(0);
        let u: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM papers p
                 WHERE NOT EXISTS (SELECT 1 FROM org_memberships m WHERE m.paper_key = p.zotero_key)",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let mp: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM papers WHERE COALESCE(has_pdf, 0) = 0",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        (t, u, mp)
    } else {
        // Graceful fallback when papers table hasn't been built yet
        let idx_path = resolve_engine_dir(vault)
            .join("indexes")
            .join("formal-library.json");
        let items: Vec<Value> = fs::read_to_string(&idx_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| match v {
                Value::Object(m) => m.get("items").and_then(Value::as_array).cloned(),
                Value::Array(a) => Some(a),
                _ => None,
            })
            .unwrap_or_default();
        let t = items.len() as i64;
        let mut u = 0i64;
        let mut mp = 0i64;
        for item in &items {
            let k = item.get("zotero_key").and_then(Value::as_str).unwrap_or("");
            if !k.is_empty() && !categorized_papers.contains(k) {
                u += 1;
            }
            if item.get("has_pdf").and_then(Value::as_bool) != Some(true) {
                mp += 1;
            }
        }
        (t, u, mp)
    };

    let mut mem_map = Map::new();
    for (k, v) in memberships_by_paper {
        mem_map.insert(k, json!(v));
    }
    let inbox_state = load_inbox_state(conn);

    Ok(json!({
        "folders": folder_json,
        "memberships": Value::Object(mem_map),
        "inbox_state": inbox_state,
        "counts": {
            "total": total,
            "uncategorized": uncategorized,
            "missing_pdf": missing_pdf,
        }
    }))
}

fn find_folder_json_in_tree(tree: &Value, id: &str) -> Value {
    tree.get("folders")
        .and_then(Value::as_array)
        .and_then(|arr| arr.iter().find(|f| f.get("id").and_then(Value::as_str) == Some(id)))
        .cloned()
        .unwrap_or(Value::Null)
}

/// RPC `org.tree`: returns `{ folders, memberships, counts }`.
/// Uses a fingerprint-validated in-memory cache (`db` + `-wal` + `formal-library.json`
/// + `org-snapshot.json` mtime/len + `state_seq`) and falls back to read-only SQLite
/// WITHOUT acquiring `paperforge.db.write.lock` unless snapshot restore is needed.
pub fn handle_org_tree(vault: &Path) -> Value {
    let vkey = canonical_vault_key(vault);
    let fp = compute_org_tree_fingerprint(vault);
    {
        let mut cache = org_tree_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.get_mut(&vkey) {
            if entry.fingerprint == fp {
                entry.last_access = ORG_CACHE_CLOCK.fetch_add(1, Ordering::Relaxed);
                return entry.envelope.clone();
            }
        }
    }

    let db_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db");
    let ro_conn = crate::query_ops::open_readonly_db(&db_path);
    if !needs_snapshot_restore_readonly(ro_conn.as_ref(), vault, true, true) {
        if let Some(conn) = ro_conn {
            return match build_tree_value(&conn, vault) {
                Ok(tree) => {
                    let env = pf_ok("org.tree", tree);
                    store_org_tree_cache(vault, fp, &env);
                    env
                }
                Err(e) => pf_err("org.tree", "DB_ERROR", &e, json!({}), &[]),
            };
        }
        if let Ok(mem_conn) = Connection::open_in_memory() {
            return match build_tree_value(&mem_conn, vault) {
                Ok(tree) => {
                    let env = pf_ok("org.tree", tree);
                    store_org_tree_cache(vault, fp, &env);
                    env
                }
                Err(e) => pf_err("org.tree", "DB_ERROR", &e, json!({}), &[]),
            };
        }
    }
    drop(ro_conn);

    let (mut conn, _lock) = match open_org_rw_db(vault) {
        Ok(x) => x,
        Err(e) => return pf_err("org.tree", "DB_ERROR", &e, json!({}), &[]),
    };
    if let Err(e) = maybe_restore_org_snapshot(&mut conn, vault) {
        return pf_err("org.tree", "SNAPSHOT_RESTORE_ERROR", &e, json!({}), &[]);
    }
    match build_tree_value(&conn, vault) {
        Ok(tree) => {
            let env = pf_ok("org.tree", tree);
            let fresh_fp = compute_org_tree_fingerprint(vault);
            store_org_tree_cache(vault, fresh_fp, &env);
            env
        }
        Err(e) => pf_err("org.tree", "DB_ERROR", &e, json!({}), &[]),
    }
}

fn extract_folder_id<'a>(req: &'a Value) -> &'a str {
    req.get("folder_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            req.get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("")
}

/// RPC `org.folder.create`: `{ name, parent_id?, color? }`.
pub fn handle_org_folder_create(vault: &Path, req: &Value) -> Value {
    let name = req
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if name.is_empty() {
        return pf_err(
            "org.folder.create",
            "VALIDATION_ERROR",
            "`name` is required and cannot be empty",
            json!({}),
            &[],
        );
    }
    if name.contains('\0') || name.contains('\r') || name.contains('\n') {
        return pf_err(
            "org.folder.create",
            "VALIDATION_ERROR",
            "`name` cannot contain control characters",
            json!({}),
            &[],
        );
    }
    if name.contains('/') {
        return pf_err(
            "org.folder.create",
            "VALIDATION_ERROR",
            "`name` cannot contain '/'",
            json!({}),
            &[],
        );
    }
    let parent_id = req
        .get("parent_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let color = req
        .get("color")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    let (mut conn, _lock) = match open_org_rw_db(vault) {
        Ok(x) => x,
        Err(e) => return pf_err("org.folder.create", "DB_ERROR", &e, json!({}), &[]),
    };
    let _ = maybe_restore_org_snapshot(&mut conn, vault);

    let all_folders = match load_all_folders(&conn) {
        Ok(f) => f,
        Err(e) => return pf_err("org.folder.create", "DB_ERROR", &e, json!({}), &[]),
    };

    if let Some(ref pid) = parent_id {
        if !all_folders.iter().any(|f| f.id == *pid) {
            return pf_err(
                "org.folder.create",
                "NOT_FOUND",
                &format!("Parent folder '{pid}' not found"),
                json!({ "parent_id": pid }),
                &[],
            );
        }
    }

    let name_lower = name.to_lowercase();
    if all_folders
        .iter()
        .any(|f| f.parent_id == parent_id && f.name.to_lowercase() == name_lower)
    {
        return pf_err(
            "org.folder.create",
            "VALIDATION_ERROR",
            &format!("Sibling folder '{name}' already exists"),
            json!({ "name": name, "parent_id": parent_id }),
            &[],
        );
    }

    let next_order: i64 = match &parent_id {
        Some(pid) => conn
            .query_row(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM org_folders WHERE parent_id = ?1",
                [pid],
                |r| r.get(0),
            )
            .unwrap_or(0),
        None => conn
            .query_row(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM org_folders WHERE parent_id IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0),
    };

    let id = next_folder_id();
    let now = now_utc_iso();
    let tx = match conn.transaction() {
        Ok(t) => t,
        Err(e) => return pf_err("org.folder.create", "DB_ERROR", &e.to_string(), json!({}), &[]),
    };
    if let Err(e) = tx.execute(
        "INSERT INTO org_folders (id, parent_id, name, color, sort_order, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![id, parent_id, name, color, next_order, now, now],
    ) {
        return pf_err("org.folder.create", "DB_ERROR", &e.to_string(), json!({}), &[]);
    }
    if let Err(e) = tx.commit() {
        return pf_err("org.folder.create", "DB_ERROR", &e.to_string(), json!({}), &[]);
    }

    let snapshot_warning = write_org_snapshot(&conn, vault).err();
    bump_vault_state_seq(vault, "org.folder.create", &[]);
    invalidate_org_cache(Some(vault));

    let mut warnings: Vec<String> = Vec::new();
    if let Some(ref sw) = snapshot_warning {
        warnings.push(format!("org-snapshot.json write failed: {sw}"));
    }

    match build_tree_value(&conn, vault) {
        Ok(tree) => {
            let folder = find_folder_json_in_tree(&tree, &id);
            let mut data = json!({
                "folder": folder,
                "tree": tree,
            });
            if let Some(obj) = data.as_object_mut() {
                if let Some(sw) = snapshot_warning {
                    obj.insert("snapshot_warning".to_string(), json!(sw));
                }
                if !warnings.is_empty() {
                    obj.insert("warnings".to_string(), json!(warnings));
                }
            }
            pf_ok("org.folder.create", data)
        }
        Err(e) => pf_err("org.folder.create", "DB_ERROR", &e, json!({}), &[]),
    }
}

/// RPC `org.folder.rename`: `{ folder_id | id, name, color? }`.
pub fn handle_org_folder_rename(vault: &Path, req: &Value) -> Value {
    let id = extract_folder_id(req);
    let name = req
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if id.is_empty() || name.is_empty() {
        return pf_err(
            "org.folder.rename",
            "VALIDATION_ERROR",
            "`folder_id` (or string `id`) and non-empty `name` are required",
            json!({}),
            &[],
        );
    }
    if name.contains('\0') || name.contains('\r') || name.contains('\n') {
        return pf_err(
            "org.folder.rename",
            "VALIDATION_ERROR",
            "`name` cannot contain control characters",
            json!({}),
            &[],
        );
    }
    if name.contains('/') {
        return pf_err(
            "org.folder.rename",
            "VALIDATION_ERROR",
            "`name` cannot contain '/'",
            json!({}),
            &[],
        );
    }
    let color_opt = req
        .get("color")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string());

    let (mut conn, _lock) = match open_org_rw_db(vault) {
        Ok(x) => x,
        Err(e) => return pf_err("org.folder.rename", "DB_ERROR", &e, json!({}), &[]),
    };
    let _ = maybe_restore_org_snapshot(&mut conn, vault);

    let all_folders = match load_all_folders(&conn) {
        Ok(f) => f,
        Err(e) => return pf_err("org.folder.rename", "DB_ERROR", &e, json!({}), &[]),
    };
    let Some(target) = all_folders.iter().find(|f| f.id == id) else {
        return pf_err(
            "org.folder.rename",
            "NOT_FOUND",
            &format!("Folder '{id}' not found"),
            json!({ "id": id }),
            &[],
        );
    };

    let name_lower = name.to_lowercase();
    if all_folders
        .iter()
        .any(|f| f.id != id && f.parent_id == target.parent_id && f.name.to_lowercase() == name_lower)
    {
        return pf_err(
            "org.folder.rename",
            "VALIDATION_ERROR",
            &format!("Sibling folder '{name}' already exists"),
            json!({ "name": name, "parent_id": target.parent_id }),
            &[],
        );
    }

    // Collect affected paper keys across this folder AND all descendant subfolders
    // (because renaming a parent changes child hierarchical paths!).
    let subtree_ids = collect_descendant_folder_ids(&all_folders, id);
    let mut affected_keys = BTreeSet::new();
    if let Ok(mut st) =
        conn.prepare_cached("SELECT paper_key FROM org_memberships WHERE folder_id = ?1")
    {
        for fid in &subtree_ids {
            if let Ok(rows) = st.query_map([fid], |r| r.get::<_, String>(0)) {
                for pk in rows.flatten() {
                    affected_keys.insert(pk);
                }
            }
        }
    }

    let now = now_utc_iso();
    let tx = match conn.transaction() {
        Ok(t) => t,
        Err(e) => return pf_err("org.folder.rename", "DB_ERROR", &e.to_string(), json!({}), &[]),
    };
    let exec_res = if let Some(ref c) = color_opt {
        tx.execute(
            "UPDATE org_folders SET name = ?1, color = ?2, updated_at = ?3 WHERE id = ?4",
            params![name, c, now, id],
        )
    } else {
        tx.execute(
            "UPDATE org_folders SET name = ?1, updated_at = ?2 WHERE id = ?3",
            params![name, now, id],
        )
    };
    if let Err(e) = exec_res {
        return pf_err("org.folder.rename", "DB_ERROR", &e.to_string(), json!({}), &[]);
    }
    if let Err(e) = tx.commit() {
        return pf_err("org.folder.rename", "DB_ERROR", &e.to_string(), json!({}), &[]);
    }

    let snapshot_warning = write_org_snapshot(&conn, vault).err();
    let (updated_notes, projection_warnings) =
        project_frontmatter_for_keys(vault, &conn, &affected_keys);
    let key_refs: Vec<&str> = affected_keys.iter().map(String::as_str).collect();
    bump_vault_state_seq(vault, "org.folder.rename", &key_refs);
    invalidate_org_cache(Some(vault));

    let mut warnings: Vec<String> = Vec::new();
    if let Some(ref sw) = snapshot_warning {
        warnings.push(format!("org-snapshot.json write failed: {sw}"));
    }
    warnings.extend(projection_warnings.iter().cloned());

    match build_tree_value(&conn, vault) {
        Ok(tree) => {
            let folder = find_folder_json_in_tree(&tree, id);
            let mut data = json!({
                "folder": folder,
                "updated_notes": updated_notes,
                "projection_warnings": projection_warnings,
                "tree": tree,
            });
            if let Some(obj) = data.as_object_mut() {
                if let Some(sw) = snapshot_warning {
                    obj.insert("snapshot_warning".to_string(), json!(sw));
                }
                if !warnings.is_empty() {
                    obj.insert("warnings".to_string(), json!(warnings));
                }
            }
            pf_ok("org.folder.rename", data)
        }
        Err(e) => pf_err("org.folder.rename", "DB_ERROR", &e, json!({}), &[]),
    }
}

/// RPC `org.folder.delete`: `{ folder_id | id }` — cascades subfolders & memberships, NEVER deletes papers/notes!
pub fn handle_org_folder_delete(vault: &Path, req: &Value) -> Value {
    let id = extract_folder_id(req);
    if id.is_empty() {
        return pf_err(
            "org.folder.delete",
            "VALIDATION_ERROR",
            "`folder_id` (or string `id`) is required",
            json!({}),
            &[],
        );
    }

    let (mut conn, _lock) = match open_org_rw_db(vault) {
        Ok(x) => x,
        Err(e) => return pf_err("org.folder.delete", "DB_ERROR", &e, json!({}), &[]),
    };
    let _ = maybe_restore_org_snapshot(&mut conn, vault);

    let all_folders = match load_all_folders(&conn) {
        Ok(f) => f,
        Err(e) => return pf_err("org.folder.delete", "DB_ERROR", &e, json!({}), &[]),
    };
    if !all_folders.iter().any(|f| f.id == id) {
        return pf_err(
            "org.folder.delete",
            "NOT_FOUND",
            &format!("Folder '{id}' not found"),
            json!({ "id": id }),
            &[],
        );
    }

    let deleted_ids = collect_descendant_folder_ids(&all_folders, id);
    let mut affected_keys = BTreeSet::new();
    if let Ok(mut st) =
        conn.prepare_cached("SELECT paper_key FROM org_memberships WHERE folder_id = ?1")
    {
        for fid in &deleted_ids {
            if let Ok(rows) = st.query_map([fid], |r| r.get::<_, String>(0)) {
                for pk in rows.flatten() {
                    affected_keys.insert(pk);
                }
            }
        }
    }

    let tx = match conn.transaction() {
        Ok(t) => t,
        Err(e) => return pf_err("org.folder.delete", "DB_ERROR", &e.to_string(), json!({}), &[]),
    };
    {
        let mut del_stmt = match tx.prepare_cached("DELETE FROM org_folders WHERE id = ?1") {
            Ok(s) => s,
            Err(e) => return pf_err("org.folder.delete", "DB_ERROR", &e.to_string(), json!({}), &[]),
        };
        for fid in &deleted_ids {
            // Explicit delete cascades `org_memberships` via ON DELETE CASCADE.
            if let Err(e) = del_stmt.execute([fid]) {
                return pf_err("org.folder.delete", "DB_ERROR", &e.to_string(), json!({}), &[]);
            }
        }
    }
    if let Err(e) = tx.commit() {
        return pf_err("org.folder.delete", "DB_ERROR", &e.to_string(), json!({}), &[]);
    }

    let snapshot_warning = write_org_snapshot(&conn, vault).err();
    let (updated_notes, projection_warnings) =
        project_frontmatter_for_keys(vault, &conn, &affected_keys);
    let key_refs: Vec<&str> = affected_keys.iter().map(String::as_str).collect();
    bump_vault_state_seq(vault, "org.folder.delete", &key_refs);
    invalidate_org_cache(Some(vault));

    let mut warnings: Vec<String> = Vec::new();
    if let Some(ref sw) = snapshot_warning {
        warnings.push(format!("org-snapshot.json write failed: {sw}"));
    }
    warnings.extend(projection_warnings.iter().cloned());

    match build_tree_value(&conn, vault) {
        Ok(tree) => {
            let mut data = json!({
                "deleted_ids": deleted_ids,
                "updated_notes": updated_notes,
                "projection_warnings": projection_warnings,
                "tree": tree,
            });
            if let Some(obj) = data.as_object_mut() {
                if let Some(sw) = snapshot_warning {
                    obj.insert("snapshot_warning".to_string(), json!(sw));
                }
                if !warnings.is_empty() {
                    obj.insert("warnings".to_string(), json!(warnings));
                }
            }
            pf_ok("org.folder.delete", data)
        }
        Err(e) => pf_err("org.folder.delete", "DB_ERROR", &e, json!({}), &[]),
    }
}

/// RPC `org.assign`: `{ folder_id, add_keys?: string[], remove_keys?: string[] }`.
/// ACID batch membership update + snapshot + Frontmatter `projects:` projection on affected notes only.
pub fn handle_org_assign(vault: &Path, req: &Value) -> Value {
    let folder_id = req
        .get("folder_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if folder_id.is_empty() {
        return pf_err(
            "org.assign",
            "VALIDATION_ERROR",
            "`folder_id` is required",
            json!({}),
            &[],
        );
    }

    let parse_keys = |field: &str| -> Vec<String> {
        req.get(field)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };
    let add_keys = parse_keys("add_keys");
    let remove_keys = parse_keys("remove_keys");

    let (mut conn, _lock) = match open_org_rw_db(vault) {
        Ok(x) => x,
        Err(e) => return pf_err("org.assign", "DB_ERROR", &e, json!({}), &[]),
    };
    let _ = maybe_restore_org_snapshot(&mut conn, vault);

    let exists: bool = conn
        .query_row("SELECT 1 FROM org_folders WHERE id = ?1", [folder_id], |_| Ok(true))
        .unwrap_or(false);
    if !exists {
        return pf_err(
            "org.assign",
            "NOT_FOUND",
            &format!("Folder '{folder_id}' not found"),
            json!({ "folder_id": folder_id }),
            &[],
        );
    }

    if !add_keys.is_empty() && table_exists(&conn, "papers") {
        let mut unknown_keys: Vec<String> = Vec::new();
        let mut check_stmt = match conn
            .prepare_cached("SELECT 1 FROM papers WHERE zotero_key = ?1")
        {
            Ok(s) => s,
            Err(e) => return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]),
        };
        for k in &add_keys {
            let known: bool = check_stmt
                .query_row([k.as_str()], |_| Ok(true))
                .unwrap_or(false);
            if !known {
                unknown_keys.push(k.clone());
            }
        }
        if !unknown_keys.is_empty() {
            unknown_keys.sort();
            unknown_keys.dedup();
            return pf_err(
                "org.assign",
                "VALIDATION_ERROR",
                &format!("Unknown paper key(s): {}", unknown_keys.join(", ")),
                json!({ "unknown_keys": unknown_keys }),
                &[],
            );
        }
    }

    let now = now_utc_iso();
    let tx = match conn.transaction() {
        Ok(t) => t,
        Err(e) => return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]),
    };
    let mut added = 0usize;
    let mut removed = 0usize;
    let mut affected_keys = BTreeSet::new();

    if !add_keys.is_empty() {
        let mut ins_stmt = match tx.prepare_cached(
            "INSERT OR IGNORE INTO org_memberships (folder_id, paper_key, added_at)
             VALUES (?1, ?2, ?3)",
        ) {
            Ok(s) => s,
            Err(e) => return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]),
        };
        for k in &add_keys {
            match ins_stmt.execute(params![folder_id, k, now]) {
                Ok(n) => {
                    added += n;
                    affected_keys.insert(k.clone());
                }
                Err(e) => return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]),
            }
        }
    }
    if !remove_keys.is_empty() {
        let mut del_stmt = match tx.prepare_cached(
            "DELETE FROM org_memberships WHERE folder_id = ?1 AND paper_key = ?2",
        ) {
            Ok(s) => s,
            Err(e) => return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]),
        };
        for k in &remove_keys {
            match del_stmt.execute(params![folder_id, k]) {
                Ok(n) => {
                    removed += n;
                    affected_keys.insert(k.clone());
                }
                Err(e) => return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]),
            }
        }
    }
    if let Err(e) = tx.commit() {
        return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]);
    }

    let snapshot_warning = write_org_snapshot(&conn, vault).err();
    let (updated_notes, projection_warnings) =
        project_frontmatter_for_keys(vault, &conn, &affected_keys);
    let key_refs: Vec<&str> = affected_keys.iter().map(String::as_str).collect();
    bump_vault_state_seq(vault, "org.assign", &key_refs);
    invalidate_org_cache(Some(vault));

    let mut warnings: Vec<String> = Vec::new();
    if let Some(ref sw) = snapshot_warning {
        warnings.push(format!("org-snapshot.json write failed: {sw}"));
    }
    warnings.extend(projection_warnings.iter().cloned());

    match build_tree_value(&conn, vault) {
        Ok(tree) => {
            let mut data = json!({
                "folder_id": folder_id,
                "added": added,
                "removed": removed,
                "updated_notes": updated_notes,
                "projection_warnings": projection_warnings,
                "tree": tree,
            });
            if let Some(obj) = data.as_object_mut() {
                if let Some(sw) = snapshot_warning {
                    obj.insert("snapshot_warning".to_string(), json!(sw));
                }
                if !warnings.is_empty() {
                    obj.insert("warnings".to_string(), json!(warnings));
                }
            }
            pf_ok("org.assign", data)
        }
        Err(e) => pf_err("org.assign", "DB_ERROR", &e, json!({}), &[]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index_ops::ensure_schema;

    fn make_test_vault(tag: &str) -> PathBuf {
        let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pf_org_ops_test_{tag}_{}_{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(dir.join("Literature").join("P1")).unwrap();
        fs::create_dir_all(dir.join("Literature").join("P2")).unwrap();

        let note1 = dir.join("Literature").join("P1").join("P1.md");
        let note2 = dir.join("Literature").join("P2").join("P2.md");
        fs::write(
            &note1,
            "---\ntitle: \"Cartilage ES Study\"\ncollection_tags:\n  - ZoteroCol\ncustom_user_key: keep_me\n---\n\n# User Body\nPreserved 100%.\n",
        )
        .unwrap();
        fs::write(
            &note2,
            "---\ntitle: \"Unassigned Study\"\nprojects: []\n---\n\n# Untouched\n",
        )
        .unwrap();

        let db_path = dir.join(".paperforge").join("indexes").join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        ensure_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, title, has_pdf, main_note_path) VALUES (?1, ?2, 1, ?3)",
            params!["P1", "Cartilage ES Study", "Literature/P1/P1.md"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, title, has_pdf, main_note_path) VALUES (?1, ?2, 0, ?3)",
            params!["P2", "Unassigned Study", "Literature/P2/P2.md"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO build_state (key, value) VALUES ('embed_sig', 'sig-v1')",
            [],
        )
        .unwrap();
        dir
    }

    #[test]
    fn org_rpc_lifecycle_snapshot_restore_frontmatter_and_zero_vector_impact() {
        let vault = make_test_vault("lifecycle");

        // 1. Create parent & child folder
        let c1 = handle_org_folder_create(&vault, &json!({ "name": "电刺激软骨修复综述", "color": "#0f6d66" }));
        assert_eq!(c1["ok"], true, "{c1}");
        let parent_id = c1["data"]["folder"]["id"].as_str().unwrap().to_string();
        assert_eq!(c1["data"]["folder"]["path"], "电刺激软骨修复综述");
        assert_eq!(c1["data"]["folder"]["count"], 0);

        let c2 = handle_org_folder_create(
            &vault,
            &json!({ "name": "已纳入", "parent_id": parent_id }),
        );
        assert_eq!(c2["ok"], true, "{c2}");
        let child_id = c2["data"]["folder"]["id"].as_str().unwrap().to_string();
        assert_eq!(c2["data"]["folder"]["path"], "电刺激软骨修复综述/已纳入");

        // 2. Assign P1 to child folder; P2 remains untouched!
        let note2_path = vault.join("Literature").join("P2").join("P2.md");
        let note2_mtime_before = fs::metadata(&note2_path).unwrap().modified().unwrap();

        let a1 = handle_org_assign(
            &vault,
            &json!({ "folder_id": child_id, "add_keys": ["P1"] }),
        );
        assert_eq!(a1["ok"], true, "{a1}");
        assert_eq!(a1["data"]["added"], 1);
        assert_eq!(a1["data"]["updated_notes"], 1);
        assert_eq!(a1["data"]["tree"]["counts"]["total"], 2);
        assert_eq!(a1["data"]["tree"]["counts"]["uncategorized"], 1);
        assert_eq!(a1["data"]["tree"]["counts"]["missing_pdf"], 1);

        // Frontmatter projection verified on P1; custom YAML + body 100% preserved; P2 untouched!
        let note1 = fs::read_to_string(vault.join("Literature").join("P1").join("P1.md")).unwrap();
        assert!(note1.contains("projects:\n  - \"电刺激软骨修复综述/已纳入\""));
        assert!(note1.contains("custom_user_key: keep_me"));
        assert!(note1.contains("# User Body\nPreserved 100%."));
        assert_eq!(
            fs::metadata(&note2_path).unwrap().modified().unwrap(),
            note2_mtime_before
        );

        // 3. Rename parent -> child path updates & P1 frontmatter updates!
        let r1 = handle_org_folder_rename(
            &vault,
            &json!({ "id": parent_id, "name": "软骨修复综述" }),
        );
        assert_eq!(r1["ok"], true, "{r1}");
        assert_eq!(r1["data"]["updated_notes"], 1);
        let note1_after_rename =
            fs::read_to_string(vault.join("Literature").join("P1").join("P1.md")).unwrap();
        assert!(note1_after_rename.contains("projects:\n  - \"软骨修复综述/已纳入\""));

        // 4. Disaster-recovery snapshot exists & auto-restores if org_folders wiped!
        let snap_file = snapshot_path(&vault);
        assert!(snap_file.is_file());
        {
            let db_path = vault.join(".paperforge").join("indexes").join("paperforge.db");
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("DELETE FROM org_folders", []).unwrap();
            // Verify build_state was NEVER touched by any org mutation!
            let sig: String = conn
                .query_row("SELECT value FROM build_state WHERE key = 'embed_sig'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(sig, "sig-v1");
        }
        let tree_restored = handle_org_tree(&vault);
        assert_eq!(tree_restored["ok"], true, "{tree_restored}");
        assert_eq!(
            tree_restored["data"]["folders"].as_array().unwrap().len(),
            2
        );
        assert_eq!(
            tree_restored["data"]["memberships"]["P1"][0],
            json!(child_id)
        );

        // 5. Delete parent folder -> cascades child & memberships, clears P1 projects, NEVER deletes paper/note!
        let d1 = handle_org_folder_delete(&vault, &json!({ "id": parent_id }));
        assert_eq!(d1["ok"], true, "{d1}");
        assert_eq!(d1["data"]["deleted_ids"].as_array().unwrap().len(), 2);
        assert_eq!(d1["data"]["updated_notes"], 1);
        assert!(vault.join("Literature").join("P1").join("P1.md").is_file());
        let note1_after_del =
            fs::read_to_string(vault.join("Literature").join("P1").join("P1.md")).unwrap();
        assert!(note1_after_del.contains("projects: []"));
        assert!(note1_after_del.contains("# User Body\nPreserved 100%."));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn org_folder_filter_works_in_search_base_snapshot_and_library_query() {
        let vault = make_test_vault("query_join");
        // Seed abstract & doi so search & base-snapshot assertions are rich
        {
            let db_path = vault.join(".paperforge").join("indexes").join("paperforge.db");
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "UPDATE papers SET abstract = 'Electrical stimulation heals cartilage defects.', doi = '10.1000/es1' WHERE zotero_key = 'P1'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE papers SET abstract = 'Electrical stimulation control study outside review.', doi = '10.1000/es2' WHERE zotero_key = 'P2'",
                [],
            )
            .unwrap();
            conn.execute("INSERT INTO paper_fts(paper_fts) VALUES('rebuild')", [])
                .unwrap();
        }

        let c_root = handle_org_folder_create(&vault, &json!({ "name": "电刺激综述" }));
        let root_id = c_root["data"]["folder"]["id"].as_str().unwrap().to_string();
        let c_sub = handle_org_folder_create(
            &vault,
            &json!({ "name": "已纳入", "parent_id": root_id }),
        );
        let sub_id = c_sub["data"]["folder"]["id"].as_str().unwrap().to_string();
        let a = handle_org_assign(&vault, &json!({ "folder_id": sub_id, "add_keys": ["P1"] }));
        assert_eq!(a["ok"], true);

        // 1. Native `search --org-folder` via SQL JOIN filters strictly to P1 (matches parent prefix too!)
        let argv = vec![
            "search".to_string(),
            "--json".to_string(),
            "--org-folder=电刺激综述".to_string(),
            "--".to_string(),
            "Electrical".to_string(),
        ];
        let (rc, out, _) =
            crate::query_ops::try_handle_search_cli(&vault, &argv, false).expect("search handled");
        assert_eq!(rc, 0);
        let res: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(res["data"]["count"], 1, "{res}");
        assert_eq!(res["data"]["matches"][0]["zotero_key"], "P1");

        // 2. Base snapshot carries `abstract`, `doi`, `projects`, and `org_folder_ids`
        let (brc, bout, _) = crate::query_ops::handle_base_snapshot(&vault);
        assert_eq!(brc, 0);
        let bres: Value = serde_json::from_str(&bout).unwrap();
        assert_eq!(
            bres["data"]["rows"]["P1"]["projects"],
            json!(["电刺激综述/已纳入"])
        );
        assert_eq!(bres["data"]["rows"]["P1"]["doi"], "10.1000/es1");
        assert!(bres["data"]["rows"]["P1"]["abstract"]
            .as_str()
            .unwrap()
            .contains("cartilage"));

        // 3. MCP `paperforge_library_query` filters by `org_folder`
        let lq = crate::brief::query_library_filtered(&vault, &json!({ "org_folder": "电刺激综述" }));
        assert_eq!(lq["ok"], true, "{lq}");
        assert_eq!(lq["data"]["total_matched"], 1, "{lq}");
        assert_eq!(lq["data"]["items"][0]["zotero_key"], "P1");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn org_folder_rename_and_delete_prefer_folder_id_over_numeric_rpc_id() {
        let vault = make_test_vault("rpc_id_collision");
        let created = handle_org_folder_create(&vault, &json!({ "name": "Alpha" }));
        assert_eq!(created["ok"], true, "{created}");
        let fid = created["data"]["folder"]["id"].as_str().unwrap().to_string();

        // Simulate JSON-RPC envelope where `"id": 42` is numeric and `"folder_id"` carries the folder ID.
        let renamed = handle_org_folder_rename(
            &vault,
            &json!({ "id": 42, "folder_id": fid, "name": "Beta" }),
        );
        assert_eq!(renamed["ok"], true, "{renamed}");
        assert_eq!(renamed["data"]["folder"]["name"], "Beta");

        let deleted = handle_org_folder_delete(
            &vault,
            &json!({ "id": 43, "folder_id": fid }),
        );
        assert_eq!(deleted["ok"], true, "{deleted}");
        assert_eq!(deleted["data"]["deleted_ids"], json!([fid]));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn org_validation_rejects_slash_duplicate_siblings_and_unknown_assign_keys() {
        let vault = make_test_vault("org_validation");

        // Slash in folder name rejected on create
        let bad_slash = handle_org_folder_create(&vault, &json!({ "name": "Parent/Child" }));
        assert_eq!(bad_slash["ok"], false);
        assert_eq!(bad_slash["error"]["code"], "VALIDATION_ERROR");

        // Create two sibling roots; case-insensitive duplicate rejected
        let c1 = handle_org_folder_create(&vault, &json!({ "name": "Review" }));
        assert_eq!(c1["ok"], true, "{c1}");
        let f1 = c1["data"]["folder"]["id"].as_str().unwrap().to_string();

        let dup = handle_org_folder_create(&vault, &json!({ "name": "review" }));
        assert_eq!(dup["ok"], false);
        assert_eq!(dup["error"]["code"], "VALIDATION_ERROR");

        // Same name allowed under a different parent
        let child_same_name = handle_org_folder_create(
            &vault,
            &json!({ "name": "Review", "parent_id": f1 }),
        );
        assert_eq!(child_same_name["ok"], true, "{child_same_name}");

        // Second root can't be renamed to conflict with first root or include '/'
        let c2 = handle_org_folder_create(&vault, &json!({ "name": "Other" }));
        assert_eq!(c2["ok"], true, "{c2}");
        let f2 = c2["data"]["folder"]["id"].as_str().unwrap().to_string();

        let bad_ren_slash = handle_org_folder_rename(&vault, &json!({ "folder_id": f2, "name": "A/B" }));
        assert_eq!(bad_ren_slash["ok"], false);
        assert_eq!(bad_ren_slash["error"]["code"], "VALIDATION_ERROR");

        let bad_ren_dup = handle_org_folder_rename(&vault, &json!({ "folder_id": f2, "name": "REVIEW" }));
        assert_eq!(bad_ren_dup["ok"], false);
        assert_eq!(bad_ren_dup["error"]["code"], "VALIDATION_ERROR");

        // Case-only self-rename is allowed
        let self_case_ren = handle_org_folder_rename(&vault, &json!({ "folder_id": f2, "name": "other" }));
        assert_eq!(self_case_ren["ok"], true, "{self_case_ren}");

        // Unknown paper key rejected in org.assign without persisting any dangling rows
        let bad_assign = handle_org_assign(
            &vault,
            &json!({ "folder_id": f1, "add_keys": ["P1", "NO_SUCH_KEY"] }),
        );
        assert_eq!(bad_assign["ok"], false);
        assert_eq!(bad_assign["error"]["code"], "VALIDATION_ERROR");
        assert_eq!(bad_assign["error"]["details"]["unknown_keys"], json!(["NO_SUCH_KEY"]));

        // Verify P1 was not partially inserted either
        let tree = handle_org_tree(&vault);
        assert_eq!(tree["data"]["memberships"], json!({}));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn pf_inbox_state_machine_collision_escalation_key_binding_and_recovery() {
        let vault = make_test_vault("pf-inbox-sm");
        let cfg = Map::new();

        // 1. Normal user who ALREADY has a Zotero `Inbox` collection -> no collision with `pf-inbox`!
        let cols_user_inbox = vec![
            LiveZoteroCol {
                key: "USRINBX1".into(),
                name: "Inbox".into(),
                path: "Inbox".into(),
                parent_key: None,
            },
            LiveZoteroCol {
                key: "RAD00001".into(),
                name: "Radiology".into(),
                path: "Radiology".into(),
                parent_key: None,
            },
        ];
        let st1 = reconcile_inbox_state(&vault, &cfg, Some(&cols_user_inbox));
        assert_eq!(st1.state, "bound_default");
        assert_eq!(st1.zotero_name, "pf-inbox");
        assert_eq!(st1.base_rel_path, "Bases/pf-inbox.base");
        assert_eq!(st1.managed_marker, PF_INBOX_MANAGED_MARKER);
        assert_eq!(st1.collision_from, "");
        assert!(!matches_managed_inbox("Inbox", Some("USRINBX1"), &st1));
        assert!(matches_managed_inbox("pf-inbox", None, &st1));

        // 2a. Collision case (Zotero only): user ALREADY has an unmanaged `pf-inbox` Zotero collection,
        // no unmanaged Bases/pf-inbox.base on disk -> escalates cleanly to `PF-INBOX` + `Bases/PF-INBOX.base`!
        let vault_col = make_test_vault("pf-inbox-collision");
        let cols_collision = vec![
            LiveZoteroCol {
                key: "USRPFINB".into(),
                name: "pf-inbox".into(),
                path: "pf-inbox".into(),
                parent_key: None,
            },
            LiveZoteroCol {
                key: "RAD00001".into(),
                name: "Radiology".into(),
                path: "Radiology".into(),
                parent_key: None,
            },
        ];
        let st_esc = reconcile_inbox_state(&vault_col, &cfg, Some(&cols_collision));
        assert_eq!(st_esc.state, "bound_escalated");
        assert_eq!(st_esc.zotero_name, "PF-INBOX");
        assert_eq!(st_esc.collision_from, "pf-inbox");
        assert_eq!(st_esc.base_rel_path, "Bases/PF-INBOX.base");
        assert_eq!(st_esc.managed_marker, PF_INBOX_MANAGED_MARKER);
        // Strictly case-sensitive: user's lowercase `pf-inbox` MUST NOT match escalated `PF-INBOX`!
        assert!(!matches_managed_inbox("pf-inbox", Some("USRPFINB"), &st_esc));
        assert!(matches_managed_inbox("PF-INBOX", None, &st_esc));

        // Managed Base creation writes Bases/PF-INBOX.base with marker!
        let created = ensure_managed_inbox_base(&vault_col, "Literature", &st_esc).unwrap();
        assert!(created);
        let esc_base = fs::read_to_string(vault_col.join("Bases/PF-INBOX.base")).unwrap();
        assert!(esc_base.contains(PF_INBOX_MANAGED_MARKER));
        assert!(esc_base.contains("name: \"PF-INBOX\""));

        // 2b. Cross-OS case-insensitive disk safety: if user ALREADY has an unmanaged `Bases/pf-inbox.base`,
        // we skip BOTH `pf-inbox.base` and `PF-INBOX.base` (which alias on Windows/macOS/iCloud) and pick `Bases/PF-INBOX-2.base`!
        let vault_disk_col = make_test_vault("pf-inbox-disk-collision");
        fs::create_dir_all(vault_disk_col.join("Bases")).unwrap();
        fs::write(vault_disk_col.join("Bases/pf-inbox.base"), "# user's own file\n").unwrap();
        let st_disk = reconcile_inbox_state(&vault_disk_col, &cfg, Some(&cols_collision));
        assert_eq!(st_disk.state, "bound_escalated");
        assert_eq!(st_disk.zotero_name, "PF-INBOX");
        assert_eq!(st_disk.base_rel_path, "Bases/PF-INBOX-2.base");
        let created_disk = ensure_managed_inbox_base(&vault_disk_col, "Literature", &st_disk).unwrap();
        assert!(created_disk);
        assert_eq!(
            fs::read_to_string(vault_disk_col.join("Bases/pf-inbox.base")).unwrap(),
            "# user's own file\n"
        );
        let esc_disk_base = fs::read_to_string(vault_disk_col.join("Bases/PF-INBOX-2.base")).unwrap();
        assert!(esc_disk_base.contains(PF_INBOX_MANAGED_MARKER));
        let _ = fs::remove_dir_all(&vault_disk_col);

        // 3. Once PaperForge creates `PF-INBOX` in Zotero -> key `MGDKEY01` is bound!
        let cols_after_create = vec![
            LiveZoteroCol {
                key: "USRPFINB".into(),
                name: "pf-inbox".into(),
                path: "pf-inbox".into(),
                parent_key: None,
            },
            LiveZoteroCol {
                key: "MGDKEY01".into(),
                name: "PF-INBOX".into(),
                path: "PF-INBOX".into(),
                parent_key: None,
            },
        ];
        let st_bound = reconcile_inbox_state(&vault_col, &cfg, Some(&cols_after_create));
        assert_eq!(st_bound.state, "bound_escalated");
        assert_eq!(st_bound.zotero_key, "MGDKEY01");
        assert_eq!(st_bound.zotero_name, "PF-INBOX");

        // 4. User renames managed collection in Zotero -> follows immutable key (`rebound_by_key`)!
        let cols_renamed = vec![
            LiveZoteroCol {
                key: "USRPFINB".into(),
                name: "pf-inbox".into(),
                path: "pf-inbox".into(),
                parent_key: None,
            },
            LiveZoteroCol {
                key: "MGDKEY01".into(),
                name: "My-PF-Drop".into(),
                path: "My-PF-Drop".into(),
                parent_key: None,
            },
        ];
        let st_renamed = reconcile_inbox_state(&vault_col, &cfg, Some(&cols_renamed));
        assert_eq!(st_renamed.state, "rebound_by_key");
        assert_eq!(st_renamed.zotero_key, "MGDKEY01");
        assert_eq!(st_renamed.zotero_name, "My-PF-Drop");

        // 5. Disaster recovery: wipe org_engine_state in paperforge.db -> auto-restored from org-snapshot.json!
        {
            let (conn, _lock) = open_org_rw_db(&vault_col).unwrap();
            conn.execute("DELETE FROM org_engine_state", []).unwrap();
        }
        let tree_restored = handle_org_tree(&vault_col);
        assert_eq!(tree_restored["ok"], true);
        assert_eq!(tree_restored["data"]["inbox_state"]["zotero_key"], "MGDKEY01");
        assert_eq!(tree_restored["data"]["inbox_state"]["zotero_name"], "My-PF-Drop");
        assert_eq!(tree_restored["data"]["inbox_state"]["state"], "rebound_by_key");

        // 6. Triple collision: user has BOTH `pf-inbox` AND `PF-INBOX` -> escalates to `PF-INBOX-2`!
        let vault_col2 = make_test_vault("pf-inbox-col2");
        let cols_both = vec![
            LiveZoteroCol { key: "K1".into(), name: "pf-inbox".into(), path: "pf-inbox".into(), parent_key: None },
            LiveZoteroCol { key: "K2".into(), name: "PF-INBOX".into(), path: "PF-INBOX".into(), parent_key: None },
        ];
        let st_esc2 = reconcile_inbox_state(&vault_col2, &cfg, Some(&cols_both));
        assert_eq!(st_esc2.state, "bound_escalated");
        assert_eq!(st_esc2.zotero_name, "PF-INBOX-2");
        assert_eq!(st_esc2.collision_from, "pf-inbox");

        let _ = fs::remove_dir_all(&vault);
        let _ = fs::remove_dir_all(&vault_col);
        let _ = fs::remove_dir_all(&vault_col2);
    }

    #[test]
    fn missing_in_zotero_preserves_custom_name_across_reconciles() {
        let vault = make_test_vault("pf-inbox-missing");
        let cfg = Map::new();

        // Bind to a managed collection with a user-renamed name.
        let cols_v1 = vec![LiveZoteroCol {
            key: "MGDKEY99".into(),
            name: "pf-inbox".into(),
            path: "pf-inbox".into(),
            parent_key: None,
        }];
        let st1 = reconcile_inbox_state(&vault, &cfg, Some(&[]));
        assert_eq!(st1.state, "bound_default");
        let st2 = reconcile_inbox_state(&vault, &cfg, Some(&cols_v1));
        assert_eq!(st2.zotero_key, "MGDKEY99");
        let cols_renamed = vec![LiveZoteroCol {
            key: "MGDKEY99".into(),
            name: "MyCustomDrop".into(),
            path: "MyCustomDrop".into(),
            parent_key: None,
        }];
        let st3 = reconcile_inbox_state(&vault, &cfg, Some(&cols_renamed));
        assert_eq!(st3.state, "rebound_by_key");
        assert_eq!(st3.zotero_name, "MyCustomDrop");

        // Collection deleted in Zotero -> missing_in_zotero with MyCustomDrop preserved.
        let st4 = reconcile_inbox_state(&vault, &cfg, Some(&[]));
        assert_eq!(st4.state, "missing_in_zotero");
        assert_eq!(st4.zotero_name, "MyCustomDrop");
        assert!(st4.zotero_key.is_empty());

        // Subsequent reconcile while still deleted -> MUST keep state="missing_in_zotero" and MyCustomDrop!
        let st5 = reconcile_inbox_state(&vault, &cfg, Some(&[]));
        assert_eq!(st5.state, "missing_in_zotero");
        assert_eq!(st5.zotero_name, "MyCustomDrop");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn resolve_base_dir_rel_supports_v2_vault_config_and_corrupt_snapshot_is_quarantined() {
        let v2_cfg: Map<String, Value> = serde_json::from_value(json!({
            "schema_version": 2,
            "vault_config": { "base_dir": "05_Bases/Custom" }
        }))
        .unwrap();
        assert_eq!(resolve_base_dir_rel(&v2_cfg), "05_Bases/Custom");

        let vault = make_test_vault("org-corrupt-snap");
        let snap = snapshot_path(&vault);
        fs::create_dir_all(snap.parent().unwrap()).unwrap();
        fs::write(&snap, b"{broken json!!!").unwrap();

        let (mut conn, _lock) = open_org_rw_db(&vault).unwrap();
        let restored = maybe_restore_org_snapshot(&mut conn, &vault).unwrap();
        assert!(!restored);
        assert!(!snap.exists(), "corrupt snapshot should have been quarantined");
        let quarantined_exists = fs::read_dir(snap.parent().unwrap())
            .unwrap()
            .flatten()
            .any(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                name.starts_with("org-snapshot.corrupt.") && name.ends_with(".json")
            });
        assert!(quarantined_exists, "expected org-snapshot.corrupt.<ts>.json");

        // Verify out-of-order child-before-parent snapshot restores cleanly with FK=ON and leaves FK=ON!
        let out_of_order = json!({
            "version": 1,
            "updated_at": "2026-01-01T00:00:00Z",
            "folders": [
                {
                    "id": "fld_child",
                    "parent_id": "fld_parent",
                    "name": "Child",
                    "color": "",
                    "sort_order": 0,
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:00:00Z"
                },
                {
                    "id": "fld_parent",
                    "parent_id": null,
                    "name": "Parent",
                    "color": "",
                    "sort_order": 0,
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:00:00Z"
                }
            ],
            "memberships": []
        });
        fs::write(&snap, serde_json::to_vec_pretty(&out_of_order).unwrap()).unwrap();
        let restored2 = maybe_restore_org_snapshot(&mut conn, &vault)
            .expect("child-before-parent restore must not fail FK check");
        assert!(restored2);
        let fk_after: i64 = conn
            .query_row("PRAGMA foreign_keys;", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fk_after, 1, "PRAGMA foreign_keys must be restored to ON");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn org_tree_excludes_orphan_memberships_from_counts() {
        let vault = make_test_vault("orphan-counts");
        let c = handle_org_folder_create(&vault, &json!({ "name": "Review" }));
        assert_eq!(c["ok"], true, "{c}");
        let fid = c["data"]["folder"]["id"].as_str().unwrap().to_string();
        let a = handle_org_assign(&vault, &json!({ "folder_id": fid, "add_keys": ["P1"] }));
        assert_eq!(a["ok"], true, "{a}");

        // Inject an orphan membership row whose paper_key does NOT exist in `papers`.
        {
            let db_path = vault.join(".paperforge").join("indexes").join("paperforge.db");
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO org_memberships (folder_id, paper_key, added_at) VALUES (?1, 'ORPHAN_DELETED_KEY', '2026-01-01T00:00:00Z')",
                [&fid],
            )
            .unwrap();
        }

        let tree = handle_org_tree(&vault);
        assert_eq!(tree["ok"], true, "{tree}");
        assert_eq!(
            tree["data"]["folders"][0]["count"], 1,
            "folder count must ignore orphan memberships not in papers"
        );
        assert!(
            tree["data"]["memberships"].get("ORPHAN_DELETED_KEY").is_none(),
            "memberships map must not expose orphan keys when papers table exists"
        );
        assert!(tree["data"]["memberships"].get("P1").is_some());

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn org_tree_and_reconcile_inbox_do_not_acquire_write_lock_on_readonly_path() {
        let vault = make_test_vault("readonly-no-write-lock");
        let cfg = Map::new();
        let cols = vec![LiveZoteroCol {
            key: "RAD00001".into(),
            name: "Radiology".into(),
            path: "Radiology".into(),
            parent_key: None,
        }];

        // Prime folder + inbox_state so subsequent reads are steady-state.
        let c = handle_org_folder_create(&vault, &json!({ "name": "Projects" }));
        assert_eq!(c["ok"], true, "{c}");
        let st_init = reconcile_inbox_state(&vault, &cfg, Some(&cols));
        assert_eq!(st_init.state, "bound_default");

        // Hold the exclusive paperforge.db.write.lock for the entire read test!
        let db_path = vault.join(".paperforge").join("indexes").join("paperforge.db");
        let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
        let _held_write_lock = acquire_advisory_lock(&lock_path, 500).expect("acquire test lock");

        let started = std::time::Instant::now();
        let tree = handle_org_tree(&vault);
        let st_ro = reconcile_inbox_state(&vault, &cfg, Some(&cols));
        let elapsed = started.elapsed();

        assert_eq!(tree["ok"], true, "read-only org.tree must succeed while write lock is held: {tree}");
        assert_eq!(tree["data"]["folders"].as_array().unwrap().len(), 1);
        assert_eq!(st_ro.state, "bound_default");
        assert!(
            elapsed < Duration::from_secs(2),
            "read-only org.tree + reconcile_inbox_state must not wait on write lock: elapsed={elapsed:?}"
        );

        drop(_held_write_lock);
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn org_frontmatter_projection_warnings_and_snapshot_failure_resilience() {
        let vault = make_test_vault("projection-warnings-and-snap-fail");
        let c = handle_org_folder_create(&vault, &json!({ "name": "Alpha" }));
        assert_eq!(c["ok"], true, "{c}");
        let fid = c["data"]["folder"]["id"].as_str().unwrap().to_string();

        // Remove P2.md on disk so projecting P2 surfaces a warning instead of failing silently.
        fs::remove_file(vault.join("Literature").join("P2").join("P2.md")).unwrap();

        let assign = handle_org_assign(
            &vault,
            &json!({ "folder_id": fid, "add_keys": ["P1", "P2"] }),
        );
        assert_eq!(assign["ok"], true, "{assign}");
        assert_eq!(assign["data"]["updated_notes"], 1);
        let pwarns = assign["data"]["projection_warnings"].as_array().unwrap();
        assert_eq!(pwarns.len(), 1, "expected 1 projection warning for missing P2.md: {assign}");
        assert!(pwarns[0].as_str().unwrap().contains("P2"));

        // Make org-snapshot.json unwriteable by replacing it with a non-empty directory.
        let snap_path = snapshot_path(&vault);
        let _ = fs::remove_file(&snap_path);
        fs::create_dir_all(snap_path.join("blocker")).unwrap();

        let (seq_before, _) = crate::query_ops::read_state_seq(&vault);
        let renamed = handle_org_folder_rename(
            &vault,
            &json!({ "folder_id": fid, "name": "Beta" }),
        );
        assert_eq!(
            renamed["ok"], true,
            "rename must still succeed with warning after tx.commit() even if snapshot fails: {renamed}"
        );
        assert_eq!(renamed["data"]["updated_notes"], 1);
        assert!(
            renamed["data"]["snapshot_warning"].is_string(),
            "snapshot failure must be surfaced as snapshot_warning: {renamed}"
        );
        let note1 = fs::read_to_string(vault.join("Literature").join("P1").join("P1.md")).unwrap();
        assert!(
            note1.contains("projects:\n  - \"Beta\""),
            "frontmatter projection MUST still run when snapshot write fails"
        );
        let (seq_after, _) = crate::query_ops::read_state_seq(&vault);
        assert!(
            seq_after > seq_before,
            "state_seq MUST still bump when snapshot write fails"
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn pf_inbox_nested_subcollection_escalated_override_and_strict_key_matching() {
        let cfg = Map::new();

        // 1. Nested `Work/pf-inbox` MUST NOT falsely collide with top-level `pf-inbox`!
        let vault_nested = make_test_vault("pf-inbox-nested");
        let cols_nested = vec![
            LiveZoteroCol {
                key: "WORK0001".into(),
                name: "Work".into(),
                path: "Work".into(),
                parent_key: None,
            },
            LiveZoteroCol {
                key: "SUBPFINB".into(),
                name: "pf-inbox".into(),
                path: "Work/pf-inbox".into(),
                parent_key: Some("WORK0001".into()),
            },
        ];
        let st_nested = reconcile_inbox_state(&vault_nested, &cfg, Some(&cols_nested));
        assert_eq!(st_nested.state, "bound_default", "nested Work/pf-inbox must not trigger top-level escalation");
        assert_eq!(st_nested.zotero_name, "pf-inbox");
        assert_eq!(st_nested.collision_from, "");
        assert!(!st_nested.user_override);

        // 2. Escalated `PF-INBOX-2` / `PF-INBOX-managed` in config must NOT be misclassified as `user_override`!
        let vault_esc = make_test_vault("pf-inbox-esc-not-override");
        let cols_both = vec![
            LiveZoteroCol { key: "K1".into(), name: "pf-inbox".into(), path: "pf-inbox".into(), parent_key: None },
            LiveZoteroCol { key: "K2".into(), name: "PF-INBOX".into(), path: "PF-INBOX".into(), parent_key: None },
        ];
        let mut cfg_esc2 = Map::new();
        cfg_esc2.insert("fetch_default_collection".into(), json!("PF-INBOX-2"));
        let st_esc2 = reconcile_inbox_state(&vault_esc, &cfg_esc2, Some(&cols_both));
        assert_eq!(st_esc2.state, "bound_escalated");
        assert_eq!(st_esc2.zotero_name, "PF-INBOX-2");
        assert!(!st_esc2.user_override, "PF-INBOX-2 must not be misclassified as user_override");

        let mut cfg_esc_mgd = Map::new();
        cfg_esc_mgd.insert("fetch_default_collection".into(), json!("PF-INBOX-managed"));
        let st_esc_mgd = reconcile_inbox_state(&vault_esc, &cfg_esc_mgd, Some(&cols_both));
        assert!(!st_esc_mgd.user_override, "PF-INBOX-managed must not be misclassified as user_override");

        // 3. Explicit user selection of `"pf-inbox"` or `"PF-INBOX"` in settings sets `user_override = true`!
        let vault_explicit = make_test_vault("pf-inbox-explicit-override");
        let mut cfg_explicit = Map::new();
        cfg_explicit.insert("fetch_default_collection".into(), json!("pf-inbox"));
        let st_explicit = reconcile_inbox_state(&vault_explicit, &cfg_explicit, Some(&cols_both));
        assert_eq!(st_explicit.state, "bound_custom");
        assert!(st_explicit.user_override, "explicit pf-inbox selection must set user_override=true");
        assert_eq!(st_explicit.zotero_key, "K1");
        assert_eq!(st_explicit.zotero_name, "pf-inbox");

        // 4. Strict key matching in `matches_managed_inbox`: mismatched collection_key returns false immediately!
        let bound_state = InboxEngineState {
            slot: PF_INBOX_SLOT_KEY.into(),
            state: "bound_default".into(),
            managed_marker: PF_INBOX_MANAGED_MARKER.into(),
            zotero_key: "MGDKEY01".into(),
            zotero_name: "pf-inbox".into(),
            base_rel_path: "Bases/pf-inbox.base".into(),
            collision_from: String::new(),
            user_override: false,
            updated_at: String::new(),
        };
        assert!(
            !matches_managed_inbox("pf-inbox", Some("SIBLING9"), &bound_state),
            "different collection_key with same name MUST return false immediately"
        );
        assert!(matches_managed_inbox("AnythingRenamed", Some("MGDKEY01"), &bound_state));
        assert!(matches_managed_inbox("pf-inbox/2026", None, &bound_state));

        let _ = fs::remove_dir_all(&vault_nested);
        let _ = fs::remove_dir_all(&vault_esc);
        let _ = fs::remove_dir_all(&vault_explicit);
    }

    #[test]
    fn fault_injection_invalid_utf8_snapshot_and_note_fail_closed() {
        let vault = make_test_vault("org-fault-inject");
        let snap = snapshot_path(&vault);
        fs::create_dir_all(snap.parent().unwrap()).unwrap();

        // 1. Invalid UTF-8 bytes in org-snapshot.json fail closed without crashing or wiping DB.
        fs::write(&snap, [0xff, 0xfe, b'{', 0x80, 0x81]).unwrap();
        {
            let (mut conn, _lock) = open_org_rw_db(&vault).unwrap();
            let restored = maybe_restore_org_snapshot(&mut conn, &vault)
                .expect("invalid UTF-8 snapshot must not crash restore");
            assert!(!restored);
        }

        // 2. Live folder create + assign against an invalid UTF-8 user note:
        //    note bytes MUST remain untouched and projection_warnings must report the failure.
        let p2_note = vault.join("Literature").join("P2").join("P2.md");
        let invalid_note_bytes = b"---\ntitle: Bad\n---\n\n\xff\xfeUser prose bytes";
        fs::write(&p2_note, invalid_note_bytes).unwrap();

        let created = handle_org_folder_create(&vault, &json!({ "name": "FaultTest" }));
        assert_eq!(created["ok"], true, "{created}");
        let fid = created["data"]["folder"]["id"].as_str().unwrap().to_string();

        let assigned = handle_org_assign(
            &vault,
            &json!({ "folder_id": fid, "add_keys": ["P1", "P2"] }),
        );
        assert_eq!(assigned["ok"], true, "{assigned}");
        assert_eq!(
            fs::read(&p2_note).unwrap().as_slice(),
            invalid_note_bytes.as_slice(),
            "invalid UTF-8 user note must never be corrupted or wiped"
        );
        let warns = assigned["data"]["projection_warnings"]
            .as_array()
            .expect("projection_warnings array");
        assert!(
            warns.iter().any(|w| w.as_str().unwrap_or("").contains("P2")),
            "expected projection warning for unreadable invalid UTF-8 P2.md: {assigned}"
        );

        // 3. Traversal/slash/control-char folder names fail closed with VALIDATION_ERROR without mutating existing folders.
        for bad_name in ["../escape", "foo/bar", "bad\0name"] {
            let r = handle_org_folder_create(&vault, &json!({ "name": bad_name }));
            assert_eq!(r["ok"], false, "bad_name={bad_name:?} should fail: {r}");
            assert_eq!(r["error"]["code"], "VALIDATION_ERROR", "{r}");
        }

        // Existing folder and membership remain intact after corrupt snapshot + failed projections.
        let tree = handle_org_tree(&vault);
        assert_eq!(tree["ok"], true, "{tree}");
        assert_eq!(tree["data"]["folders"].as_array().unwrap().len(), 1);
        assert_eq!(tree["data"]["folders"][0]["name"], "FaultTest");
        assert!(tree["data"]["memberships"].get("P1").is_some());
        assert!(tree["data"]["memberships"].get("P2").is_some());

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn org_tree_cache_warm_hit_and_mutation_invalidation() {
        let vault = make_test_vault("org-tree-cache");
        let vkey = canonical_vault_key(&vault);

        // Cold call populates cache.
        let t0 = handle_org_tree(&vault);
        assert_eq!(t0["ok"], true, "{t0}");
        assert_eq!(t0["data"]["folders"].as_array().unwrap().len(), 0);
        {
            let cache = org_tree_cache().lock().unwrap_or_else(|e| e.into_inner());
            assert!(cache.contains_key(&vkey), "cold org.tree must populate cache");
        }

        // Warm call hits cache and returns identical tree.
        let t1 = handle_org_tree(&vault);
        assert_eq!(t1["data"], t0["data"]);

        // Create invalidates cache immediately; next org.tree sees the new folder.
        let c = handle_org_folder_create(&vault, &json!({ "name": "CacheFolder" }));
        assert_eq!(c["ok"], true, "{c}");
        let fid = c["data"]["folder"]["id"].as_str().unwrap().to_string();
        {
            let cache = org_tree_cache().lock().unwrap_or_else(|e| e.into_inner());
            assert!(!cache.contains_key(&vkey), "create must invalidate cache");
        }
        let t2 = handle_org_tree(&vault);
        assert_eq!(t2["data"]["folders"].as_array().unwrap().len(), 1);
        assert_eq!(t2["data"]["folders"][0]["name"], "CacheFolder");

        // Assign invalidates cache immediately.
        let a = handle_org_assign(&vault, &json!({ "folder_id": fid, "add_keys": ["P1"] }));
        assert_eq!(a["ok"], true, "{a}");
        let t3 = handle_org_tree(&vault);
        assert_eq!(t3["data"]["memberships"]["P1"], json!([fid]));
        assert_eq!(t3["data"]["counts"]["uncategorized"], 1);

        // Rename invalidates cache immediately.
        let r = handle_org_folder_rename(&vault, &json!({ "id": fid, "name": "CacheRenamed" }));
        assert_eq!(r["ok"], true, "{r}");
        let t4 = handle_org_tree(&vault);
        assert_eq!(t4["data"]["folders"][0]["name"], "CacheRenamed");

        // Delete invalidates cache immediately.
        let d = handle_org_folder_delete(&vault, &json!({ "id": fid }));
        assert_eq!(d["ok"], true, "{d}");
        let t5 = handle_org_tree(&vault);
        assert_eq!(t5["data"]["folders"].as_array().unwrap().len(), 0);
        assert_eq!(t5["data"]["counts"]["uncategorized"], 2);

        let _ = fs::remove_dir_all(&vault);
    }
}
