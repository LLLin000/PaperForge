from __future__ import annotations

import logging
import sqlite3

logger = logging.getLogger(__name__)

CURRENT_SCHEMA_VERSION = 7  # Bump from 6: add node_id/path_json/unit_id columns for structural retrieval

CREATE_META = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

CREATE_PAPERS = """
CREATE TABLE IF NOT EXISTS papers (
    zotero_key           TEXT PRIMARY KEY,
    citation_key         TEXT NOT NULL DEFAULT '',
    title                TEXT NOT NULL,
    year                 TEXT,
    doi                  TEXT,
    pmid                 TEXT,
    journal              TEXT,
    first_author         TEXT,
    authors_json         TEXT,
    abstract             TEXT,
    domain               TEXT,
    collection_path      TEXT,
    collections_json     TEXT,
    has_pdf              INTEGER NOT NULL DEFAULT 0,
    do_ocr               INTEGER,
    analyze              INTEGER,
    ocr_status           TEXT,
    deep_reading_status  TEXT,
    ocr_job_id           TEXT,
    impact_factor        REAL,
    impact_factor_source TEXT DEFAULT '',
    journal_partition    TEXT DEFAULT '',
    lifecycle            TEXT,
    maturity_level       INTEGER,
    maturity_name        TEXT,
    next_step            TEXT,
    pdf_path             TEXT,
    note_path            TEXT,
    main_note_path       TEXT,
    paper_root           TEXT,
    fulltext_path        TEXT,
    ocr_md_path          TEXT,
    ocr_json_path        TEXT,
    ai_path              TEXT,
    deep_reading_md_path TEXT,
    updated_at           TEXT
);
"""

CREATE_ASSETS = """
CREATE TABLE IF NOT EXISTS paper_assets (
    paper_id       TEXT NOT NULL,
    asset_type     TEXT NOT NULL,
    path           TEXT NOT NULL,
    exists_on_disk INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (paper_id, asset_type),
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);
"""

CREATE_ALIASES = """
CREATE TABLE IF NOT EXISTS paper_aliases (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id   TEXT NOT NULL,
    alias      TEXT NOT NULL,
    alias_norm TEXT NOT NULL,
    alias_type TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);
"""

INDEX_SQL = [
    "CREATE INDEX IF NOT EXISTS idx_papers_doi ON papers(doi);",
    "CREATE INDEX IF NOT EXISTS idx_papers_citation_key ON papers(citation_key);",
    "CREATE INDEX IF NOT EXISTS idx_papers_domain ON papers(domain);",
    "CREATE INDEX IF NOT EXISTS idx_papers_year ON papers(year);",
    "CREATE INDEX IF NOT EXISTS idx_papers_ocr_status ON papers(ocr_status);",
    "CREATE INDEX IF NOT EXISTS idx_papers_deep_status ON papers(deep_reading_status);",
    "CREATE INDEX IF NOT EXISTS idx_papers_lifecycle ON papers(lifecycle);",
    "CREATE INDEX IF NOT EXISTS idx_papers_next_step ON papers(next_step);",
]

UNIT_INDEX_SQL = [
    "CREATE INDEX IF NOT EXISTS idx_body_units_paper_indexable ON body_units(paper_id, indexable);",
    "CREATE INDEX IF NOT EXISTS idx_object_units_paper_indexable ON object_units(paper_id, indexable);",
    "CREATE INDEX IF NOT EXISTS idx_vec_body_meta_paper_unit ON vec_body_meta(paper_id, unit_id);",
    "CREATE INDEX IF NOT EXISTS idx_vec_objects_meta_paper_unit ON vec_objects_meta(paper_id, unit_id);",
    "CREATE INDEX IF NOT EXISTS idx_vec_fulltext_meta_paper ON vec_fulltext_meta(paper_id);",
    "CREATE INDEX IF NOT EXISTS idx_aliases_paper ON paper_aliases(paper_id);",
]

CREATE_PAPER_FTS = """
CREATE VIRTUAL TABLE IF NOT EXISTS paper_fts USING fts5(
    zotero_key,
    citation_key,
    title,
    first_author,
    authors_json,
    abstract,
    journal,
    domain,
    collection_path,
    collections_json,
    content='papers',
    content_rowid='rowid'
);
"""

PAPERS_AI_TRIGGER = """CREATE TRIGGER IF NOT EXISTS papers_ai AFTER INSERT ON papers BEGIN
    INSERT INTO paper_fts(rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
    VALUES (new.rowid, new.zotero_key, new.citation_key, new.title, new.first_author, new.authors_json, new.abstract, new.journal, new.domain, new.collection_path, new.collections_json);
END;"""

FTS_TRIGGERS = [
    PAPERS_AI_TRIGGER,
    """CREATE TRIGGER IF NOT EXISTS papers_ad AFTER DELETE ON papers BEGIN
        INSERT INTO paper_fts(paper_fts, rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
        VALUES ('delete', old.rowid, old.zotero_key, old.citation_key, old.title, old.first_author, old.authors_json, old.abstract, old.journal, old.domain, old.collection_path, old.collections_json);
    END;""",
    """CREATE TRIGGER IF NOT EXISTS papers_au AFTER UPDATE ON papers BEGIN
        INSERT INTO paper_fts(paper_fts, rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
        VALUES ('delete', old.rowid, old.zotero_key, old.citation_key, old.title, old.first_author, old.authors_json, old.abstract, old.journal, old.domain, old.collection_path, old.collections_json);
        INSERT INTO paper_fts(rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
        VALUES (new.rowid, new.zotero_key, new.citation_key, new.title, new.first_author, new.authors_json, new.abstract, new.journal, new.domain, new.collection_path, new.collections_json);
    END;""",
]

CREATE_EVENTS = """
CREATE TABLE IF NOT EXISTS paper_events (
    event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id     TEXT NOT NULL,
    event_type   TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    payload_json TEXT,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);
"""

EVENT_INDEX_SQL = [
    "CREATE INDEX IF NOT EXISTS idx_events_paper ON paper_events(paper_id);",
    "CREATE INDEX IF NOT EXISTS idx_events_type ON paper_events(event_type);",
    "CREATE INDEX IF NOT EXISTS idx_events_time ON paper_events(created_at);",
]

CREATE_READING_LOG = """
CREATE TABLE IF NOT EXISTS reading_log (
    id          TEXT PRIMARY KEY,
    paper_id    TEXT NOT NULL,
    project     TEXT DEFAULT '',
    section     TEXT NOT NULL,
    excerpt     TEXT NOT NULL,
    context     TEXT DEFAULT '',
    usage       TEXT NOT NULL,
    note        TEXT DEFAULT '',
    tags_json   TEXT DEFAULT '[]',
    created_at  TEXT NOT NULL,
    agent       TEXT DEFAULT '',
    verified    INTEGER DEFAULT 0,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);
"""

CREATE_PROJECT_LOG = """
CREATE TABLE IF NOT EXISTS project_log (
    id                  TEXT PRIMARY KEY,
    project             TEXT NOT NULL,
    date                TEXT NOT NULL,
    type                TEXT NOT NULL,
    title               TEXT NOT NULL,
    decisions_json      TEXT DEFAULT '[]',
    detours_json        TEXT DEFAULT '[]',
    reusable_json       TEXT DEFAULT '[]',
    todos_json          TEXT DEFAULT '[]',
    related_papers_json TEXT DEFAULT '[]',
    tags_json           TEXT DEFAULT '[]',
    created_at          TEXT NOT NULL,
    agent               TEXT DEFAULT ''
);
"""

CREATE_BODY_UNITS = """
CREATE TABLE IF NOT EXISTS body_units (
    unit_id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    section_path TEXT NOT NULL,
    section_path_json TEXT NOT NULL DEFAULT '[]',
    section_level INTEGER NOT NULL DEFAULT 0,
    section_title TEXT NOT NULL DEFAULT '',
    node_id TEXT NOT NULL DEFAULT '',
    unit_text TEXT NOT NULL,
    unit_kind TEXT NOT NULL DEFAULT 'body',
    part_ordinal INTEGER NOT NULL DEFAULT 0,
    page_span_json TEXT NOT NULL,
    block_span_json TEXT NOT NULL,
    token_estimate INTEGER NOT NULL,
    indexable INTEGER NOT NULL,
    veto_reason TEXT NOT NULL,
    quality_hints_json TEXT NOT NULL
);
"""

CREATE_BODY_UNITS_FTS = """
CREATE VIRTUAL TABLE IF NOT EXISTS body_units_fts USING fts5(
    unit_id,
    paper_id,
    section_path,
    unit_text,
    content='body_units',
    content_rowid='rowid'
);
"""

CREATE_OBJECT_UNITS = """
CREATE TABLE IF NOT EXISTS object_units (
    unit_id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL,
    section_path TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT '',
    section_path_json TEXT NOT NULL DEFAULT '[]',
    object_kind TEXT NOT NULL,
    object_label TEXT NOT NULL,
    caption_text TEXT NOT NULL,
    nearby_body_text TEXT NOT NULL DEFAULT '',
    page_span_json TEXT NOT NULL,
    block_span_json TEXT NOT NULL,
    token_estimate INTEGER NOT NULL DEFAULT 0,
    indexable INTEGER NOT NULL DEFAULT 1,
    veto_reason TEXT NOT NULL DEFAULT '',
    quality_hints_json TEXT NOT NULL DEFAULT '[]'
);
"""
VEC_EMBEDDING_DIM = 1536
"""Default embedding dimension for vec0 tables.
Overridden at runtime if the model produces a different dimension.
"""

def _vec_table_ddl(name: str, dim: int = VEC_EMBEDDING_DIM) -> str:
    return (
        f"CREATE VIRTUAL TABLE IF NOT EXISTS {name} "
        f"USING vec0(embedding float[{dim}] distance_metric=cosine);"
    )

CREATE_VEC_FULLTEXT = _vec_table_ddl("vec_fulltext")
CREATE_VEC_BODY = _vec_table_ddl("vec_body")
CREATE_VEC_OBJECTS = _vec_table_ddl("vec_objects")

CREATE_VEC_FULLTEXT_META = """
CREATE TABLE IF NOT EXISTS vec_fulltext_meta (
  rowid INTEGER PRIMARY KEY,
  paper_id TEXT NOT NULL,
  chunk_index INTEGER,
  text TEXT,
  source TEXT
);
"""
CREATE_VEC_BODY_META = """
CREATE TABLE IF NOT EXISTS vec_body_meta (
  rowid INTEGER PRIMARY KEY,
  paper_id TEXT NOT NULL,
  chunk_index INTEGER,
  unit_id TEXT NOT NULL DEFAULT '',
  text TEXT,
  text_sha256 TEXT NOT NULL DEFAULT '',
  body_units_hash TEXT,
  retrieval_policy_version TEXT
);
"""
CREATE_VEC_OBJECTS_META = """
CREATE TABLE IF NOT EXISTS vec_objects_meta (
  rowid INTEGER PRIMARY KEY,
  paper_id TEXT NOT NULL,
  chunk_index INTEGER,
  unit_id TEXT NOT NULL DEFAULT '',
  text TEXT,
  text_sha256 TEXT NOT NULL DEFAULT '',
  object_units_hash TEXT,
  retrieval_policy_version TEXT
);
"""

CREATE_LINEAGE = """
CREATE TABLE IF NOT EXISTS lineage (
    paper_id            TEXT NOT NULL,
    layer               TEXT NOT NULL,
    identity            TEXT NOT NULL,
    derived_from        TEXT,
    embedding_identity  TEXT,
    updated_at          TEXT NOT NULL,
    PRIMARY KEY (paper_id, layer)
);
"""


CREATE_BUILD_STATE = """
CREATE TABLE IF NOT EXISTS build_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
"""


CREATE_PAPER_ANNOTATIONS = """
CREATE TABLE IF NOT EXISTS paper_annotations (
    ann_id         TEXT PRIMARY KEY,
    paper_id       TEXT NOT NULL,
    page           INTEGER NOT NULL,
    kind           TEXT NOT NULL DEFAULT 'highlight',
    color          TEXT NOT NULL DEFAULT 'yellow',
    intent         TEXT NOT NULL DEFAULT 'general',
    author         TEXT NOT NULL DEFAULT 'user',
    lens           TEXT NOT NULL DEFAULT '',
    grounding_tier TEXT NOT NULL DEFAULT 'manual',
    exact_text     TEXT NOT NULL DEFAULT '',
    comment        TEXT NOT NULL DEFAULT '',
    section_path   TEXT NOT NULL DEFAULT '',
    block_id       TEXT NOT NULL DEFAULT '',
    figure_id      TEXT NOT NULL DEFAULT '',
    rects_json     TEXT NOT NULL DEFAULT '[]',
    crop_asset_rel TEXT NOT NULL DEFAULT '',
    embed_wikilink TEXT NOT NULL DEFAULT '',
    tags_json      TEXT NOT NULL DEFAULT '[]',
    style_json     TEXT NOT NULL DEFAULT '{}',
    pdf_sha256     TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);
"""


CREATE_PAPER_MEMORY_CARDS = """
CREATE TABLE IF NOT EXISTS paper_memory_cards (
    zotero_key TEXT NOT NULL,
    facet      TEXT NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    revision   INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (zotero_key, facet),
    FOREIGN KEY (zotero_key) REFERENCES papers(zotero_key)
);
"""


CREATE_PAPER_MEMORY_HISTORY = """
CREATE TABLE IF NOT EXISTS paper_memory_history (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    zotero_key TEXT NOT NULL,
    facet      TEXT NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    revision   INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);
"""

CREATE_WORKSPACE_REGISTRY = """
CREATE TABLE IF NOT EXISTS workspace_registry (
    zotero_key        TEXT PRIMARY KEY,
    domain            TEXT NOT NULL DEFAULT '',
    workspace_relpath TEXT NOT NULL,
    main_note_relpath TEXT NOT NULL DEFAULT '',
    dir_mtime_ns      INTEGER NOT NULL DEFAULT 0,
    identity_source   TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'active',
    verified_at       TEXT NOT NULL
);
"""

CREATE_OCR_CATALOG = """
CREATE TABLE IF NOT EXISTS ocr_catalog (
    zotero_key            TEXT PRIMARY KEY,
    ocr_status            TEXT NOT NULL DEFAULT '',
    tier0_truth_intact    INTEGER NOT NULL DEFAULT 0,
    result_json_sha256    TEXT NOT NULL DEFAULT '',
    has_blocks_raw        INTEGER NOT NULL DEFAULT 0,
    has_blocks_structured INTEGER NOT NULL DEFAULT 0,
    has_fulltext          INTEGER NOT NULL DEFAULT 0,
    pipeline_version      TEXT NOT NULL DEFAULT '',
    salvage_action        TEXT NOT NULL DEFAULT '',
    derived_defects_json  TEXT NOT NULL DEFAULT '[]',
    ocr_engine_version    TEXT NOT NULL DEFAULT '',
    stage_versions_json   TEXT NOT NULL DEFAULT '{}',
    signal_flags          INTEGER NOT NULL DEFAULT 0,
    upgrade_error_class   TEXT NOT NULL DEFAULT '',
    upgrade_error_code    TEXT NOT NULL DEFAULT '',
    upgrade_error_msg     TEXT NOT NULL DEFAULT '',
    upgrade_failed_sig    TEXT NOT NULL DEFAULT '',
    plan_facts_json       TEXT NOT NULL DEFAULT '',
    upgrade_retry_count   INTEGER NOT NULL DEFAULT 0,
    updated_at            TEXT NOT NULL
);
"""

CREATE_VAULT_KV = """
CREATE TABLE IF NOT EXISTS vault_kv (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

CREATE_ENGINE_JOBS = """
CREATE TABLE IF NOT EXISTS engine_jobs (
    job_id       TEXT PRIMARY KEY,
    job_type     TEXT NOT NULL,
    target_key   TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'pending',
    payload_json TEXT NOT NULL DEFAULT '{}',
    attempts     INTEGER NOT NULL DEFAULT 0,
    last_error   TEXT NOT NULL DEFAULT '',
    updated_at   TEXT NOT NULL
);
"""

CREATE_ORG_FOLDERS = """
CREATE TABLE IF NOT EXISTS org_folders (
    id         TEXT PRIMARY KEY,
    parent_id  TEXT,
    name       TEXT NOT NULL,
    color      TEXT DEFAULT '',
    sort_order INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

CREATE_ORG_MEMBERSHIPS = """
CREATE TABLE IF NOT EXISTS org_memberships (
    folder_id TEXT NOT NULL,
    paper_key TEXT NOT NULL,
    added_at  TEXT NOT NULL,
    PRIMARY KEY (folder_id, paper_key),
    FOREIGN KEY (folder_id) REFERENCES org_folders(id) ON DELETE CASCADE
);
"""

ORG_INDEX_SQL = [
    "CREATE INDEX IF NOT EXISTS idx_org_memberships_paper ON org_memberships(paper_key);",
    "CREATE INDEX IF NOT EXISTS idx_org_folders_parent ON org_folders(parent_id, sort_order);",
]

ENGINE_INDEX_SQL = [
    "CREATE INDEX IF NOT EXISTS idx_workspace_registry_domain ON workspace_registry(domain);",
    "CREATE INDEX IF NOT EXISTS idx_ocr_catalog_salvage ON ocr_catalog(salvage_action);",
    "CREATE INDEX IF NOT EXISTS idx_engine_jobs_status ON engine_jobs(job_type, status);",
]


ALL_TABLES = [
    "engine_jobs",
    "vault_kv",
    "ocr_catalog",
    "workspace_registry",
    "paper_memory_history",
    "paper_memory_cards",
    "paper_annotations",
    "body_units",
    "body_units_fts",
    "object_units",
    "paper_fts",
    "reading_log",
    "project_log",
    "paper_events",
    "paper_assets",
    "paper_aliases",
    "papers",
    "meta",
    "vec_fulltext_meta",
    "vec_body_meta",
    "vec_objects_meta",
    "build_state",
]
VEC_TABLES = ["vec_fulltext", "vec_body", "vec_objects"]
def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create tables and indexes if they don't exist."""
    conn.execute(CREATE_META)
    conn.execute(CREATE_PAPERS)
    existing_paper_cols = {
        str(r[1]) for r in conn.execute("PRAGMA table_info(papers)").fetchall()
    }
    for col_name, col_def in (
        ("impact_factor_source", "TEXT DEFAULT ''"),
        ("journal_partition", "TEXT DEFAULT ''"),
    ):
        if col_name not in existing_paper_cols:
            conn.execute(f"ALTER TABLE papers ADD COLUMN {col_name} {col_def}")
    conn.execute(CREATE_ASSETS)
    conn.execute(CREATE_ALIASES)
    conn.execute(CREATE_PAPER_FTS)
    conn.execute(CREATE_EVENTS)
    conn.execute(CREATE_READING_LOG)
    conn.execute(CREATE_PROJECT_LOG)

    # vec0 companion meta and build_state — created unconditionally so force-rebuild works
    conn.execute(CREATE_VEC_FULLTEXT_META)
    conn.execute(CREATE_VEC_BODY_META)
    conn.execute(CREATE_VEC_OBJECTS_META)
    conn.execute(CREATE_BUILD_STATE)
    # #162/T1: lineage rows (vector layer) — created unconditionally like
    # build_state; existing DBs pick it up on the next ensure_schema.
    conn.execute(CREATE_LINEAGE)
    # Sidecar PDF annotations & Living Paper Memory Card tables — created
    # unconditionally while keeping CURRENT_SCHEMA_VERSION == 7.
    conn.execute(CREATE_PAPER_ANNOTATIONS)
    existing_ann_cols = {
        str(r[1]) for r in conn.execute("PRAGMA table_info(paper_annotations)").fetchall()
    }
    for col_name, col_def in (
        ("author", "TEXT NOT NULL DEFAULT 'user'"),
        ("lens", "TEXT NOT NULL DEFAULT ''"),
        ("grounding_tier", "TEXT NOT NULL DEFAULT 'manual'"),
        ("style_json", "TEXT NOT NULL DEFAULT '{}'"),
    ):
        if col_name not in existing_ann_cols:
            conn.execute(f"ALTER TABLE paper_annotations ADD COLUMN {col_name} {col_def}")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_paper_annotations_paper ON paper_annotations(paper_id, page);"
    )
    conn.execute(CREATE_PAPER_MEMORY_CARDS)
    conn.execute(CREATE_PAPER_MEMORY_HISTORY)
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_paper_memory_history_key "
        "ON paper_memory_history(zotero_key, facet, id);"
    )
    # ADR-018 Unified File & State Engine tables — additive while preserving
    # CURRENT_SCHEMA_VERSION == 7 for retrieval substrate compatibility.
    conn.execute(CREATE_WORKSPACE_REGISTRY)
    conn.execute(CREATE_OCR_CATALOG)
    existing_ocr_cols = {
        str(r[1]) for r in conn.execute("PRAGMA table_info(ocr_catalog)").fetchall()
    }
    for col_name, col_def in (
        ("ocr_engine_version", "TEXT NOT NULL DEFAULT ''"),
        ("stage_versions_json", "TEXT NOT NULL DEFAULT '{}'"),
        ("signal_flags", "INTEGER NOT NULL DEFAULT 0"),
        ("upgrade_error_class", "TEXT NOT NULL DEFAULT ''"),
        ("upgrade_error_code", "TEXT NOT NULL DEFAULT ''"),
        ("upgrade_error_msg", "TEXT NOT NULL DEFAULT ''"),
        ("upgrade_failed_sig", "TEXT NOT NULL DEFAULT ''"),
        ("plan_facts_json", "TEXT NOT NULL DEFAULT ''"),
        ("upgrade_retry_count", "INTEGER NOT NULL DEFAULT 0"),
    ):
        if col_name not in existing_ocr_cols:
            conn.execute(f"ALTER TABLE ocr_catalog ADD COLUMN {col_name} {col_def}")
    conn.execute(CREATE_VAULT_KV)
    conn.execute(CREATE_ENGINE_JOBS)
    for idx_sql in ENGINE_INDEX_SQL:
        conn.execute(idx_sql)
    # Unified SQLite Literature Organizer tables — additive parity with Rust
    # `index_ops.rs` while keeping CURRENT_SCHEMA_VERSION == 7.
    conn.execute(CREATE_ORG_FOLDERS)
    conn.execute(CREATE_ORG_MEMBERSHIPS)
    for idx_sql in ORG_INDEX_SQL:
        conn.execute(idx_sql)

    # Run pending migrations
    migrate_schema(conn, get_schema_version(conn), CURRENT_SCHEMA_VERSION)

    conn.execute(CREATE_BODY_UNITS)
    conn.execute(CREATE_BODY_UNITS_FTS)
    conn.execute(CREATE_OBJECT_UNITS)
    for idx_sql in INDEX_SQL:
        conn.execute(idx_sql)
    for idx_sql in UNIT_INDEX_SQL:
        conn.execute(idx_sql)

    # Always attempt vec0 creation — they may have been skipped in v5 migration
    # due to sqlite-vec extension not being available at that time.
    for vec_sql in [CREATE_VEC_FULLTEXT, CREATE_VEC_BODY, CREATE_VEC_OBJECTS]:
        try:
            conn.execute(vec_sql)
        except sqlite3.OperationalError as exc:
            logger.debug("optional vec0 table skipped: %s", exc)

    for idx_sql in EVENT_INDEX_SQL:
        conn.execute(idx_sql)
    for trigger_sql in FTS_TRIGGERS:
        conn.execute(trigger_sql)

    _set_schema_version(conn, CURRENT_SCHEMA_VERSION)
    conn.commit()


_TIER0_PRESERVED_TABLES = (
    "reading_log",
    "project_log",
    "paper_annotations",
    "paper_memory_cards",
    "org_folders",
    "org_memberships",
)


def _snapshot_tier0_rows(
    conn: sqlite3.Connection,
) -> dict[str, tuple[list[str], list[tuple[object, ...]]]]:
    """Capture Tier-0 user tables before a pre-v3 destructive schema reset."""
    existing = {
        str(r[0])
        for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    snapshot: dict[str, tuple[list[str], list[tuple[object, ...]]]] = {}
    for tbl in _TIER0_PRESERVED_TABLES:
        if tbl not in existing:
            continue
        try:
            cols = [str(r[1]) for r in conn.execute(f"PRAGMA table_info({tbl})").fetchall()]
            rows = [tuple(r) for r in conn.execute(f"SELECT * FROM {tbl}").fetchall()]
        except sqlite3.Error:
            continue
        if cols and rows:
            snapshot[tbl] = (cols, rows)
    return snapshot


def _restore_tier0_rows(
    conn: sqlite3.Connection,
    snapshot: dict[str, tuple[list[str], list[tuple[object, ...]]]],
) -> None:
    """Restore snapshotted Tier-0 user rows after schema recreation with FK checks paused."""
    if not snapshot:
        return
    fk_row = conn.execute("PRAGMA foreign_keys").fetchone()
    prev_fk = int(fk_row[0]) if fk_row else 0
    conn.execute("PRAGMA foreign_keys=OFF")
    try:
        for tbl, (old_cols, rows) in snapshot.items():
            new_cols = {str(r[1]) for r in conn.execute(f"PRAGMA table_info({tbl})").fetchall()}
            col_pairs = [(idx, col) for idx, col in enumerate(old_cols) if col in new_cols]
            if not col_pairs:
                continue
            col_list = ", ".join(col for _, col in col_pairs)
            placeholders = ", ".join("?" for _ in col_pairs)
            projected = [tuple(row[idx] for idx, _ in col_pairs) for row in rows]
            conn.executemany(
                f"INSERT OR IGNORE INTO {tbl} ({col_list}) VALUES ({placeholders})",
                projected,
            )
        conn.commit()
    finally:
        conn.execute(f"PRAGMA foreign_keys={prev_fk}")


def migrate_schema(conn: sqlite3.Connection, stored_version: int, target_version: int) -> str:
    """Migrate schema from stored_version to target_version.

    Additive migrations (v4+) run ALTER TABLE in place.
    Pre-v3 migrations require destructive rebuild of derived tables.
    Raises UnsupportedSchemaVersion if stored > target.

    Returns ``"destructive"`` | ``"additive"`` | ``"none"``.
    """
    if stored_version > target_version:
        raise UnsupportedSchemaVersion(
            f"Database schema version {stored_version} is newer than "
            f"the code supports ({target_version}). Upgrade PaperForge."
        )
    if stored_version == 0:
        return "fresh"  # fresh database — ensure_schema creates everything

    current_version = stored_version
    if current_version < 3:
        logger.info("Migrating schema v%s: destructive rebuild (pre-v3) → v7", current_version)
        tier0_snapshot = _snapshot_tier0_rows(conn)
        drop_all_tables(conn)
        ensure_schema(conn)
        _restore_tier0_rows(conn, tier0_snapshot)
        logger.info("Destructive migration complete, schema is now v%s", target_version)
        return "destructive"
    if current_version < 4:
        logger.info("Migrating schema v%s -> v4: adding body_units columns", current_version)
        for col_sql in [
            "ALTER TABLE body_units ADD COLUMN section_path_json TEXT NOT NULL DEFAULT '[]'",
            "ALTER TABLE body_units ADD COLUMN section_level INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE body_units ADD COLUMN section_title TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE body_units ADD COLUMN part_ordinal INTEGER NOT NULL DEFAULT 0",
        ]:
            try:
                conn.execute(col_sql)
            except Exception as exc:
                logger.debug("optional v4 column add skipped: %s", exc)
        current_version = 4
    if current_version < 5:
        logger.info(
            "Migrating schema v%s -> v5: adding vec0 vector tables, companion meta, and build_state", current_version
        )
        try:
            conn.execute(CREATE_VEC_FULLTEXT)
            conn.execute(CREATE_VEC_BODY)
            conn.execute(CREATE_VEC_OBJECTS)
        except sqlite3.OperationalError:
            logger.warning("sqlite-vec extension not available, skipping vector virtual tables")
        current_version = 5
    if current_version < 6:
        logger.info(
            "Migrating schema v%s -> v6: adding hash/policy columns to vec companion meta tables", current_version
        )
        for col_sql in [
            "ALTER TABLE vec_body_meta ADD COLUMN body_units_hash TEXT",
            "ALTER TABLE vec_body_meta ADD COLUMN retrieval_policy_version TEXT",
            "ALTER TABLE vec_objects_meta ADD COLUMN object_units_hash TEXT",
            "ALTER TABLE vec_objects_meta ADD COLUMN retrieval_policy_version TEXT",
        ]:
            try:
                conn.execute(col_sql)
            except sqlite3.OperationalError as e:
                if "duplicate column" not in str(e).lower():
                    raise
        current_version = 6
    if current_version < 7:
        logger.info(
            "Migrating schema v%s -> v7: adding node_id/path_json/unit_id columns for structural retrieval",
            current_version,
        )
        for col_sql in [
            "ALTER TABLE body_units ADD COLUMN node_id TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE object_units ADD COLUMN node_id TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE object_units ADD COLUMN section_path_json TEXT NOT NULL DEFAULT '[]'",
            "ALTER TABLE vec_body_meta ADD COLUMN unit_id TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE vec_objects_meta ADD COLUMN unit_id TEXT NOT NULL DEFAULT ''",
        ]:
            try:
                conn.execute(col_sql)
            except sqlite3.OperationalError as e:
                if "duplicate column" not in str(e).lower():
                    raise
        current_version = 7

    # Additive non-breaking columns for v7 DBs (text deduplication via text_sha256)
    for col_sql in [
        "ALTER TABLE vec_body_meta ADD COLUMN text_sha256 TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE vec_objects_meta ADD COLUMN text_sha256 TEXT NOT NULL DEFAULT ''",
    ]:
        try:
            conn.execute(col_sql)
        except sqlite3.OperationalError as e:
            if "duplicate column" not in str(e).lower():
                raise

    _set_schema_version(conn, current_version)
    return "additive" if current_version > stored_version else "none"


class UnsupportedSchemaVersion(Exception):
    """Raised when the database schema is newer than the code supports."""

def drop_all_tables(conn: sqlite3.Connection) -> None:
    """Drop all Memory Layer tables (for rebuild)."""
    for table in ALL_TABLES + VEC_TABLES:
        logger.info("Dropping table: %s", table)
        conn.execute(f"DROP TABLE IF EXISTS {table};")
    conn.commit()


def clear_fts(conn: sqlite3.Connection) -> None:
    """Delete all FTS index entries (before rebuild).  No commit — caller owns tx."""
    conn.execute("INSERT INTO paper_fts(paper_fts) VALUES('delete-all');")
    conn.execute("INSERT INTO body_units_fts(body_units_fts) VALUES('delete-all');")


def get_schema_version(conn: sqlite3.Connection) -> int:
    """Read the stored schema version from meta table, or 0 if not found."""
    try:
        row = conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
        return int(row["value"]) if row else 0
    except sqlite3.OperationalError:
        return 0


def _set_schema_version(conn: sqlite3.Connection, version: int) -> None:
    """Write the schema version into the meta table."""
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)",
        (str(version),),
    )
