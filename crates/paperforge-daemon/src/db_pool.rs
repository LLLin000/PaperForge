//! Bounded, thread-safe per-path read-only SQLite connection pool and schema cache.
//!
//! Designed for zero stale data and Windows handle-safety:
//! - Max 6 idle connections per DB path, max 8 DB paths (LRU eviction).
//! - Validates `(exists, size, mtime_ns, ctime_ns, file_id)` on every checkout.
//! - Configures read-only pragmas ONCE on open (`busy_timeout(1500ms)`,
//!   `temp_store=MEMORY`, `cache_size=-64000`, `mmap_size=268435456`).
//! - Caches `table_exists` and `table_columns` keyed by `(db_sig, PRAGMA schema_version)`.
//! - `invalidate_db_path(path)` / `invalidate_all()` immediately drop all pooled handles
//!   and bump `CACHE_EPOCH` so Windows unlink/rename/vacuum/trash_restore never hit
//!   sharing violations (`os error 32`) and higher-level caches never serve stale data.

use crate::config_ops::strip_verbatim_prefix;
use rusqlite::{Connection, OpenFlags};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::hash::Hash;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

const MAX_IDLE_PER_PATH: usize = 6;
const MAX_DB_PATHS: usize = 8;
const MAX_CANON_PATH_ENTRIES: usize = 256;
const CANON_PATH_TTL: Duration = Duration::from_secs(30);

static CACHE_EPOCH: AtomicU64 = AtomicU64::new(1);

fn canon_path_cache() -> &'static RwLock<HashMap<PathBuf, (PathBuf, Instant)>> {
    static CACHE: OnceLock<RwLock<HashMap<PathBuf, (PathBuf, Instant)>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

/// Short-TTL cached `fs::canonicalize` avoiding repeated Windows `GetFinalPathNameByHandleW`
/// syscalls (~0.15-0.30 ms each) on every RPC.
pub fn canonical_path_cached(p: &Path) -> PathBuf {
    let now = Instant::now();
    if let Ok(guard) = canon_path_cache().read() {
        if let Some((canon, inserted)) = guard.get(p) {
            if now.duration_since(*inserted) < CANON_PATH_TTL {
                return canon.clone();
            }
        }
    }
    let canon = strip_verbatim_prefix(&fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));
    if let Ok(mut guard) = canon_path_cache().write() {
        if guard.len() >= MAX_CANON_PATH_ENTRIES && !guard.contains_key(p) {
            guard.clear();
        }
        guard.insert(p.to_path_buf(), (canon.clone(), now));
    }
    canon
}

/// Monotonic invalidation epoch bumped on every `invalidate_db_path` / `invalidate_all`.
/// Higher-level query/board/retrieval caches include this value in their keys so
/// explicit invalidations take effect immediately with zero coupling.
pub fn cache_epoch() -> u64 {
    CACHE_EPOCH.load(Ordering::Acquire)
}

#[inline]
pub fn bump_cache_epoch() -> u64 {
    CACHE_EPOCH.fetch_add(1, Ordering::AcqRel).wrapping_add(1)
}

/// Fast metadata signature detecting file replacement, truncation, or modification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DbFileSig {
    pub len: u64,
    pub mtime_ns: u64,
    pub ctime_ns: u64,
    pub file_id: u64,
}

pub fn db_file_sig(path: &Path) -> Option<DbFileSig> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    #[cfg(unix)]
    let (ctime_ns, file_id) = {
        use std::os::unix::fs::MetadataExt;
        let ct = meta
            .ctime()
            .saturating_mul(1_000_000_000)
            .saturating_add(meta.ctime_nsec()) as u64;
        let id = meta.dev().rotate_left(32) ^ meta.ino();
        (ct, id)
    };
    #[cfg(not(unix))]
    let (ctime_ns, file_id) = {
        let ct = meta
            .created()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        (ct, 0u64)
    };
    Some(DbFileSig {
        len: meta.len(),
        mtime_ns,
        ctime_ns,
        file_id,
    })
}

/// Returns `(mtime_ns, len)` for a file, or `(0, 0)` if missing/unreadable.
pub fn file_mtime_len_fast(path: &Path) -> (u64, u64) {
    let Ok(meta) = fs::metadata(path) else {
        return (0, 0);
    };
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    (mtime_ns, meta.len())
}

/// Returns `(db_mtime_ns, db_len, wal_mtime_ns, wal_len)` for cache key validation.
pub fn db_and_wal_fingerprint(db_path: &Path) -> (u64, u64, u64, u64) {
    let (db_m, db_l) = file_mtime_len_fast(db_path);
    let mut wal_os = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let (wal_m, wal_l) = file_mtime_len_fast(Path::new(&wal_os));
    (db_m, db_l, wal_m, wal_l)
}

fn normalize_pool_key(db_path: &Path) -> PathBuf {
    let abs = fs::canonicalize(db_path).unwrap_or_else(|_| db_path.to_path_buf());
    strip_verbatim_prefix(&abs)
}

#[derive(Default)]
struct SchemaCache {
    sig: Option<DbFileSig>,
    schema_version: i64,
    tables: Option<HashSet<String>>,
    columns: HashMap<String, Vec<String>>,
}

struct PoolBucket {
    sig: DbFileSig,
    generation: u64,
    last_used: u64,
    idle: Vec<Connection>,
    schema: SchemaCache,
}

struct PoolState {
    clock: u64,
    next_gen: u64,
    buckets: HashMap<PathBuf, PoolBucket>,
}

impl PoolState {
    fn new() -> Self {
        Self {
            clock: 0,
            next_gen: 1,
            buckets: HashMap::new(),
        }
    }

    fn tick(&mut self) -> u64 {
        self.clock = self.clock.wrapping_add(1);
        self.clock
    }

    fn evict_lru_if_full(&mut self, keep_key: &Path) {
        while self.buckets.len() >= MAX_DB_PATHS {
            let victim = self
                .buckets
                .iter()
                .filter(|(k, _)| k.as_path() != keep_key)
                .min_by_key(|(_, b)| b.last_used)
                .map(|(k, _)| k.clone());
            let Some(v) = victim else {
                break;
            };
            self.buckets.remove(&v);
        }
    }
}

fn pool() -> &'static Mutex<PoolState> {
    static POOL: OnceLock<Mutex<PoolState>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(PoolState::new()))
}

fn lock_pool() -> std::sync::MutexGuard<'static, PoolState> {
    match pool().lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn open_configured_readonly(db_path: &Path) -> Option<Connection> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(1500));
    let _ = conn.execute_batch(
        "PRAGMA temp_store=MEMORY; PRAGMA cache_size=-64000; PRAGMA mmap_size=268435456;",
    );
    Some(conn)
}

/// Borrow a pooled read-only SQLite connection for `db_path`, validate its file
/// signature before reuse, and return it to the pool when `f` completes unless
/// invalidated concurrently.
pub fn with_readonly_db<T>(db_path: &Path, f: impl FnOnce(&Connection) -> T) -> Option<T> {
    let sig = db_file_sig(db_path)?;
    let key = normalize_pool_key(db_path);

    let (conn_opt, checkout_gen) = {
        let mut st = lock_pool();
        let now = st.tick();
        let candidate_gen = st.next_gen;
        let hit = if let Some(bucket) = st.buckets.get_mut(&key) {
            if bucket.sig == sig {
                bucket.last_used = now;
                Some((bucket.idle.pop(), bucket.generation, false))
            } else {
                // File replaced/modified: drop all stale handles and schema cache.
                bucket.sig = sig;
                bucket.generation = candidate_gen;
                bucket.last_used = now;
                bucket.idle.clear();
                bucket.schema = SchemaCache::default();
                Some((None, candidate_gen, true))
            }
        } else {
            None
        };
        if let Some((popped, g, bumped)) = hit {
            if bumped {
                st.next_gen = st.next_gen.wrapping_add(1);
            }
            (popped, g)
        } else {
            st.evict_lru_if_full(&key);
            st.next_gen = st.next_gen.wrapping_add(1);
            st.buckets.insert(
                key.clone(),
                PoolBucket {
                    sig,
                    generation: candidate_gen,
                    last_used: now,
                    idle: Vec::new(),
                    schema: SchemaCache::default(),
                },
            );
            (None, candidate_gen)
        }
    };

    let conn = match conn_opt {
        Some(c) => c,
        None => open_configured_readonly(&key)?,
    };

    let result = f(&conn);

    // Return connection only if bucket still exists, generation matches, and file sig matches.
    let post_sig = db_file_sig(&key);
    {
        let mut st = lock_pool();
        let now = st.tick();
        let keep = post_sig == Some(sig)
            && st.buckets.get(&key).is_some_and(|b| {
                b.generation == checkout_gen
                    && b.sig == sig
                    && b.idle.len() < MAX_IDLE_PER_PATH
            });
        if keep {
            if let Some(bucket) = st.buckets.get_mut(&key) {
                bucket.last_used = now;
                bucket.idle.push(conn);
            }
        } else {
            drop(conn);
        }
    }

    Some(result)
}

fn read_schema_version(conn: &Connection) -> Option<i64> {
    conn.query_row("PRAGMA schema_version", [], |r| r.get::<_, i64>(0))
        .ok()
}

fn is_safe_sql_ident(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Cached `table_exists` keyed by `(db_path, DbFileSig, PRAGMA schema_version)`.
pub fn table_exists(db_path: &Path, conn: &Connection, name: &str) -> bool {
    let Some(schema_ver) = read_schema_version(conn) else {
        return conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
                [name],
                |_| Ok(()),
            )
            .is_ok();
    };
    let Some(sig) = db_file_sig(db_path) else {
        return false;
    };
    let key = normalize_pool_key(db_path);

    {
        let mut st = lock_pool();
        let now = st.tick();
        if let Some(bucket) = st.buckets.get_mut(&key) {
            bucket.last_used = now;
            if bucket.schema.sig == Some(sig) && bucket.schema.schema_version == schema_ver {
                if let Some(ref tables) = bucket.schema.tables {
                    return tables.contains(name);
                }
            }
        }
    }

    // Load full table set once per (sig, schema_version).
    let tables: HashSet<String> = conn
        .prepare_cached("SELECT name FROM sqlite_master WHERE type='table'")
        .and_then(|mut st| {
            let rows = st.query_map([], |r| r.get::<_, String>(0))?;
            Ok(rows.flatten().collect())
        })
        .unwrap_or_default();
    let hit = tables.contains(name);

    {
        let mut st = lock_pool();
        if let Some(bucket) = st.buckets.get_mut(&key) {
            if bucket.schema.sig != Some(sig) || bucket.schema.schema_version != schema_ver {
                bucket.schema = SchemaCache {
                    sig: Some(sig),
                    schema_version: schema_ver,
                    tables: Some(tables),
                    columns: HashMap::new(),
                };
            } else {
                bucket.schema.tables = Some(tables);
            }
        }
    }

    hit
}

/// Cached `PRAGMA table_info(table)` column names keyed by `(db_path, DbFileSig, PRAGMA schema_version)`.
pub fn table_columns(db_path: &Path, conn: &Connection, table: &str) -> Vec<String> {
    if !is_safe_sql_ident(table) {
        return Vec::new();
    }
    let query_fresh = || -> Vec<String> {
        let sql = format!("PRAGMA table_info({table})");
        conn.prepare_cached(&sql)
            .and_then(|mut st| {
                let rows = st.query_map([], |r| r.get::<_, String>(1))?;
                Ok(rows.flatten().collect())
            })
            .unwrap_or_default()
    };

    let Some(schema_ver) = read_schema_version(conn) else {
        return query_fresh();
    };
    let Some(sig) = db_file_sig(db_path) else {
        return Vec::new();
    };
    let key = normalize_pool_key(db_path);

    {
        let mut st = lock_pool();
        let now = st.tick();
        if let Some(bucket) = st.buckets.get_mut(&key) {
            bucket.last_used = now;
            if bucket.schema.sig == Some(sig) && bucket.schema.schema_version == schema_ver {
                if let Some(cols) = bucket.schema.columns.get(table) {
                    return cols.clone();
                }
            }
        }
    }

    let cols = query_fresh();

    {
        let mut st = lock_pool();
        if let Some(bucket) = st.buckets.get_mut(&key) {
            if bucket.schema.sig != Some(sig) || bucket.schema.schema_version != schema_ver {
                bucket.schema = SchemaCache {
                    sig: Some(sig),
                    schema_version: schema_ver,
                    tables: None,
                    columns: HashMap::new(),
                };
            }
            bucket.schema.columns.insert(table.to_string(), cols.clone());
        }
    }

    cols
}

/// Immediately drop all pooled handles and schema caches for `db_path`,
/// and bump `CACHE_EPOCH` so dependent caches invalidate immediately.
/// Safe to call before unlink/rename/vacuum/trash_restore on Windows.
pub fn invalidate_db_path(db_path: &Path) {
    let lex_key = strip_verbatim_prefix(db_path);
    let canon_key = normalize_pool_key(db_path);
    {
        let mut st = lock_pool();
        st.buckets.remove(&canon_key);
        if lex_key != canon_key {
            st.buckets.remove(&lex_key);
        }
        // Fallback match on case-insensitive Windows paths.
        #[cfg(windows)]
        {
            let target_canon = canon_key.to_string_lossy().to_ascii_lowercase();
            let target_lex = lex_key.to_string_lossy().to_ascii_lowercase();
            st.buckets.retain(|k, _| {
                let kl = k.to_string_lossy().to_ascii_lowercase();
                kl != target_canon && kl != target_lex
            });
        }
    }
    bump_cache_epoch();
}

/// Immediately drop ALL pooled handles and schema caches across all DB paths,
/// and bump `CACHE_EPOCH`.
#[allow(dead_code)]
pub fn invalidate_all() {
    {
        let mut st = lock_pool();
        st.buckets.clear();
    }
    if let Ok(mut guard) = canon_path_cache().write() {
        guard.clear();
    }
    bump_cache_epoch();
}

#[cfg(test)]
#[allow(dead_code)]
pub fn pool_stats() -> (usize, usize) {
    let st = lock_pool();
    let idle: usize = st.buckets.values().map(|b| b.idle.len()).sum();
    (st.buckets.len(), idle)
}

/// Small bounded in-memory LRU cache (zero external crates).
pub(crate) struct BoundedLru<K, V> {
    cap: usize,
    clock: u64,
    map: HashMap<K, (u64, V)>,
}

impl<K: Eq + Hash, V> BoundedLru<K, V> {
    pub(crate) fn new(cap: usize) -> Self {
        Self {
            cap: cap.max(1),
            clock: 0,
            map: HashMap::with_capacity(cap.min(64)),
        }
    }

    pub(crate) fn get(&mut self, key: &K) -> Option<&V> {
        self.clock = self.clock.wrapping_add(1);
        let tick = self.clock;
        if let Some((last, val)) = self.map.get_mut(key) {
            *last = tick;
            Some(val)
        } else {
            None
        }
    }
}

impl<K: Eq + Hash + Clone, V> BoundedLru<K, V> {
    pub(crate) fn put(&mut self, key: K, val: V) {
        self.clock = self.clock.wrapping_add(1);
        let tick = self.clock;
        if self.map.len() >= self.cap && !self.map.contains_key(&key) {
            if let Some(victim) = self
                .map
                .iter()
                .min_by_key(|(_, (last, _))| *last)
                .map(|(k, _)| k.clone())
            {
                self.map.remove(&victim);
            }
        }
        self.map.insert(key, (tick, val));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uniq_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("pf_db_pool_{tag}_{}_{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn pool_reuses_connection_and_caches_schema_until_alter_or_replace() {
        let dir = uniq_dir("reuse");
        let db_path = dir.join("test.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("CREATE TABLE t (a TEXT)", []).unwrap();
            conn.execute("INSERT INTO t VALUES ('v1')", []).unwrap();
        }

        let first = with_readonly_db(&db_path, |conn| {
            assert!(table_exists(&db_path, conn, "t"));
            assert!(!table_exists(&db_path, conn, "missing"));
            let cols = table_columns(&db_path, conn, "t");
            assert_eq!(cols, vec!["a".to_string()]);
            conn.query_row("SELECT a FROM t", [], |r| r.get::<_, String>(0))
                .unwrap()
        });
        assert_eq!(first.as_deref(), Some("v1"));

        // Second checkout reuses pooled conn and schema cache.
        let second = with_readonly_db(&db_path, |conn| {
            assert!(table_exists(&db_path, conn, "t"));
            assert_eq!(table_columns(&db_path, conn, "t"), vec!["a".to_string()]);
            let mmap: i64 = conn
                .query_row("PRAGMA mmap_size", [], |r| r.get(0))
                .unwrap_or(0);
            let cache_sz: i64 = conn
                .query_row("PRAGMA cache_size", [], |r| r.get(0))
                .unwrap_or(0);
            (mmap, cache_sz)
        });
        assert_eq!(second, Some((268435456, -64000)));

        // ALTER TABLE bumps schema_version; schema cache must refresh immediately.
        {
            let rw = Connection::open(&db_path).unwrap();
            rw.execute("ALTER TABLE t ADD COLUMN b TEXT", []).unwrap();
            rw.execute("CREATE TABLE t2 (x INTEGER)", []).unwrap();
        }
        let after_alter = with_readonly_db(&db_path, |conn| {
            (
                table_exists(&db_path, conn, "t2"),
                table_columns(&db_path, conn, "t"),
            )
        });
        assert_eq!(
            after_alter,
            Some((true, vec!["a".to_string(), "b".to_string()]))
        );

        // Invalidate drops pooled handles so Windows rename/replace/remove succeeds.
        let repl_path = dir.join("repl.db");
        {
            let conn = Connection::open(&repl_path).unwrap();
            conn.execute("CREATE TABLE t (c TEXT, d TEXT, e TEXT)", [])
                .unwrap();
        }
        let epoch_before = cache_epoch();
        invalidate_db_path(&db_path);
        assert!(cache_epoch() > epoch_before);
        fs::rename(&repl_path, &db_path).unwrap();

        let after_repl = with_readonly_db(&db_path, |conn| table_columns(&db_path, conn, "t"));
        assert_eq!(
            after_repl,
            Some(vec!["c".to_string(), "d".to_string(), "e".to_string()])
        );

        invalidate_db_path(&db_path);
        fs::remove_file(&db_path).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pool_handles_concurrent_invalidation_without_re_inserting_stale_handle() {
        let dir = uniq_dir("conc-inv");
        let db_path = dir.join("conc.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("CREATE TABLE p (k TEXT)", []).unwrap();
        }
        let epoch0 = cache_epoch();
        with_readonly_db(&db_path, |_conn| {
            invalidate_db_path(&db_path);
            assert!(cache_epoch() > epoch0);
        });
        // Because invalidate ran while checked out, the handle must NOT have been returned.
        let key = normalize_pool_key(&db_path);
        let has_bucket = {
            let st = lock_pool();
            st.buckets.contains_key(&key)
        };
        assert!(!has_bucket);
        fs::remove_file(&db_path).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_lru_evicts_oldest_entry() {
        let mut lru = BoundedLru::new(2);
        lru.put("a", 1);
        lru.put("b", 2);
        assert_eq!(lru.get(&"a"), Some(&1)); // a is now newest
        lru.put("c", 3); // evicts b
        assert_eq!(lru.get(&"a"), Some(&1));
        assert_eq!(lru.get(&"b"), None);
        assert_eq!(lru.get(&"c"), Some(&3));
    }
}
