"""Digest lineage identities and the lineage probe read model (#162 / T1).

Content-addressed lineage per #159 §2.3: identities are digests, never
counters.  Identical rebuild → identical digest (change-prune basis).

    OCR identity        = result_hash (published per paper, #126)
    Retrieval identity  = sha256(ocr identity + retrieval policy identity
                                 + canonical produced-unit digests)
    Vector identity     = sha256(retrieval identity + embedding identity)

`probe lineage --json` fails closed: unknown/unobserved lineage is a
first-class state and is never interpreted as stale.  No auto-rebuild path
exists anywhere in this module.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import re
import sqlite3
from collections.abc import Collection
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

# The embedding provider is the openai-compatible provider seam; its endpoint
# is semantically identity-bearing (different endpoints → different embedding
# spaces), so it participates in the canonical identity.
EMBEDDING_PROVIDER = "openai_compatible"

LINEAGE_LAYER_VECTOR = "vector"

# Stable marker for vectors migrated from the legacy ChromaDB full-text
# collection (1.5.x-era products, no structure tree / manifest).  The
# derived_from column carries this sentinel instead of a retrieval identity;
# the probe treats it as the legacy-fulltext path (identity match ⇒ same
# embedding config ⇒ searchable; mismatch ⇒ model/config changed ⇒ rebuild).
LEGACY_FULLTEXT_RETRIEVAL_ID = "legacy-fulltext-v1"

LINEAGE_TABLE = """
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


def _canonical_json(payload: dict[str, Any]) -> bytes:
    return json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")


def compute_retrieval_identity(
    *,
    ocr_result_hash: str,
    retrieval_policy_version: str,
    structure_tree_hash: str,
    body_units_hash: str,
    object_units_hash: str,
) -> str:
    """Retrieval identity = hash(OCR identity + policy + produced-unit digests).

    The exact composition (structure/body/object digests) is the current
    implementation, not a frozen formula (#162).
    """
    raw = _canonical_json(
        {
            "ocr_result_hash": ocr_result_hash,
            "retrieval_policy_version": retrieval_policy_version,
            "structure_tree_hash": structure_tree_hash,
            "body_units_hash": body_units_hash,
            "object_units_hash": object_units_hash,
        }
    )
    return hashlib.sha256(raw).hexdigest()


def compute_embedding_identity(
    *, endpoint: str, model: str, dimension: int
) -> str:
    """Canonical semantic identity of the embedding substrate.

    provider + model + dimension, plus the endpoint because it is
    semantically identity-bearing for this provider.  A dimension change
    (1536 → 3072) necessarily changes the identity (#162 acceptance).
    """
    raw = _canonical_json(
        {
            "provider": EMBEDDING_PROVIDER,
            "endpoint": (endpoint or "").rstrip("/"),
            "model": model,
            "dimension": int(dimension),
        }
    )
    return hashlib.sha256(raw).hexdigest()


def compute_vector_identity(
    *, retrieval_identity: str, embedding_identity: str
) -> str:
    """Vector identity = sha256(retrieval identity + embedding identity)."""
    raw = _canonical_json(
        {
            "retrieval_identity": retrieval_identity,
            "embedding_identity": embedding_identity,
        }
    )
    return hashlib.sha256(raw).hexdigest()


def retrieval_identity_from_manifest(manifest: dict[str, Any]) -> str | None:
    """Recompute the retrieval identity from a manifest's own recorded fields.

    Returns None when the manifest lacks a required field (legacy manifest).
    """
    try:
        return compute_retrieval_identity(
            ocr_result_hash=manifest["ocr_result_hash"],
            retrieval_policy_version=manifest["retrieval_policy_version"],
            structure_tree_hash=manifest["structure_tree_hash"],
            body_units_hash=manifest["body_units_hash"],
            object_units_hash=manifest["object_units_hash"],
        )
    except (KeyError, TypeError):
        return None


# ── vector lineage write (atomic with the publish swap) ───────────────────

def write_vector_lineage(
    conn: sqlite3.Connection,
    vault: Path,
    *,
    endpoint: str,
    model: str,
    dimension: int,
    updated_at: str | None = None,
    paper_ids: set[str] | None = None,
) -> int:
    """Write one lineage row per embedded paper into ``conn`` (candidate or
    live).  Rows commit atomically with the shadow publish: the caller seals
    the candidate AFTER this call, so the swapped-in live DB already carries
    the lineage.

    A paper is eligible when it has vector rows in this connection AND its
    manifest carries a retrieval identity; papers with vectors but no
    identity (legacy manifests) get NO row — the probe reports them
    ``unknown``, never ``stale``.

    Returns the number of rows written.  ``paper_ids`` restricts the write
    to exactly those papers (T4: resume-skipped papers keep their rows
    byte-identical); None = every paper with vectors (T1 behavior).
    """
    if not dimension:
        # Dimension unknown (e.g. a mocked/detection-less build) — the
        # identity cannot be computed; nothing is written.
        return 0
    if not conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='lineage'"
    ).fetchone():
        conn.execute(LINEAGE_TABLE)
    embedding_identity = compute_embedding_identity(
        endpoint=endpoint, model=model, dimension=dimension
    )
    stamp = updated_at or datetime.now(timezone.utc).isoformat()

    # #165 corrective: the parameter must not be shadowed — the filter is
    # applied to the eligible set derived from the connection.
    eligible_paper_ids = _papers_with_vectors(conn)
    if paper_ids is not None:
        eligible_paper_ids = [p for p in eligible_paper_ids if p in paper_ids]
    if not eligible_paper_ids:
        return 0
    raw_manifests = {
        str(k).removeprefix("manifest:"): val
        for k, val in conn.execute("SELECT key, value FROM meta WHERE key LIKE 'manifest:%'").fetchall()
    }
    batch_rows: list[tuple[str, str, str, str, str, str]] = []
    for paper_id in eligible_paper_ids:
        raw_val = raw_manifests.get(paper_id)
        if not raw_val:
            continue
        try:
            manifest = json.loads(raw_val)
        except (TypeError, ValueError):
            continue
        retrieval_identity = manifest.get("retrieval_identity")
        if not retrieval_identity:
            # Legacy manifest — unknown lineage, no row.
            continue
        identity = compute_vector_identity(
            retrieval_identity=retrieval_identity,
            embedding_identity=embedding_identity,
        )
        batch_rows.append(
            (
                paper_id,
                LINEAGE_LAYER_VECTOR,
                identity,
                retrieval_identity,
                embedding_identity,
                stamp,
            )
        )
    if batch_rows:
        conn.executemany(
            "INSERT OR REPLACE INTO lineage "
            "(paper_id, layer, identity, derived_from, embedding_identity, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            batch_rows,
        )
    return len(batch_rows)


def write_legacy_fulltext_lineage(
    conn: sqlite3.Connection,
    vault: Path,
    *,
    endpoint: str,
    model: str,
    dimension: int,
    updated_at: str | None = None,
    paper_ids: set[str] | None = None,
) -> int:
    """Write lineage rows for vectors migrated from the legacy ChromaDB
    full-text collection (1.5.x-era products without structure trees).

    The embedding_identity uses the CURRENT config's endpoint/model with the
    MIGRATED vectors' dimension — so the probe's identity comparison answers
    the real compatibility question: the migrated vectors are searchable
    exactly when the embedding config is unchanged (same model → same
    dimension → same semantic space → the query encodes into the same
    space).  A config change flips the identity → stale → rebuild.

    Papers that already carry a REAL lineage row (never downgrade a proper
    chain) are skipped.  Returns rows written.
    """
    if not dimension:
        return 0
    if not conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='lineage'"
    ).fetchone():
        conn.execute(LINEAGE_TABLE)
    embedding_identity = compute_embedding_identity(
        endpoint=endpoint, model=model, dimension=dimension
    )
    stamp = updated_at or datetime.now(timezone.utc).isoformat()
    try:
        candidates = [r[0] for r in conn.execute(
            "SELECT DISTINCT paper_id FROM vec_fulltext_meta"
        ).fetchall()]
    except sqlite3.OperationalError:
        return 0
    if paper_ids is not None:
        candidates = [p for p in candidates if p in paper_ids]
    if not candidates:
        return 0
    existing_rows = {
        str(r[0])
        for r in conn.execute(
            "SELECT paper_id FROM lineage WHERE layer = ?",
            (LINEAGE_LAYER_VECTOR,),
        ).fetchall()
    }
    batch_rows: list[tuple[str, str, str, str, str, str]] = []
    for paper_id in candidates:
        if paper_id in existing_rows:
            continue  # a real chain exists — never downgrade it
        identity = compute_vector_identity(
            retrieval_identity=LEGACY_FULLTEXT_RETRIEVAL_ID,
            embedding_identity=embedding_identity,
        )
        batch_rows.append(
            (
                paper_id,
                LINEAGE_LAYER_VECTOR,
                identity,
                LEGACY_FULLTEXT_RETRIEVAL_ID,
                embedding_identity,
                stamp,
            )
        )
    if batch_rows:
        conn.executemany(
            "INSERT OR REPLACE INTO lineage "
            "(paper_id, layer, identity, derived_from, embedding_identity, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            batch_rows,
        )
    return len(batch_rows)


def _papers_with_vectors(conn: sqlite3.Connection) -> list[str]:
    """Distinct paper ids that have at least one vector row in this DB.

    Missing vec tables (no vectors built yet) yield an empty list — the
    lineage write is a no-op, never an error."""
    try:
        rows = conn.execute(
            "SELECT paper_id FROM vec_fulltext_meta "
            "UNION SELECT paper_id FROM vec_body_meta "
            "UNION SELECT paper_id FROM vec_objects_meta"
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    return [r[0] for r in rows]


# ── probe read model ──────────────────────────────────────────────────────

def _no_pdf_keys_map(
    vault: Path,
    keys: Collection[str] | None = None,
    conn: sqlite3.Connection | None = None,
) -> set[str]:
    """Return the set of keys explicitly known to have ``has_pdf == False``
    (no PDF attachment in Zotero) so reconcile never queues them for ``ocr.run``."""
    from paperforge.worker.asset_index import read_index

    wanted = set(keys) if keys is not None else None
    no_pdf: set[str] = set()
    try:
        try:
            envelope = read_index(vault, readonly=True)
        except TypeError:
            envelope = read_index(vault)
        items = envelope.get("items") if isinstance(envelope, dict) else (envelope or [])
        for item in items or []:
            if not isinstance(item, dict):
                continue
            key = str(item.get("zotero_key", "") or "").strip()
            if not key or (wanted is not None and key not in wanted):
                continue
            if item.get("has_pdf") is False and not str(item.get("pdf_path") or "").strip():
                no_pdf.add(key)
    except Exception:
        pass
    if conn is not None:
        try:
            for r in conn.execute("SELECT zotero_key, has_pdf, COALESCE(pdf_path, '') FROM papers").fetchall():
                key = str(r[0] or "").strip()
                if not key or (wanted is not None and key not in wanted):
                    continue
                if int(r[1] or 0) == 0 and not str(r[2] or "").strip():
                    no_pdf.add(key)
        except sqlite3.Error:
            pass
    return no_pdf


def _canonical_pdf_map(
    vault: Path,
    keys: Collection[str] | None = None,
    *,
    zotero_dir: Path | None = None,
) -> dict[str, Path]:
    """Resolve canonical PDFs once for a lineage observation.

    The lineage loop inspects every paper, so reading and parsing the
    multi-megabyte canonical index inside ``_resolve_canonical_pdf`` turns a
    read-only sync into an O(papers × index-size) operation.
    """
    from paperforge.pdf_resolver import resolve_pdf_path
    from paperforge.worker.asset_index import read_index

    wanted = set(keys) if keys is not None else None
    try:
        try:
            envelope = read_index(vault, readonly=True)
        except TypeError:
            envelope = read_index(vault)
        items = envelope.get("items") if isinstance(envelope, dict) else (envelope or [])
        resolved: dict[str, Path] = {}
        for item in items or []:
            key = str(item.get("zotero_key", "") or "")
            if not key or (wanted is not None and key not in wanted):
                continue
            pdf = str(item.get("pdf_path", "") or "")
            if not pdf:
                continue
            path = resolve_pdf_path(pdf, True, vault, zotero_dir)
            if path:
                resolved[key] = Path(path)
        return resolved
    except Exception:  # noqa: BLE001 — unreadable index → no evidence
        return {}


_BODY_UNIT_HASH_COLS = (
    "unit_id",
    "node_id",
    "section_path",
    "section_path_json",
    "section_level",
    "section_title",
    "unit_kind",
    "part_ordinal",
    "unit_text",
)
_OBJECT_UNIT_HASH_COLS = (
    "unit_id",
    "paper_id",
    "node_id",
    "section_path",
    "section_path_json",
    "object_kind",
    "object_label",
    "caption_text",
    "nearby_body_text",
)


def _select_hash_columns(
    conn: sqlite3.Connection, table: str, wanted: tuple[str, ...]
) -> tuple[str, ...] | None:
    try:
        cols = {str(r[1]) for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    except sqlite3.Error:
        return None
    if not cols:
        return None
    chosen = tuple(c for c in wanted if c in cols)
    return chosen or None


def _load_lineage_bulk_caches(
    conn: sqlite3.Connection,
    keys: list[str],
    has_lineage_table: bool,
) -> dict[str, Any]:
    """Preload SQLite tables once per ``_probe_lineage`` call to avoid N+1 per-paper round-trips."""
    manifest_map: dict[str, dict[str, Any] | None] = {}
    for k, val in conn.execute("SELECT key, value FROM meta WHERE key LIKE 'manifest:%'").fetchall():
        pid = str(k).removeprefix("manifest:")
        try:
            parsed = json.loads(val)
            manifest_map[pid] = parsed if isinstance(parsed, dict) else None
        except (TypeError, ValueError):
            manifest_map[pid] = None

    vec_lineage_map: dict[str, tuple[Any, Any, Any]] = {}
    if has_lineage_table:
        try:
            for pid, ident, df, emb_id in conn.execute(
                "SELECT paper_id, identity, derived_from, embedding_identity "
                "FROM lineage WHERE layer = ?",
                (LINEAGE_LAYER_VECTOR,),
            ).fetchall():
                vec_lineage_map[str(pid)] = (ident, df, emb_id)
        except sqlite3.Error:
            vec_lineage_map = {}

    vec_meta_tables = {
        str(r[0])
        for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN "
            "('vec_fulltext_meta', 'vec_body_meta', 'vec_objects_meta')"
        ).fetchall()
    }
    has_vec_tables = bool(vec_meta_tables)
    papers_with_vec: set[str] = set()
    for tbl in vec_meta_tables:
        try:
            for (pid,) in conn.execute(f"SELECT DISTINCT paper_id FROM {tbl}").fetchall():
                papers_with_vec.add(str(pid))
        except sqlite3.OperationalError:
            pass

    unit_counts_map: dict[str, int] | None = None
    body_stats_map: dict[str, tuple[int, int]] | None = None
    object_stats_map: dict[str, tuple[int, int]] | None = None
    if len(keys) > 20:
        unit_counts_map = {}
        try:
            body_stats_map = {}
            for pid, cnt, dcnt in conn.execute(
                "SELECT paper_id, COUNT(*), COUNT(DISTINCT unit_id) FROM body_units GROUP BY paper_id"
            ).fetchall():
                s_pid = str(pid)
                c_int = int(cnt)
                body_stats_map[s_pid] = (c_int, int(dcnt))
                unit_counts_map[s_pid] = unit_counts_map.get(s_pid, 0) + c_int
        except sqlite3.OperationalError:
            body_stats_map = None
        try:
            object_stats_map = {}
            for pid, cnt, dcnt in conn.execute(
                "SELECT paper_id, COUNT(*), COUNT(DISTINCT unit_id) FROM object_units GROUP BY paper_id"
            ).fetchall():
                s_pid = str(pid)
                c_int = int(cnt)
                object_stats_map[s_pid] = (c_int, int(dcnt))
                unit_counts_map[s_pid] = unit_counts_map.get(s_pid, 0) + c_int
        except sqlite3.OperationalError:
            object_stats_map = None

    body_hash_cols = _select_hash_columns(conn, "body_units", _BODY_UNIT_HASH_COLS)
    object_hash_cols = _select_hash_columns(conn, "object_units", _OBJECT_UNIT_HASH_COLS)

    return {
        "manifest_map": manifest_map,
        "vec_lineage_map": vec_lineage_map,
        "has_vec_tables": has_vec_tables,
        "papers_with_vec": papers_with_vec,
        "unit_counts_map": unit_counts_map,
        "body_stats_map": body_stats_map,
        "object_stats_map": object_stats_map,
        "body_hash_cols": body_hash_cols,
        "object_hash_cols": object_hash_cols,
        "body_units_map": None,
        "object_units_map": None,
    }


def _probe_lineage(
    vault: Path,
    *,
    requested_keys: Collection[str] | None = None,
    include_library: bool = True,
) -> dict[str, Any]:
    """Build the lineage read model for all or an explicit paper scope.

    Catches ``sqlite3.DatabaseError`` on a corrupt ``paperforge.db`` and
    quarantines + rebuilds cleanly via ``build_from_index`` instead of
    propagating an unhandled traceback.
    """
    try:
        return _probe_lineage_once(
            vault, requested_keys=requested_keys, include_library=include_library
        )
    except sqlite3.DatabaseError as exc:
        logger.warning(
            "Corrupt paperforge.db detected during lineage probe (%s); quarantining and rebuilding",
            exc,
        )
        try:
            from paperforge.memory.builder import build_from_index

            build_from_index(vault)
            return _probe_lineage_once(
                vault, requested_keys=requested_keys, include_library=include_library
            )
        except Exception as rebuild_exc:  # noqa: BLE001
            return {
                "schema_version": 2,
                "module": "lineage",
                "capability_state": "unavailable",
                "reason": {
                    "code": "lineage.db_corrupt",
                    "text": (
                        f"Memory database is corrupt ({exc}); automatic rebuild failed ({rebuild_exc}). "
                        "Run `paperforge memory build` to recover."
                    ),
                },
                "updated_at": datetime.now(timezone.utc).isoformat(),
                "papers": {},
            }


def _probe_lineage_once(
    vault: Path,
    *,
    requested_keys: Collection[str] | None = None,
    include_library: bool = True,
) -> dict[str, Any]:
    """Single attempt at building the lineage read model."""
    from paperforge.config import paperforge_paths

    paths = paperforge_paths(vault)
    db_path = paths["paperforge"] / "indexes" / "paperforge.db"
    ocr_root = paths.get("ocr")

    if not db_path.exists():
        return {
            "schema_version": 2,
            "module": "lineage",
            "capability_state": "unknown",
            "reason": {
                "code": "lineage.db_missing",
                "text": "Memory database not found — lineage is unobservable",
            },
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "papers": {},
        }

    authority_keys = _paper_keys(vault, db_path)
    if requested_keys is None:
        keys = authority_keys
    else:
        authority = set(authority_keys)
        keys = [
            key for key in dict.fromkeys(str(key) for key in requested_keys)
            if key in authority
        ]
    canonical_pdfs = _canonical_pdf_map(vault, keys, zotero_dir=paths.get("zotero_dir"))

    papers: dict[str, dict[str, str]] = {}
    identities: dict[str, dict[str, str | None]] = {}
    summary = {"current": 0, "stale": 0, "missing": 0, "unknown": 0}

    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row  # P1-D: dict(row) must work for integrity judging
    try:
        has_lineage_table = (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='lineage'"
            ).fetchone()
            is not None
        )
        embedding_identity = _current_embedding_identity(conn, vault)
        bulk = _load_lineage_bulk_caches(conn, keys, has_lineage_table)
        no_pdf_keys = _no_pdf_keys_map(vault, keys, conn=conn)
        manifest_map = bulk["manifest_map"]
        vec_lineage_map = bulk["vec_lineage_map"]
        has_vec_tables = bulk["has_vec_tables"]
        papers_with_vec = bulk["papers_with_vec"]
        unit_counts_map = bulk["unit_counts_map"]
        body_stats_map = bulk["body_stats_map"]
        object_stats_map = bulk["object_stats_map"]
        body_hash_cols = bulk["body_hash_cols"]
        object_hash_cols = bulk["object_hash_cols"]
        body_units_map = bulk["body_units_map"]
        object_units_map = bulk["object_units_map"]
        integrity_cache: dict[str, dict[str, str]] = {}
        from paperforge.core.stat_cache import cached_stat_verdict
        from paperforge.materialization.ocr import META_MISSING, read_meta
        from paperforge.worker.ocr_versions import OCR_PIPELINE_VERSION, expected_derived_payload

        _exp_derived = expected_derived_payload()
        _verdict_ns = (
            f"lineage_ocr_v2::{OCR_PIPELINE_VERSION}:"
            f"{_exp_derived.get('arbiter_bundle_version', '')}:"
            f"{_exp_derived.get('arbiter_backend', '')}"
        )

        for key in keys:
            # #162 corrective: each layer observes (state, identity) so the
            # NEXT layer can detect a freshly published upstream identity —
            # enum-only propagation misses the normal publish transitions.
            _ocr_dir = (ocr_root / key) if ocr_root is not None else None
            _canonical_pdf = canonical_pdfs.get(key)

            def _compute_ocr_bundle(
                _ocr_dir: Path | None = _ocr_dir,
                _canonical_pdf: Path | None = _canonical_pdf,
                _key: str = key,
            ) -> tuple[str, str | None, str | None, dict | None, bool]:
                # meta.json is read ONCE per paper for the whole observation —
                # lifecycle, detail, version, and execution all consume it.
                _raw_meta = read_meta(_ocr_dir) if _ocr_dir is not None else None
                _meta = _raw_meta if _raw_meta is not None else META_MISSING
                _ost, _oid = _probe_ocr_state(
                    _ocr_dir, canonical_pdf=_canonical_pdf, meta=_meta
                )
                _odet = (
                    None
                    if _ost == "current"
                    else _ocr_detail(_ocr_dir, canonical_pdf=_canonical_pdf, meta=_meta)
                )
                if (
                    _ost == "missing"
                    and _key in no_pdf_keys
                    and _canonical_pdf is None
                    and _odet not in ("queued", "blocked", "raw_not_file", "raw_permission")
                ):
                    _odet = "no_pdf"
                _oexec = _ocr_execution_detail(_ocr_dir, meta=_meta)
                _ovold = bool(_ocr_version_old(_ocr_dir, meta=_meta))
                return (_ost, _oid, _odet, _oexec, _ovold)

            if _ocr_dir is not None and _canonical_pdf is not None:
                _watch_paths = (
                    _ocr_dir / "meta.json",
                    _ocr_dir / "canonical" / "blocks.raw.jsonl",
                    _ocr_dir / "structure" / "blocks.structured.jsonl",
                    _ocr_dir / "index" / "structure-tree.json",
                    _ocr_dir / "index" / "role-index.json",
                    _canonical_pdf,
                )
                _cached_bundle = cached_stat_verdict(
                    _watch_paths,
                    _verdict_ns,
                    lambda _fn=_compute_ocr_bundle: json.dumps(_fn(), separators=(",", ":")),
                )
                if _cached_bundle is not None:
                    try:
                        _parsed = json.loads(_cached_bundle)
                        if isinstance(_parsed, list) and len(_parsed) == 5:
                            (
                                ocr_state,
                                ocr_identity,
                                _ocr_detail_val,
                                _ocr_exec_val,
                                _ocr_version_old_val,
                            ) = (
                                str(_parsed[0]),
                                _parsed[1],
                                _parsed[2],
                                _parsed[3],
                                bool(_parsed[4]),
                            )
                        else:
                            (
                                ocr_state,
                                ocr_identity,
                                _ocr_detail_val,
                                _ocr_exec_val,
                                _ocr_version_old_val,
                            ) = _compute_ocr_bundle()
                    except (ValueError, TypeError):
                        (
                            ocr_state,
                            ocr_identity,
                            _ocr_detail_val,
                            _ocr_exec_val,
                            _ocr_version_old_val,
                        ) = _compute_ocr_bundle()
                else:
                    (
                        ocr_state,
                        ocr_identity,
                        _ocr_detail_val,
                        _ocr_exec_val,
                        _ocr_version_old_val,
                    ) = _compute_ocr_bundle()
            else:
                (
                    ocr_state,
                    ocr_identity,
                    _ocr_detail_val,
                    _ocr_exec_val,
                    _ocr_version_old_val,
                ) = _compute_ocr_bundle()

            retrieval_state, retrieval_identity = _probe_retrieval_state(
                conn,
                key,
                ocr_state,
                ocr_identity,
                _manifest_map=manifest_map,
                _body_units_map=body_units_map,
                _object_units_map=object_units_map,
                _body_stats_map=body_stats_map,
                _object_stats_map=object_stats_map,
                _body_hash_cols=body_hash_cols,
                _object_hash_cols=object_hash_cols,
                _integrity_cache=integrity_cache,
            )
            vector_state = _probe_vector_state(
                conn,
                key,
                retrieval_state,
                retrieval_identity,
                embedding_identity,
                has_lineage_table,
                _papers_with_vec=papers_with_vec,
                _vec_lineage_map=vec_lineage_map,
            )
            integrity_facts = (
                integrity_cache[key]
                if key in integrity_cache
                else _retrieval_integrity_facts(
                    conn,
                    key,
                    retrieval_state,
                    ocr_state,
                    retrieval_identity,
                    _manifest_map=manifest_map,
                    _body_units_map=body_units_map,
                    _object_units_map=object_units_map,
                    _body_stats_map=body_stats_map,
                    _object_stats_map=object_stats_map,
                    _body_hash_cols=body_hash_cols,
                    _object_hash_cols=object_hash_cols,
                )
            )
            state = {
                "ocr": ocr_state,
                "retrieval": retrieval_state,
                "vector": vector_state,
                # Fine-grained WHY for each layer — the state machine keeps
                # the detail so next-step decisions and UI can distinguish
                # not_started / ran_but_empty / tree_missing / tree_empty.
                "details": {
                    "ocr": _ocr_detail_val,
                    "ocr_execution": _ocr_exec_val,
                    "retrieval": (
                        "manifest_missing"
                        if retrieval_state in ("missing", "incomplete")
                        and ocr_state == "current"
                        else None
                    ),
                    "vector": (
                        None
                        if vector_state == "current"
                        else _vector_detail(
                            conn,
                            key,
                            retrieval_state,
                            _has_vec_tables=has_vec_tables,
                            _papers_with_vec=papers_with_vec,
                            _unit_counts_map=unit_counts_map,
                        )
                    ),
                    "render_consistency": _render_consistency_detail(_ocr_dir),
                    "render_reconciliation": _render_reconciliation_detail(_ocr_dir),
                },
                # P1-D: orthogonal facts per carrier — snapshot integrity,
                # policy currency, lineage trust (ADR-0002 §6).  A verified
                # old snapshot is NOT corrupt.
                "integrity": integrity_facts,
                # Flags are non-failure facts (ADR-0002): a pipeline version
                # difference is not a materialization defect.
                "flags": {
                    "version_old": _ocr_version_old_val,
                },
            }
            papers[key] = state
            for layer_state in (ocr_state, retrieval_state, vector_state):
                summary[layer_state] = summary.get(layer_state, 0) + 1
            # Internal digest material for reconcile's W2 gate (#166): the
            # identities that DROVE each facet state, so a stale caused by
            # R1 is distinguishable from one caused by R2.  Sibling of
            # ``papers`` (public read model schema untouched).
            identities[key] = {
                "ocr": ocr_identity,
                "retrieval": retrieval_identity,
                "vector": vec_lineage_map[key][0] if key in vec_lineage_map else None,
            }
        if include_library:
            _residuals = _detect_residuals(vault)
            _orphan = _orphans_from_residuals(_residuals)
    finally:
        conn.close()

    payload = {
        "schema_version": 2,
        "module": "lineage",
        "capability_state": "ok",
        "reason": None,
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "papers": papers,
        "identities": identities,
        "summary": summary,
    }
    if include_library:
        # Library-level residual state — a paper absent from Zotero but
        # present in ANY carrier (workspace / full-text index / vectors /
        # OCR).  Part of the SAME state machine: reconcile turns it into a
        # single library.prune intent (one pass clears every carrier) and
        # the frontend pops the modal once (0→N) showing what is left.
        payload["residuals"] = _residuals
        # Legacy workspace-only view, kept for compatibility.
        payload["orphan"] = _orphan
    else:
        payload["scope"] = {
            "kind": "papers",
            "keys": list(dict.fromkeys(str(key) for key in requested_keys or ())),
        }
    return payload


def probe_lineage(vault: Path) -> dict[str, Any]:
    """Full-library lineage observation, including residual carriers."""
    from paperforge.core.stat_cache import batch_stat_cache

    with batch_stat_cache():
        return _probe_lineage(vault)


def observe_lineage_papers(
    vault: Path, keys: Collection[str]
) -> dict[str, Any]:
    """Observe only requested canonical papers.

    This is the scoped read model for per-paper actions.  It never performs
    library residual/orphan scans and never returns library-level facts.
    Unknown keys are absent from ``papers`` so callers can classify them as
    ``paper.not_found`` without fabricating lineage state.
    """
    from paperforge.core.stat_cache import batch_stat_cache

    with batch_stat_cache():
        return _probe_lineage(vault, requested_keys=keys, include_library=False)


def _orphans_from_residuals(res: dict[str, Any]) -> dict[str, Any]:
    """Extract legacy workspace-orphan projection from an already-computed residual report."""
    ws = [p for p in res.get("papers", []) if p.get("workspace")]
    return {
        "count": len(ws),
        "keys": [p["key"] for p in ws],
        "orphans": [{"key": p["key"], "title": p["title"]} for p in ws],
    }


def _detect_orphans(vault: Path) -> dict[str, Any]:
    """Legacy workspace-orphan view — kept for compatibility.

    Returns the workspace-carrier subset of the unified residual report
    (papers with a workspace directory but absent from Zotero)."""
    return _orphans_from_residuals(_detect_residuals(vault))

def detect_orphans(vault: Path) -> dict[str, Any]:
    """Public read-only seam for the maintenance probe — delegates to the canonical orphan view."""
    return _detect_orphans(vault)


def _detect_residuals(vault: Path) -> dict[str, Any]:
    """Unified residual detection — **Zotero is the authority**.

    A paper is residual when its key is ABSENT from Zotero but PRESENT in
    ANY carrier: workspace directory, papers table (full-text index),
    vector meta (vec_body/vec_objects/vec_fulltext), or OCR data.  Carriers
    are probed independently, so a removed paper is found even when its
    workspace directory is already gone (pure FTS/vector residuals).  The
    report is paper-level: one entry per residual paper with per-carrier
    flags — the frontend modal shows what is left, reconcile emits a single
    library.prune, and the prune clears every carrier in one pass.

    Safety (fail-closed, never a false deletion):
    - Zotero key set comes from the LIVE exports; when exports are
      unreadable we fall back to the sync-CONFIRMED missing keys (the
      orphan state file) and only inspect those — a paper we cannot prove
      is absent from Zotero is NEVER reported residual.
    - No authoritative baseline at all → report nothing.
    """
    ws_keys = _workspace_paper_keys(vault)
    db_keys = _db_paper_keys(vault)
    vec_keys = _vec_paper_keys(vault)
    ocr_keys = _ocr_paper_keys(vault)
    carrier_union = ws_keys | db_keys | vec_keys | ocr_keys

    zotero_keys = _zotero_keys_from_exports(vault)
    if zotero_keys:
        candidates = sorted(carrier_union - zotero_keys)
    else:
        confirmed_missing = _confirmed_missing_keys(vault)
        if not confirmed_missing:
            return {"count": 0, "keys": [], "papers": []}
        # Fail-closed: only keys Zotero is CONFIRMED not to have.
        candidates = sorted(carrier_union & confirmed_missing)

    papers = [
        {
            "key": k,
            "title": _residual_title(vault, k),
            "workspace": k in ws_keys,
            "fts": k in db_keys,
            "vectors": k in vec_keys,
            "ocr": k in ocr_keys,
        }
        for k in candidates
    ]
    return {
        "count": len(papers),
        "keys": [p["key"] for p in papers],
        "papers": papers,
    }


def _zotero_keys_from_exports(vault: Path) -> set[str]:
    """Authoritative Zotero key set — read from the LIVE BBT exports.

    Never derives from the index snapshot (a freshly added Zotero paper not
    yet synced would be falsely residual)."""
    try:
        from paperforge.config import paperforge_paths
        from paperforge.worker.sync import load_export_rows

        paths = paperforge_paths(vault)
        keys: set[str] = set()
        exports_dir = paths.get("exports")
        if exports_dir and exports_dir.exists():
            for export_path in sorted(exports_dir.glob("*.json")):
                for row in load_export_rows(export_path):
                    if row.get("key"):
                        keys.add(row["key"])
        return keys
    except Exception:  # noqa: BLE001 — unreadable exports = no authority
        return set()


def _confirmed_missing_keys(vault: Path) -> set[str]:
    """Keys Zotero is CONFIRMED not to have (sync's orphan state file)."""
    try:
        from paperforge.config import paperforge_paths

        paths = paperforge_paths(vault)
        state_path = paths.get("paperforge") / "indexes" / "sync-orphan-state.json"
        if state_path.exists():
            import json as _json

            data = _json.loads(state_path.read_text(encoding="utf-8"))
            return {
                o.get("key", "") for o in (data.get("orphans", []) or []) if o.get("key")
            }
    except Exception:  # noqa: BLE001
        pass
    return set()


def _workspace_paper_keys(vault: Path) -> set[str]:
    """Keys of workspace paper directories (all, not just orphans)."""
    try:
        from paperforge.config import paperforge_paths

        paths = paperforge_paths(vault)
        lit_dir = paths.get("literature")
        if not lit_dir or not lit_dir.exists():
            return set()
        keys: set[str] = set()
        for domain_dir in lit_dir.iterdir():
            if not domain_dir.is_dir():
                continue
            for entry in domain_dir.iterdir():
                if entry.is_dir() and " - " in entry.name:
                    keys.add(entry.name.split(" - ", 1)[0].strip())
        return keys
    except Exception:  # noqa: BLE001
        return set()


def _workspace_dir_for_key(vault: Path, key: str) -> Path | None:
    """Resolve a paper's workspace directory (Literature/<domain>/<key> - ...)
    for a key, or None when it does not exist.  Used by library.prune so a
    residual's workspace carrier is trashed with its real path — passing
    Path() would trip the fail-closed empty-path guard and silently skip
    every workspace delete."""
    try:
        from paperforge.config import paperforge_paths

        paths = paperforge_paths(vault)
        lit_dir = paths.get("literature")
        if not lit_dir or not lit_dir.exists():
            return None
        for domain_dir in lit_dir.iterdir():
            if not domain_dir.is_dir():
                continue
            for entry in domain_dir.iterdir():
                if entry.is_dir() and entry.name.startswith(key + " - "):
                    return entry
    except Exception:  # noqa: BLE001
        pass
    return None


workspace_dir_for_key = _workspace_dir_for_key


def _db_paper_keys(vault: Path) -> set[str]:
    try:
        from paperforge.memory.db import get_memory_db_path, open_live_reader

        db_path = get_memory_db_path(vault)
        if not db_path.exists():
            return set()
        with open_live_reader(vault, db_path) as conn:
            rows = conn.execute("SELECT zotero_key FROM papers").fetchall()
            return {r["zotero_key"] for r in rows}
    except Exception:  # noqa: BLE001
        return set()


def _vec_paper_keys(vault: Path) -> set[str]:
    try:
        from paperforge.memory.db import get_memory_db_path, open_live_reader

        db_path = get_memory_db_path(vault)
        if not db_path.exists():
            return set()
        with open_live_reader(vault, db_path) as conn:
            keys: set[str] = set()
            for table in ("vec_body_meta", "vec_objects_meta", "vec_fulltext_meta"):
                try:
                    rows = conn.execute(
                        f"SELECT DISTINCT paper_id FROM {table}"
                    ).fetchall()
                    keys.update(r["paper_id"] for r in rows)
                except Exception:  # noqa: BLE001
                    continue
            return keys
    except Exception:  # noqa: BLE001
        return set()


def _ocr_paper_keys(vault: Path) -> set[str]:
    try:
        from paperforge.config import paperforge_paths

        paths = paperforge_paths(vault)
        ocr_dir = paths.get("ocr")
        if not ocr_dir or not ocr_dir.exists():
            return set()
        return {d.name for d in ocr_dir.iterdir() if d.is_dir()}
    except Exception:  # noqa: BLE001
        return set()


def _residual_title(vault: Path, key: str) -> str:
    try:
        from paperforge.memory.db import get_memory_db_path, open_live_reader

        db_path = get_memory_db_path(vault)
        if db_path.exists():
            with open_live_reader(vault, db_path) as conn:
                row = conn.execute(
                    "SELECT title FROM papers WHERE zotero_key = ?", (key,)
                ).fetchone()
                if row and row["title"]:
                    return str(row["title"])
    except Exception:  # noqa: BLE001
        pass
    try:
        from paperforge.config import paperforge_paths

        paths = paperforge_paths(vault)
        lit_dir = paths.get("literature")
        if lit_dir and lit_dir.exists():
            for domain_dir in lit_dir.iterdir():
                if not domain_dir.is_dir():
                    continue
                for entry in domain_dir.iterdir():
                    if entry.is_dir() and entry.name.startswith(key + " - "):
                        return entry.name.split(" - ", 1)[1].strip()
    except Exception:  # noqa: BLE001
        pass
    return ""


def _paper_keys(vault: Path, db_path: Path) -> list[str]:
    """Paper universe: the canonical library index; falls back to the union
    of memory manifests and OCR dirs when the index is unavailable."""
    from paperforge.worker.asset_index import read_index

    try:
        try:
            index = read_index(vault, readonly=True)
        except TypeError:
            index = read_index(vault)
        items = index.get("items") if isinstance(index, dict) else index
        keys = [
            it.get("zotero_key", "")
            for it in items or []
            if it.get("zotero_key")
        ]
        if keys:
            return sorted(set(keys))
    except Exception:
        pass
    keys: set[str] = set()
    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    try:
        for (key,) in conn.execute(
            "SELECT key FROM meta WHERE key LIKE 'manifest:%'"
        ).fetchall():
            keys.add(key.removeprefix("manifest:"))
    finally:
        conn.close()
    # OCR-only papers (memory not built yet) are part of the universe too.
    from paperforge.config import paperforge_paths

    ocr_root = paperforge_paths(vault).get("ocr")
    if ocr_root is not None and ocr_root.exists():
        for child in ocr_root.iterdir():
            if child.is_dir():
                keys.add(child.name)
    return sorted(keys)


# ── OCR state semantics — delegated to the materialization contract ──────
# The judging functions live in paperforge/materialization/ocr.py (ADR-0002
# unified DAG).  This module keeps thin wrappers so per-paper assembly and
# the tests keep working; the hash-identity step (current vs stale) stays
# here because it depends on compute_ocr_result_hash.

def _probe_ocr_state(
    paper_dir: Path | None,
    canonical_pdf: Path | None = None,
    meta: dict | None = None,
) -> tuple[str, str | None]:
    """(state, ocr_identity) — current | stale | missing | unknown |
    incomplete | failed.

    State judging delegates to materialization.ocr.top_state; provenance
    ([2]) is checked when the chain is materialized; the hash identity
    (current vs stale) is computed here.  ``meta`` is injected by the
    caller's single per-paper read (never re-read inside)."""
    from paperforge.materialization.ocr import (
        PROVENANCE_UNKNOWN,
        provenance_state,
        top_state,
    )

    state = top_state(paper_dir, meta=meta)
    if state is not None:
        return state, None
    if paper_dir is None:
        return "missing", None
    prov = provenance_state(paper_dir, canonical_pdf, meta=meta)
    if prov is not None:
        if prov == PROVENANCE_UNKNOWN:
            return "unknown", None
        return "stale", None
    # [5] published identity vs recomputed — judged by materialization.
    from paperforge.materialization.ocr import identity_state

    istate, ihash = identity_state(paper_dir)
    if istate is None:
        return "unknown", None
    return istate, ihash


def _ocr_execution_detail(
    paper_dir: Path | None, meta: dict | None = None
) -> dict | None:
    """Provider-execution snapshot persisted in meta (the OCR subsystem is
    its writer).  Distinguishes 'never submitted' from 'submitted, provider
    processing' from 'provider rejected' at probe time WITHOUT querying the
    provider — real-time provider state belongs to `ocr status`, a
    read-only explicit command.  This is observation of the local truth,
    never a mutation.  ``meta`` is injected by the caller's single
    per-paper read (never re-read inside)."""
    if paper_dir is None or not paper_dir.exists():
        return None
    from paperforge.materialization.ocr import META_MISSING, read_meta

    if meta is META_MISSING:
        return None
    if meta is None:
        meta = read_meta(paper_dir)
    if not meta or not isinstance(meta, dict):
        return None
    status = str(meta.get("ocr_status", "") or "").strip().lower()
    if status not in ("queued", "running", "pending"):
        return None  # settled — no execution in flight
    return {
        "local_status": status,
        "submission_state": meta.get("submission_state"),
        "job_id": str(meta.get("ocr_job_id", "") or "")[:12] or None,
        "job_attempt": meta.get("job_attempt"),
        "provider_error_status": meta.get("provider_error_status"),
        "started_at": str(meta.get("ocr_started_at", "") or "") or None,
        "recovery_reason": meta.get("recovery_reason"),
    }


def _render_consistency_detail(paper_dir: Path | None) -> dict[str, Any] | None:
    """Project the existing render audit report into the unified probe.

    The audit report is the render-consistency authority.  This function only
    reads and projects its persisted state; it never recomputes render issues
    or inspects a second set of render inputs.
    """
    if paper_dir is None:
        return None
    report_path = paper_dir / "render" / "render.consistency.json"
    relative_path = "render/render.consistency.json"
    if not report_path.is_file():
        return {
            "state": "NOT_RUN",
            "report_path": relative_path,
            "issues_found": 0,
            "issues_repaired": 0,
            "issues_remaining": 0,
        }
    try:
        report = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, TypeError, ValueError):
        return {
            "state": "UNKNOWN",
            "report_path": relative_path,
            "reason": "render_consistency_report_unreadable",
        }
    summary = report.get("summary")
    summary = summary if isinstance(summary, dict) else {}
    state = report.get("state")
    if state not in {"NOT_RUN", "CLEAN", "REPAIRED", "DEGRADED", "FAILED", "UNKNOWN"}:
        state = "UNKNOWN"
    return {
        "state": state,
        "report_path": relative_path,
        "audit_algorithm_version": report.get("audit_algorithm_version"),
        "render_consistency_schema_version": report.get("render_consistency_schema_version"),
        "input_snapshot": report.get("input_snapshot"),
        "summary": summary,
        "materialization_provenance": report.get("materialization_provenance"),
    }
def _render_reconciliation_detail(paper_dir: Path | None) -> dict[str, Any] | None:
    """Project the persisted reconciliation proposal report."""
    if paper_dir is None:
        return None
    report_path = paper_dir / "render" / "reconciliation.proposals.json"
    relative_path = "render/reconciliation.proposals.json"
    if not report_path.is_file():
        return {
            "state": "NOT_RUN",
            "report_path": relative_path,
            "summary": {
                "exact_repairs": 0,
                "proposals": 0,
                "blocked": 0,
            },
            "content_unverified": [],
        }
    try:
        report = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, TypeError, ValueError):
        return {
            "state": "UNKNOWN",
            "report_path": relative_path,
            "reason": "reconciliation_report_unreadable",
        }
    if not isinstance(report, dict):
        return {
            "state": "UNKNOWN",
            "report_path": relative_path,
            "reason": "reconciliation_report_not_object",
        }
    summary = report.get("summary")
    summary = summary if isinstance(summary, dict) else {}
    content_unverified = report.get("content_unverified")
    content_unverified = content_unverified if isinstance(content_unverified, list) else []
    if content_unverified:
        state = "BLOCKED"
    elif summary.get("exact_repairs", 0):
        state = "READY"
    elif summary.get("proposals", 0):
        state = "PROPOSAL_ONLY"
    elif summary.get("blocked", 0):
        state = "BLOCKED"
    else:
        state = "CLEAN"
    return {
        "state": state,
        "report_path": relative_path,
        "schema_version": report.get("schema_version"),
        "algorithm_version": report.get("algorithm_version"),
        "input_snapshot": report.get("input_snapshot"),
        "summary": summary,
        "content_unverified": content_unverified,
    }


def _ocr_detail(
    paper_dir: Path | None,
    canonical_pdf: Path | None = None,
    meta: dict | None = None,
) -> str | None:
    """Fine-grained WHY for the ocr state — one namespace, each value one
    meaning (see materialization/ocr.py constants).  ``meta`` is injected
    by the caller's single per-paper read (never re-read inside)."""
    from paperforge.materialization.ocr import detail

    return detail(paper_dir, canonical_pdf, meta=meta)


def _ocr_version_old(paper_dir: Path | None, meta: dict | None = None) -> bool:
    """Non-failure flag: the paper was produced by an older OCR pipeline
    version than current.  Not a materialization defect (ADR-0002).
    ``meta`` is injected by the caller's single per-paper read."""
    if paper_dir is None:
        return False
    from paperforge.materialization.ocr import is_old_pipeline

    return is_old_pipeline(paper_dir, meta=meta)


def _resolve_canonical_pdf(vault: Path, paper_dir: Path | None) -> Path | None:
    """Resolve the CANONICAL main PDF for provenance checking ([2b]).

    Authority = the current canonical library (formal-library.json main
    pdf_path) — NEVER meta.source_pdf, which is only a HISTORICAL locator
    and cannot prove the OCR's own claim (P0-B corrective: verifying OCR
    with OCR's own meta is fail-open).  The path is a LOCATOR; identity is
    the fingerprint bytes (ADR-0002 §5 #1)."""
    if paper_dir is None:
        return None
    key = paper_dir.name
    try:

        from paperforge.worker.asset_index import read_index

        try:
            envelope = read_index(vault, readonly=True)
        except TypeError:
            envelope = read_index(vault)
        items = envelope.get("items") if isinstance(envelope, dict) else (envelope or [])
        hit = next((i for i in items or [] if i.get("zotero_key") == key), None)
        if not hit:
            return None
        pdf = str(hit.get("pdf_path", "") or "")
        if not pdf:
            return None
        # 2026-08-16: route through the shared locator resolver (wikilink /
        # vault-relative / storage: / storage-KEY-dir fallback). The path is
        # a LOCATOR; identity is the fingerprint bytes (ADR-0002 §5 #1) —
        # a renamed/restore-shuffled filename must not break provenance.
        from paperforge.pdf_resolver import resolve_pdf_path

        resolved = resolve_pdf_path(pdf, True, vault)
        if resolved:
            return Path(resolved)
        return None
    except Exception:  # noqa: BLE001 — unreadable index → no evidence
        return None


def _retrieval_integrity_facts(
    conn: sqlite3.Connection,
    key: str,
    retrieval_state: str,
    ocr_state: str,
    retrieval_identity: str | None = None,
    *,
    _manifest_map: dict[str, dict[str, Any] | None] | None = None,
    _body_units_map: dict[str, list[dict[str, Any]]] | None = None,
    _object_units_map: dict[str, list[dict[str, Any]]] | None = None,
    _body_stats_map: dict[str, tuple[int, int]] | None = None,
    _object_stats_map: dict[str, tuple[int, int]] | None = None,
    _body_hash_cols: tuple[str, ...] | None = None,
    _object_hash_cols: tuple[str, ...] | None = None,
) -> dict[str, str]:
    """P1-D orthogonal retrieval facts: snapshot integrity, policy
    currency, lineage trust — independent of the flat current/stale state.

    Uses lightweight SQLite aggregate count checks first and streams only the
    targeted hash columns for a single paper when manifest counts match
    (O(1 paper) peak RAM; never loads full-vault unit tables into memory).
    """
    from paperforge.materialization.retrieval import (
        SNAPSHOT_ABSENT,
        SNAPSHOT_CORRUPT,
        SNAPSHOT_UNKNOWN,
        lineage_trust,
        policy_currency,
        snapshot_integrity,
    )

    facts: dict[str, str] = {
        "snapshot_integrity": "unknown",
        "policy_currency": "unknown",
        "lineage_trust": "unverified",
    }
    if ocr_state not in ("current",):
        return facts  # upstream not current — integrity of an old carrier
        # is still worth reporting, but the caller gates on OCR currency.
    if _manifest_map is not None:
        manifest = _manifest_map.get(key)
    else:
        row = conn.execute(
            "SELECT value FROM meta WHERE key = ?", (f"manifest:{key}",)
        ).fetchone()
        manifest = None
        if row:
            try:
                manifest = json.loads(row[0])
            except (TypeError, ValueError):
                manifest = None

    facts["policy_currency"] = policy_currency(manifest)
    facts["lineage_trust"] = lineage_trust(manifest, retrieval_identity)

    if manifest is None:
        facts["snapshot_integrity"] = SNAPSHOT_ABSENT
        return facts

    try:
        exp_body = int(manifest.get("body_unit_count", 0) or 0)
        exp_obj = int(manifest.get("object_unit_count", 0) or 0)
        man_body_hash = str(manifest.get("body_units_hash", "") or "")
        man_obj_hash = str(manifest.get("object_units_hash", "") or "")
    except (TypeError, ValueError):
        facts["snapshot_integrity"] = SNAPSHOT_UNKNOWN
        return facts

    if not man_body_hash and not man_obj_hash:
        facts["snapshot_integrity"] = SNAPSHOT_UNKNOWN
        return facts

    # Fast SQLite aggregate pre-check: reject count or duplicate-unit_id mismatches
    # without fetching any unit text into Python RAM.
    try:
        if _body_units_map is not None:
            body_units: list[dict[str, Any]] | None = _body_units_map.get(key, [])
            body_count = len(body_units)
            body_distinct = len({u.get("unit_id", "") for u in body_units})
        else:
            body_units = None
            if _body_stats_map is not None:
                body_count, body_distinct = _body_stats_map.get(key, (0, 0))
            else:
                r = conn.execute(
                    "SELECT COUNT(*), COUNT(DISTINCT unit_id) FROM body_units WHERE paper_id = ?",
                    (key,),
                ).fetchone()
                body_count = int(r[0]) if r else 0
                body_distinct = int(r[1]) if r else 0

        if _object_units_map is not None:
            object_units: list[dict[str, Any]] | None = _object_units_map.get(key, [])
            object_count = len(object_units)
            object_distinct = len({u.get("unit_id", "") for u in object_units})
        else:
            object_units = None
            if _object_stats_map is not None:
                object_count, object_distinct = _object_stats_map.get(key, (0, 0))
            else:
                r = conn.execute(
                    "SELECT COUNT(*), COUNT(DISTINCT unit_id) FROM object_units WHERE paper_id = ?",
                    (key,),
                ).fetchone()
                object_count = int(r[0]) if r else 0
                object_distinct = int(r[1]) if r else 0
    except Exception:  # noqa: BLE001
        facts["snapshot_integrity"] = snapshot_integrity(
            manifest, None, None, body_count=-1, object_count=-1
        )
        return facts

    if (
        body_count != exp_body
        or object_count != exp_obj
        or (man_body_hash and body_distinct != body_count)
        or (man_obj_hash and object_distinct != object_count)
    ):
        facts["snapshot_integrity"] = SNAPSHOT_CORRUPT
        return facts

    # Counts & uniqueness match: load ONLY the targeted hash columns for THIS paper.
    try:
        if body_units is None and man_body_hash:
            if body_count == 0:
                body_units = []
            else:
                cols = _body_hash_cols or _select_hash_columns(conn, "body_units", _BODY_UNIT_HASH_COLS)
                col_sql = ", ".join(cols) if cols else "*"
                body_units = [
                    dict(r)
                    for r in conn.execute(
                        f"SELECT {col_sql} FROM body_units WHERE paper_id = ?",
                        (key,),
                    )
                ]
        if object_units is None and man_obj_hash:
            if object_count == 0:
                object_units = []
            else:
                cols = _object_hash_cols or _select_hash_columns(conn, "object_units", _OBJECT_UNIT_HASH_COLS)
                col_sql = ", ".join(cols) if cols else "*"
                object_units = [
                    dict(r)
                    for r in conn.execute(
                        f"SELECT {col_sql} FROM object_units WHERE paper_id = ?",
                        (key,),
                    )
                ]
    except Exception:  # noqa: BLE001
        body_units = None
        object_units = None
        body_count = object_count = -1

    facts["snapshot_integrity"] = snapshot_integrity(
        manifest,
        body_units,
        object_units,
        body_count=body_count,
        object_count=object_count,
    )
    return facts


def _probe_retrieval_state(
    conn: sqlite3.Connection,
    key: str,
    ocr_state: str,
    current_ocr_identity: str | None,
    *,
    _manifest_map: dict[str, dict[str, Any] | None] | None = None,
    _body_units_map: dict[str, list[dict[str, Any]]] | None = None,
    _object_units_map: dict[str, list[dict[str, Any]]] | None = None,
    _body_stats_map: dict[str, tuple[int, int]] | None = None,
    _object_stats_map: dict[str, tuple[int, int]] | None = None,
    _body_hash_cols: tuple[str, ...] | None = None,
    _object_hash_cols: tuple[str, ...] | None = None,
    _integrity_cache: dict[str, dict[str, str]] | None = None,
) -> tuple[str, str | None]:
    """(state, current_retrieval_identity) — current | stale | missing | unknown.

    The manifest is current only when ALL of:
      - it embeds the CURRENT published OCR identity (a normal OCR publish
        makes the old retrieval stale, #162 corrective P0-1);
      - it was built under the CURRENT retrieval policy (a policy bump is a
        global desired-state change, #159 §2.1);
      - its stored identity equals its own recomputed identity.
    """
    if ocr_state == "missing":
        return "missing", None
    if ocr_state == "incomplete":
        # Structure tree absent/empty → the derived materialization cannot
        # exist; report incomplete (distinct from quality), never stale.
        return "incomplete", None
    if ocr_state == "unknown":
        return "unknown", None
    if ocr_state == "stale":
        # Artifacts changed since the last publish — the published identity
        # is no longer materialized; the retrieval built on it is stale too.
        return "stale", None
    if _manifest_map is not None:
        if key not in _manifest_map:
            return "missing", None
        manifest = _manifest_map.get(key)
        if manifest is None:
            return "unknown", None
    else:
        row = conn.execute(
            "SELECT value FROM meta WHERE key = ?", (f"manifest:{key}",)
        ).fetchone()
        if not row:
            return "missing", None
        try:
            manifest = json.loads(row[0])
        except (TypeError, ValueError):
            return "unknown", None
    stored = manifest.get("retrieval_identity")
    recomputed = retrieval_identity_from_manifest(manifest)
    if not stored or not recomputed:
        # Legacy manifest without a retrieval identity → unknown, never stale.
        return "unknown", None
    if manifest.get("ocr_result_hash") != current_ocr_identity:
        # Fresh OCR identity published since this manifest was built.
        return "stale", None
    from paperforge.retrieval.manifest import RETRIEVAL_POLICY_VERSION

    if manifest.get("retrieval_policy_version") != RETRIEVAL_POLICY_VERSION:
        # Global retrieval policy moved; this manifest predates it.
        # Carry the manifest's own recomputed identity as the CAUSE
        # fingerprint: a stale caused by R1 vs one caused by R2 must be
        # distinguishable in reconcile's W2 digest material (#166).
        return "stale", recomputed
    if stored != recomputed:
        return "stale", None
    # Identity agreement is necessary but not sufficient: the carrier can
    # be mutated after publication.  A corrupt snapshot is actionable stale;
    # an unverifiable one fails closed as unknown.
    facts = _retrieval_integrity_facts(
        conn,
        key,
        "current",
        ocr_state,
        recomputed,
        _manifest_map=_manifest_map,
        _body_units_map=_body_units_map,
        _object_units_map=_object_units_map,
        _body_stats_map=_body_stats_map,
        _object_stats_map=_object_stats_map,
        _body_hash_cols=_body_hash_cols,
        _object_hash_cols=_object_hash_cols,
    )
    if _integrity_cache is not None:
        _integrity_cache[key] = facts
    integrity = facts["snapshot_integrity"]
    if integrity == "corrupt":
        return "stale", recomputed
    if integrity != "verified":
        return "unknown", None
    return "current", recomputed


def _vec_dimension_from_ddl(conn: sqlite3.Connection) -> int | None:
    """Vector dimension from the vec0 table's own DDL — the substrate's
    self-declaration, authoritative and never external.  Reads any vec
    table; they all share the dimension."""
    try:
        row = conn.execute(
            "SELECT sql FROM sqlite_master "
            "WHERE type = 'table' AND name = 'vec_body'"
        ).fetchone()
    except sqlite3.OperationalError:
        return None
    if not row or not row[0]:
        return None
    m = re.search(r"float\[(\d+)\]", row[0])
    return int(m.group(1)) if m else None


def _current_embedding_identity(
    conn: sqlite3.Connection, vault: Path
) -> str | None:
    """The embedding identity the live substrate currently serves, from
    config (endpoint/model) + the substrate's declared dimension.

    DAG principle: the dimension comes from the vec0 DDL (the artifact's own
    declaration), not from build_state — external keys must never gate the
    identity chain.  build_state.vector_dimension is a legacy fallback only.
    None when unobservable."""
    from paperforge.embedding._config import (
        get_api_model,
        get_effective_api_base_url,
    )

    endpoint = get_effective_api_base_url(vault)
    model = get_api_model(vault)
    dimension = _vec_dimension_from_ddl(conn)
    if not dimension:
        # Legacy fallback: published build state still carries the dim.
        row = conn.execute(
            "SELECT value FROM build_state WHERE key = 'vector_dimension'"
        ).fetchone()
        if row:
            with contextlib.suppress(TypeError, ValueError):
                dimension = json.loads(row[0])
    if not dimension:
        return None
    return compute_embedding_identity(
        endpoint=endpoint, model=model, dimension=int(dimension)
    )


def _vector_detail(
    conn: sqlite3.Connection,
    key: str,
    retrieval_state: str,
    *,
    _has_vec_tables: bool | None = None,
    _papers_with_vec: set[str] | None = None,
    _unit_counts_map: dict[str, int] | None = None,
) -> str | None:
    """Why a paper has no usable vectors (owner: vector 'missing' conflates
    distinct semantics — never built / no indexable content / not yet
    embedded).  Layer detail only; the top-level enum stays
    current/stale/missing/unknown."""
    if _has_vec_tables is not None:
        has_vec_tables = _has_vec_tables
    else:
        try:
            rows = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name IN "
                "('vec_fulltext_meta', 'vec_body_meta', 'vec_objects_meta')"
            ).fetchall()
            has_vec_tables = bool(rows)
        except sqlite3.OperationalError:
            has_vec_tables = False
    if not has_vec_tables:
        return "vector_never_built"  # substrate absent — full embed.build
    if _papers_with_vec is not None:
        has_vectors = key in _papers_with_vec
    else:
        has_vectors = (
            conn.execute(
                "SELECT 1 FROM vec_fulltext_meta WHERE paper_id = ? "
                "UNION SELECT 1 FROM vec_body_meta WHERE paper_id = ? "
                "UNION SELECT 1 FROM vec_objects_meta WHERE paper_id = ? "
                "LIMIT 1",
                (key, key, key),
            ).fetchone()
            is not None
        )
    if has_vectors:
        return None  # top-level current/stale/unknown already explains it
    # No vectors — distinguish no-content (legal terminal) from
    # not-yet-embedded (actionable).
    if _unit_counts_map is not None:
        units = int(_unit_counts_map.get(key, 0))
    else:
        try:
            units = conn.execute(
                "SELECT (SELECT COUNT(*) FROM body_units WHERE paper_id=?) "
                "+ (SELECT COUNT(*) FROM object_units WHERE paper_id=?)",
                (key, key),
            ).fetchone()[0]
        except sqlite3.OperationalError:
            units = 0
    if units == 0:
        return "vector_no_content"  # pure image/table PDF — cannot embed
    return "vector_not_embedded"  # has content, needs embed.resume


def _probe_vector_state(
    conn: sqlite3.Connection,
    key: str,
    retrieval_state: str,
    current_retrieval_identity: str | None,
    embedding_identity: str | None,
    has_lineage_table: bool,
    *,
    _papers_with_vec: set[str] | None = None,
    _vec_lineage_map: dict[str, tuple[Any, Any, Any]] | None = None,
) -> str:
    """Vector: current | stale | missing | unknown."""
    if _papers_with_vec is not None:
        has_vectors = key in _papers_with_vec
    else:
        try:
            has_vectors = (
                conn.execute(
                    "SELECT 1 FROM vec_fulltext_meta WHERE paper_id = ? "
                    "UNION SELECT 1 FROM vec_body_meta WHERE paper_id = ? "
                    "UNION SELECT 1 FROM vec_objects_meta WHERE paper_id = ? "
                    "LIMIT 1",
                    (key, key, key),
                ).fetchone()
                is not None
            )
        except sqlite3.OperationalError:
            # No vec tables yet (DB exists, vectors never built) → missing.
            return "missing"
    if not has_vectors:
        return "missing"
    if not has_lineage_table:
        return "unknown"
    if retrieval_state == "incomplete":
        # The paper is an incomplete OCR product (missing/empty structure
        # tree): any vectors that exist are part of that incomplete
        # materialization — report incomplete, regardless of a lineage row.
        return "incomplete"
    if _vec_lineage_map is not None:
        row = _vec_lineage_map.get(key)
    else:
        row = conn.execute(
            "SELECT identity, derived_from, embedding_identity FROM lineage "
            "WHERE paper_id = ? AND layer = ?",
            (key, LINEAGE_LAYER_VECTOR),
        ).fetchone()
    if not row:
        # Vectors exist but no lineage row (legacy build) → unknown.
        return "unknown"
    stored_identity, derived_from, stored_embedding = row
    if derived_from == LEGACY_FULLTEXT_RETRIEVAL_ID:
        # Legacy full-text vectors (migrated ChromaDB, 1.5.x-era products):
        # no manifest/retrieval layer by design.  The ONLY compatibility
        # question is the embedding config: identity match means the query
        # model still matches the stored vectors (searchable, gate passes);
        # mismatch means model/config changed → stale (rebuild required —
        # a query under the new config would dimension-mismatch anyway).
        if not embedding_identity:
            return "unknown"
        if stored_embedding != embedding_identity:
            return "stale"
        return "current"
    if retrieval_state == "incomplete":
        # Derived layers cannot exist without a structure tree — the paper
        # is an incomplete OCR product; vectors (if any) are not structural.
        return "incomplete"
    if retrieval_state != "current":
        return "unknown" if retrieval_state == "unknown" else "stale"
    if not embedding_identity or not current_retrieval_identity:
        return "unknown"
    if derived_from != current_retrieval_identity:
        # A NEW retrieval identity was published since these vectors were
        # built (memory.build) — the old vectors are stale (#162 P0-2).
        return "stale"
    if stored_embedding != embedding_identity:
        # Substrate identity changed (model/endpoint/dimension) since build.
        return "stale"
    expected = compute_vector_identity(
        retrieval_identity=current_retrieval_identity,
        embedding_identity=embedding_identity,
    )
    if stored_identity != expected:
        return "stale"
    return "current"
