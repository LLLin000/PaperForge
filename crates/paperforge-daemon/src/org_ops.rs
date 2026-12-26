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
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DB_WRITE_LOCK_TIMEOUT_MS: u64 = 10_000;
static ID_SEQ: AtomicU64 = AtomicU64::new(1);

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

CREATE INDEX IF NOT EXISTS idx_org_folders_parent ON org_folders(parent_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_org_memberships_paper ON org_memberships(paper_key);
"#;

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

fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create parent dir {}: {e}", parent.display()))?;
    }
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{}.{seq}", std::process::id()));
    fs::write(&tmp, bytes).map_err(|e| format!("Failed to write temp file: {e}"))?;
    if let Err(e) = fs::rename(&tmp, path) {
        // Windows rename onto existing file fallback
        if path.exists() {
            let _ = fs::remove_file(path);
            if let Err(e2) = fs::rename(&tmp, path) {
                let _ = fs::remove_file(&tmp);
                return Err(format!("Failed to rename {} -> {}: {e2}", tmp.display(), path.display()));
            }
        } else {
            let _ = fs::remove_file(&tmp);
            return Err(format!("Failed to rename {} -> {}: {e}", tmp.display(), path.display()));
        }
    }
    Ok(())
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

/// Auto-restore `org_folders` and `org_memberships` from `.paperforge/config/org-snapshot.json`
/// if `org_folders` is currently empty while a non-empty snapshot exists on disk.
pub fn maybe_restore_org_snapshot(conn: &mut Connection, vault: &Path) -> Result<bool, String> {
    ensure_org_tables(conn).map_err(|e| format!("Failed to ensure org tables: {e}"))?;
    let existing: i64 = conn
        .query_row("SELECT COUNT(*) FROM org_folders", [], |r| r.get(0))
        .unwrap_or(0);
    if existing > 0 {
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
        Err(_) => return Ok(false),
    };
    if snap.folders.is_empty() {
        return Ok(false);
    }

    let tx = conn
        .transaction()
        .map_err(|e| format!("Failed to begin org snapshot restore tx: {e}"))?;
    tx.execute_batch("PRAGMA foreign_keys=OFF;")
        .map_err(|e| format!("Failed to pause FK during snapshot restore: {e}"))?;
    let mut valid_folder_ids = HashSet::with_capacity(snap.folders.len());
    for f in &snap.folders {
        if f.id.trim().is_empty() || f.name.trim().is_empty() {
            continue;
        }
        tx.execute(
            "INSERT OR IGNORE INTO org_folders (id, parent_id, name, color, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                f.id,
                f.parent_id,
                f.name,
                f.color,
                f.sort_order,
                f.created_at,
                f.updated_at,
            ],
        )
        .map_err(|e| format!("Failed to restore org_folder {}: {e}", f.id))?;
        valid_folder_ids.insert(f.id.as_str());
    }
    for m in &snap.memberships {
        if m.folder_id.trim().is_empty()
            || m.paper_key.trim().is_empty()
            || !valid_folder_ids.contains(m.folder_id.as_str())
        {
            continue;
        }
        tx.execute(
            "INSERT OR IGNORE INTO org_memberships (folder_id, paper_key, added_at)
             VALUES (?1, ?2, ?3)",
            params![m.folder_id, m.paper_key, m.added_at],
        )
        .map_err(|e| format!("Failed to restore org_membership: {e}"))?;
    }
    tx.execute_batch("PRAGMA foreign_keys=ON;")
        .map_err(|e| format!("Failed to re-enable FK after snapshot restore: {e}"))?;
    tx.commit()
        .map_err(|e| format!("Failed to commit org snapshot restore: {e}"))?;
    Ok(true)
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

/// Persist disaster-recovery snapshot `.paperforge/config/org-snapshot.json` atomically.
pub fn write_org_snapshot(conn: &Connection, vault: &Path) -> Result<(), String> {
    let folders = load_all_folders(conn)?;
    let memberships = load_all_memberships(conn)?;
    let snap = OrgSnapshotFile {
        version: 1,
        updated_at: now_utc_iso(),
        folders,
        memberships,
    };
    let bytes = serde_json::to_vec_pretty(&snap)
        .map_err(|e| format!("Failed to serialize org-snapshot.json: {e}"))?;
    atomic_write_bytes(&snapshot_path(vault), &bytes)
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

fn resolve_note_path_for_paper(vault: &Path, conn: &Connection, paper_key: &str) -> Option<PathBuf> {
    let mut raw_rel = String::new();
    if table_exists(conn, "papers") {
        if let Ok((mp, np)) = conn.query_row(
            "SELECT COALESCE(main_note_path, ''), COALESCE(note_path, '') FROM papers WHERE zotero_key = ?1",
            [paper_key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        ) {
            if !mp.trim().is_empty() {
                raw_rel = mp.trim().to_string();
            } else if !np.trim().is_empty() {
                raw_rel = np.trim().to_string();
            }
        }
    }
    if raw_rel.is_empty() && table_exists(conn, "workspace_registry") {
        if let Ok(mp) = conn.query_row(
            "SELECT COALESCE(main_note_relpath, '') FROM workspace_registry WHERE zotero_key = ?1",
            [paper_key],
            |r| r.get::<_, String>(0),
        ) {
            if !mp.trim().is_empty() {
                raw_rel = mp.trim().to_string();
            }
        }
    }
    if raw_rel.is_empty() {
        return None;
    }
    let p = PathBuf::from(&raw_rel);
    if p.is_absolute() {
        p.is_file().then_some(p)
    } else {
        let joined = vault.join(&p);
        joined.is_file().then_some(joined)
    }
}

/// Atomically project `projects: [...]` into YAML frontmatter of ONLY `affected_keys`.
fn project_frontmatter_for_keys(
    vault: &Path,
    conn: &Connection,
    affected_keys: &BTreeSet<String>,
) -> usize {
    if affected_keys.is_empty() {
        return 0;
    }
    let mut updated = 0usize;
    for key in affected_keys {
        let Some(note_path) = resolve_note_path_for_paper(vault, conn, key) else {
            continue;
        };
        let Ok(raw) = fs::read_to_string(&note_path) else {
            continue;
        };
        let proj_paths = read_paper_org_project_paths(conn, key);
        let Some(next_content) = update_frontmatter_projects(&raw, &proj_paths) else {
            continue;
        };
        if atomic_write_bytes(&note_path, next_content.as_bytes()).is_ok() {
            updated += 1;
        }
    }
    updated
}

fn build_tree_value(conn: &Connection, vault: &Path) -> Result<Value, String> {
    let folders = load_all_folders(conn)?;
    let memberships = load_all_memberships(conn)?;
    let paths = compute_folder_paths(&folders);

    let mut count_by_folder: HashMap<&str, usize> = HashMap::new();
    let mut memberships_by_paper: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut categorized_papers: HashSet<String> = HashSet::new();

    for m in &memberships {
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
    let (total, uncategorized, missing_pdf) = if table_exists(conn, "papers") {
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

    Ok(json!({
        "folders": folder_json,
        "memberships": Value::Object(mem_map),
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
/// Auto-restores from `.paperforge/config/org-snapshot.json` if `org_folders` is empty.
pub fn handle_org_tree(vault: &Path) -> Value {
    let (mut conn, _lock) = match open_org_rw_db(vault) {
        Ok(x) => x,
        Err(e) => return pf_err("org.tree", "DB_ERROR", &e, json!({}), &[]),
    };
    if let Err(e) = maybe_restore_org_snapshot(&mut conn, vault) {
        return pf_err("org.tree", "SNAPSHOT_RESTORE_ERROR", &e, json!({}), &[]);
    }
    match build_tree_value(&conn, vault) {
        Ok(tree) => pf_ok("org.tree", tree),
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

    if let Err(e) = write_org_snapshot(&conn, vault) {
        return pf_err("org.folder.create", "SNAPSHOT_ERROR", &e, json!({}), &[]);
    }
    bump_vault_state_seq(vault, "org.folder.create", &[]);

    match build_tree_value(&conn, vault) {
        Ok(tree) => {
            let folder = find_folder_json_in_tree(&tree, &id);
            pf_ok(
                "org.folder.create",
                json!({
                    "folder": folder,
                    "tree": tree,
                }),
            )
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
    for fid in &subtree_ids {
        if let Ok(mut st) =
            conn.prepare("SELECT paper_key FROM org_memberships WHERE folder_id = ?1")
        {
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

    if let Err(e) = write_org_snapshot(&conn, vault) {
        return pf_err("org.folder.rename", "SNAPSHOT_ERROR", &e, json!({}), &[]);
    }
    let updated_notes = project_frontmatter_for_keys(vault, &conn, &affected_keys);
    let key_refs: Vec<&str> = affected_keys.iter().map(String::as_str).collect();
    bump_vault_state_seq(vault, "org.folder.rename", &key_refs);

    match build_tree_value(&conn, vault) {
        Ok(tree) => {
            let folder = find_folder_json_in_tree(&tree, id);
            pf_ok(
                "org.folder.rename",
                json!({
                    "folder": folder,
                    "updated_notes": updated_notes,
                    "tree": tree,
                }),
            )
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
    for fid in &deleted_ids {
        if let Ok(mut st) =
            conn.prepare("SELECT paper_key FROM org_memberships WHERE folder_id = ?1")
        {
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
    for fid in &deleted_ids {
        // Explicit delete cascades `org_memberships` via ON DELETE CASCADE.
        if let Err(e) = tx.execute("DELETE FROM org_folders WHERE id = ?1", [fid]) {
            return pf_err("org.folder.delete", "DB_ERROR", &e.to_string(), json!({}), &[]);
        }
    }
    if let Err(e) = tx.commit() {
        return pf_err("org.folder.delete", "DB_ERROR", &e.to_string(), json!({}), &[]);
    }

    if let Err(e) = write_org_snapshot(&conn, vault) {
        return pf_err("org.folder.delete", "SNAPSHOT_ERROR", &e, json!({}), &[]);
    }
    let updated_notes = project_frontmatter_for_keys(vault, &conn, &affected_keys);
    let key_refs: Vec<&str> = affected_keys.iter().map(String::as_str).collect();
    bump_vault_state_seq(vault, "org.folder.delete", &key_refs);

    match build_tree_value(&conn, vault) {
        Ok(tree) => pf_ok(
            "org.folder.delete",
            json!({
                "deleted_ids": deleted_ids,
                "updated_notes": updated_notes,
                "tree": tree,
            }),
        ),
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
        for k in &add_keys {
            let known: bool = conn
                .query_row(
                    "SELECT 1 FROM papers WHERE zotero_key = ?1",
                    [k.as_str()],
                    |_| Ok(true),
                )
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

    for k in &add_keys {
        match tx.execute(
            "INSERT OR IGNORE INTO org_memberships (folder_id, paper_key, added_at)
             VALUES (?1, ?2, ?3)",
            params![folder_id, k, now],
        ) {
            Ok(n) => {
                added += n;
                affected_keys.insert(k.clone());
            }
            Err(e) => return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]),
        }
    }
    for k in &remove_keys {
        match tx.execute(
            "DELETE FROM org_memberships WHERE folder_id = ?1 AND paper_key = ?2",
            params![folder_id, k],
        ) {
            Ok(n) => {
                removed += n;
                affected_keys.insert(k.clone());
            }
            Err(e) => return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]),
        }
    }
    if let Err(e) = tx.commit() {
        return pf_err("org.assign", "DB_ERROR", &e.to_string(), json!({}), &[]);
    }

    if let Err(e) = write_org_snapshot(&conn, vault) {
        return pf_err("org.assign", "SNAPSHOT_ERROR", &e, json!({}), &[]);
    }
    let updated_notes = project_frontmatter_for_keys(vault, &conn, &affected_keys);
    let key_refs: Vec<&str> = affected_keys.iter().map(String::as_str).collect();
    bump_vault_state_seq(vault, "org.assign", &key_refs);

    match build_tree_value(&conn, vault) {
        Ok(tree) => pf_ok(
            "org.assign",
            json!({
                "folder_id": folder_id,
                "added": added,
                "removed": removed,
                "updated_notes": updated_notes,
                "tree": tree,
            }),
        ),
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
}
