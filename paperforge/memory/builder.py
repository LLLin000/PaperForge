from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from paperforge.config import paperforge_paths
from paperforge.core.io import read_json, read_jsonl
from paperforge import __version__ as PF_VERSION
from paperforge.memory._columns import PAPER_COLUMNS, build_paper_row
from paperforge.memory.db import (
    check_and_heal_fts,
    get_connection,
    get_memory_db_path,
    quarantine_corrupt_db,
    rebuild_fts_indexes,
    safe_delete_body_units_fts,
)
from paperforge.memory.org_store import (
    load_org_project_paths_by_key,
    org_snapshot_path as _org_snapshot_path,
    restore_org_from_snapshot_if_empty,
)
from paperforge.memory.paper_state import ASSET_FIELDS, ALIAS_TYPES, _paper_state_hash, upsert_paper_state
from paperforge.memory.schema import (
    CURRENT_SCHEMA_VERSION,
    PAPERS_AI_TRIGGER,
    clear_fts,
    drop_all_tables,
    ensure_schema,
    get_schema_version,
    migrate_schema,
)
from paperforge.retrieval.manifest import RETRIEVAL_POLICY_VERSION, build_paper_manifest
from paperforge.retrieval.units import build_body_units, build_object_units
from paperforge.worker.asset_index import read_index
from paperforge.worker.asset_state import (
    compute_lifecycle,
    compute_maturity,
    compute_next_step,
)

logger = logging.getLogger(__name__)


def materialize_paper_entry(entry: dict) -> dict:
    """Compute derived lifecycle/maturity/next_step and return a new dict.

    All callers that compute ``paper_state_hash`` or call ``upsert_paper_state``
    MUST use this function first, so the hash covers the full materialized row.
    """
    m = dict(entry)
    m["lifecycle"] = str(compute_lifecycle(m))
    m["maturity"] = compute_maturity(m)
    m["next_step"] = str(compute_next_step(m))
    return m

def compute_hash(items: list[dict]) -> str:
    sorted_items = sorted(items, key=lambda e: e["zotero_key"])
    raw = json.dumps(sorted_items, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _resolve_vault_path(vault: Path, rel_path: str) -> Path:
    if not rel_path:
        return Path()
    p = vault / rel_path
    return p.resolve() if p.exists() else p


def _import_reading_log(conn, vault: Path, valid_keys: set[str] | None = None) -> dict:
    """Import reading-log.jsonl into reading_log table.

    Skips records whose ``paper_id`` is not in *valid_keys* (prevents FK
    failures when a paper was deleted but its reading-log JSONL survives).
    Returns ``{"imported": N, "orphaned_skipped": M}``.
    """
    from paperforge.memory.permanent import read_all_reading_notes

    notes = read_all_reading_notes(vault)
    conn.execute("DELETE FROM reading_log")
    imported = 0
    skipped = 0
    for note in notes:
        pid = note["paper_id"]
        if valid_keys is not None and pid not in valid_keys:
            skipped += 1
            continue
        conn.execute(
            """INSERT INTO reading_log (id, paper_id, project, section, excerpt, context, usage, note, tags_json, created_at, agent, verified)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                note["id"], pid,
                note.get("project", ""),
                note["section"], note["excerpt"],
                note.get("context", ""), note["usage"],
                note.get("note", ""),
                json.dumps(note.get("tags", []), ensure_ascii=False),
                note["created_at"],
                note.get("agent", ""),
                1 if note.get("verified") else 0,
            ),
        )
        imported += 1
    return {"imported": imported, "orphaned_skipped": skipped}


import_reading_log = _import_reading_log


def _import_project_log(conn, vault: Path) -> int:
    """Import project-log.jsonl into project_log table. Returns count."""
    from paperforge.memory.permanent import read_all_project_entries

    entries = read_all_project_entries(vault)
    conn.execute("DELETE FROM project_log")
    count = 0
    for entry in entries:
        conn.execute(
            """INSERT INTO project_log (id, project, date, type, title, decisions_json, detours_json, reusable_json, todos_json, related_papers_json, tags_json, created_at, agent)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                entry["id"], entry["project"],
                entry.get("date", ""), entry["type"], entry["title"],
                json.dumps(entry.get("decisions", []), ensure_ascii=False),
                json.dumps(entry.get("detours", []), ensure_ascii=False),
                json.dumps(entry.get("reusable", []), ensure_ascii=False),
                json.dumps(entry.get("todos", []), ensure_ascii=False),
                json.dumps(entry.get("related_papers", []), ensure_ascii=False),
                json.dumps(entry.get("tags", []), ensure_ascii=False),
                entry.get("created_at", ""),
                entry.get("agent", ""),
            ),
        )
        count += 1
    return count


import_project_log = _import_project_log


def _import_paper_annotations(
    conn: sqlite3.Connection,
    vault: Path,
    items: list[dict],
    valid_keys: set[str],
) -> int:
    """Ingest active annotations from each paper's ``<workspace>/annotations.jsonl``."""
    from paperforge.services.annotations_service import read_active_annotations_for_workspace

    imported = 0
    for item in items:
        pid = str(item.get("zotero_key") or "")
        if not pid or pid not in valid_keys:
            continue
        paper_root = str(item.get("paper_root") or "").rstrip("/")
        if not paper_root:
            continue
        ws_dir = vault / paper_root
        if not (ws_dir / "annotations.jsonl").exists():
            continue
        recs = read_active_annotations_for_workspace(ws_dir)
        conn.execute("DELETE FROM paper_annotations WHERE paper_id = ?", (pid,))
        for rec in recs:
            conn.execute(
                """INSERT OR REPLACE INTO paper_annotations (
                    ann_id, paper_id, page, kind, color, intent, author, lens,
                    grounding_tier, exact_text, comment, section_path, block_id,
                    figure_id, rects_json, crop_asset_rel, embed_wikilink,
                    tags_json, style_json, pdf_sha256, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    rec["ann_id"],
                    pid,
                    int(rec.get("page", 1) or 1),
                    rec.get("kind", "highlight"),
                    rec.get("color", "yellow"),
                    rec.get("intent", "general"),
                    rec.get("author", "user"),
                    rec.get("lens", ""),
                    rec.get("grounding_tier", "manual"),
                    rec.get("exact_text", ""),
                    rec.get("comment", ""),
                    rec.get("section_path", ""),
                    rec.get("block_id", ""),
                    rec.get("figure_id", ""),
                    json.dumps(rec.get("rects", [])),
                    rec.get("crop_asset_rel", ""),
                    rec.get("embed_wikilink", ""),
                    json.dumps(rec.get("tags", []), ensure_ascii=False),
                    json.dumps(rec.get("style") or {}, ensure_ascii=False),
                    rec.get("pdf_sha256", ""),
                    rec.get("created_at", ""),
                    rec.get("updated_at", ""),
                ),
            )
            imported += 1
    return imported


import_paper_annotations = _import_paper_annotations


def _import_paper_memory_cards(
    conn: sqlite3.Connection,
    vault: Path,
    items: list[dict],
    valid_keys: set[str],
) -> int:
    """Ingest workspace ``ai/memory-card.json`` facets into ``paper_memory_cards``."""
    imported = 0
    for item in items:
        pid = str(item.get("zotero_key") or "")
        if not pid or pid not in valid_keys:
            continue
        paper_root = str(item.get("paper_root") or "").rstrip("/")
        if not paper_root:
            continue
        card_path = vault / paper_root / "ai" / "memory-card.json"
        if not card_path.exists():
            continue
        try:
            payload = json.loads(card_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            continue
        facets = payload.get("facets", {})
        if isinstance(facets, list):
            facet_iter = [(f.get("facet"), f) for f in facets if isinstance(f, dict)]
        elif isinstance(facets, dict):
            facet_iter = list(facets.items())
        else:
            facet_iter = []
        conn.execute("DELETE FROM paper_memory_cards WHERE zotero_key = ?", (pid,))
        active_rows: list[tuple[str, str, int, str]] = []
        for slug, entry in facet_iter:
            if not slug or not isinstance(entry, dict):
                continue
            content = str(entry.get("content") or "").strip()
            if not content:
                continue
            rev = int(entry.get("revision") or 1)
            upd = str(entry.get("updated_at") or "")
            conn.execute(
                """INSERT OR REPLACE INTO paper_memory_cards
                   (zotero_key, facet, content, revision, updated_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (pid, str(slug), content, rev, upd),
            )
            active_rows.append((str(slug), content, rev, upd))
            imported += 1

        raw_history = payload.get("history", [])
        if isinstance(raw_history, list) and raw_history:
            conn.execute("DELETE FROM paper_memory_history WHERE zotero_key = ?", (pid,))
            for hist in raw_history:
                if not isinstance(hist, dict):
                    continue
                h_slug = str(hist.get("facet") or "").strip()
                h_content = str(hist.get("content") or "").strip()
                if not h_slug or not h_content:
                    continue
                conn.execute(
                    """INSERT INTO paper_memory_history
                       (zotero_key, facet, content, revision, created_at)
                       VALUES (?, ?, ?, ?, ?)""",
                    (
                        pid,
                        h_slug,
                        h_content,
                        int(hist.get("revision") or 1),
                        str(hist.get("created_at") or hist.get("updated_at") or ""),
                    ),
                )
        elif active_rows:
            existing_hist = conn.execute(
                "SELECT 1 FROM paper_memory_history WHERE zotero_key = ? LIMIT 1",
                (pid,),
            ).fetchone()
            if existing_hist is None:
                for h_slug, h_content, rev, upd in active_rows:
                    conn.execute(
                        """INSERT INTO paper_memory_history
                           (zotero_key, facet, content, revision, created_at)
                           VALUES (?, ?, ?, ?, ?)""",
                        (pid, h_slug, h_content, rev, upd),
                    )
    return imported


import_paper_memory_cards = _import_paper_memory_cards

def _import_correction_log(conn: sqlite3.Connection, vault: Path, valid_keys: set[str] | None = None) -> dict:
    """Import correction-log.jsonl into paper_events for FTS search.

    Skips orphans whose ``paper_id`` is not in *valid_keys*.
    Returns ``{"imported": N, "orphaned_skipped": M}``.
    """
    from paperforge.memory.permanent import read_all_corrections

    imported = 0
    skipped = 0
    for correction in read_all_corrections(vault):
        paper_id = correction.get("paper_id", "")
        if valid_keys is not None and paper_id not in valid_keys:
            skipped += 1
            continue
        payload = {
            "original_id": correction.get("original_id", ""),
            "correction": correction.get("correction", ""),
            "reason": correction.get("reason", ""),
        }
        conn.execute(
            "INSERT INTO paper_events (paper_id, event_type, payload_json) VALUES (?, 'correction_note', ?)",
            (paper_id, json.dumps(payload, ensure_ascii=False)),
        )
        imported += 1
    return {"imported": imported, "orphaned_skipped": skipped}


import_correction_log = _import_correction_log


def _hydrate_reading_log_for_keys(conn: sqlite3.Connection, vault: Path, keys: set[str]) -> int:
    """Selectively import reading log entries for the given paper keys.

    Used in the incremental path when a paper is re-added after deletion,
    to restore its reading-log history from JSONL without a full rewrite.
    """
    if not keys:
        return 0
    from paperforge.memory.permanent import read_all_reading_notes

    imported = 0
    for note in read_all_reading_notes(vault):
        pid = note.get("paper_id", "")
        if pid not in keys:
            continue
        conn.execute(
            """INSERT OR REPLACE INTO reading_log
               (id, paper_id, project, section, excerpt, context, usage, note, tags_json, created_at, agent, verified)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                note["id"], pid,
                note.get("project", ""),
                note["section"], note["excerpt"],
                note.get("context", ""), note["usage"],
                note.get("note", ""),
                json.dumps(note.get("tags", []), ensure_ascii=False),
                note["created_at"],
                note.get("agent", ""),
                1 if note.get("verified") else 0,
            ),
        )
        imported += 1
    return imported


def _diff_paper_state(conn: sqlite3.Connection, items: list[dict]) -> dict:
    """Compare per-paper state hashes → {added, changed, deleted, unchanged}.

    Exactly 2 SQL queries regardless of library size.
    """
    index_keys = {e["zotero_key"] for e in items if e.get("zotero_key")}
    db_keys = {r[0] for r in conn.execute("SELECT zotero_key FROM papers").fetchall()}

    # Single query: load all stored hashes
    stored = dict(
        conn.execute(
            "SELECT substr(key, 18), value FROM meta WHERE key LIKE 'paper_state_hash:%'"
        ).fetchall()
    )

    added: set[str] = set()
    changed: set[str] = set()
    unchanged: set[str] = set()
    for entry in items:
        key = entry.get("zotero_key", "")
        if not key:
            continue
        if key not in db_keys:
            added.add(key)
        else:
            h = _paper_state_hash(materialize_paper_entry(entry), generated_at="")
            if stored.get(key) == h:
                unchanged.add(key)
            else:
                changed.add(key)

    deleted = db_keys - index_keys
    return {"added": added, "changed": changed, "deleted": deleted, "unchanged": unchanged}


def _delete_paper(conn: sqlite3.Connection, vault: Path, key: str) -> None:
    """Delete one paper and all derived state. Same transaction, no commit/rollback.

    Deletion order respects FK constraints:
    0. Vectors (same transaction — prevents ghost retrieval results)
    1. FK-referencing leaf tables (body_units_fts, body_units, object_units,
       paper_events, reading_log, paper_aliases, paper_assets)
    2. Meta entries (manifest, paper_state_hash)
    3. Papers (last — other tables FK-reference it)

    ``reading_log`` is deleted from memory DB only; JSONL is the permanent store.
    """
    from paperforge.embedding.vectors import delete_paper_vectors_in_conn

    # 0. Vector invalidation (same transaction — P0)
    try:
        delete_paper_vectors_in_conn(conn, key)
    except Exception:
        logger.warning("Vector deletion failed for %s, deleting meta only", key, exc_info=True)
        for t in ("vec_body_meta", "vec_objects_meta", "vec_fulltext_meta"):
            conn.execute(f"DELETE FROM {t} WHERE paper_id=?", (key,))

    # 1. FK-referencing and paper-scoped tables (external-content FTS before content delete)
    fts_ok = safe_delete_body_units_fts(conn, key)
    conn.execute("DELETE FROM body_units WHERE paper_id=?", (key,))
    if not fts_ok:
        rebuild_fts_indexes(conn, ("body_units_fts",))
    conn.execute("DELETE FROM object_units WHERE paper_id=?", (key,))
    conn.execute("DELETE FROM paper_events WHERE paper_id=?", (key,))
    conn.execute("DELETE FROM reading_log WHERE paper_id=?", (key,))
    conn.execute("DELETE FROM paper_annotations WHERE paper_id=?", (key,))
    conn.execute("DELETE FROM paper_memory_cards WHERE zotero_key=?", (key,))
    conn.execute("DELETE FROM paper_memory_history WHERE zotero_key=?", (key,))
    conn.execute("DELETE FROM paper_aliases WHERE paper_id=?", (key,))
    conn.execute("DELETE FROM paper_assets WHERE paper_id=?", (key,))
    conn.execute("DELETE FROM lineage WHERE paper_id=?", (key,))
    conn.execute("DELETE FROM workspace_registry WHERE zotero_key=?", (key,))
    conn.execute("DELETE FROM ocr_catalog WHERE zotero_key=?", (key,))

    # 2. Meta entries
    conn.execute(
        "DELETE FROM meta WHERE key IN (?, ?)",
        (f"manifest:{key}", f"paper_state_hash:{key}"),
    )

    # 3. Papers last
    conn.execute("DELETE FROM papers WHERE zotero_key=?", (key,))

def build_for_keys(vault: Path, keys: list[str] | None = None, *, bump_seq: bool = True) -> dict:
    """#164/T3: build paperforge.db for canonical paper keys.

    ``keys=None`` → current whole-library build (unchanged behavior).
    ``keys`` given → a scope-faithful build: side effects are restricted to
    the requested keys (affected_keys ⊆ requested_keys).  Unknown keys raise
    ``ValueError`` — callers translate to exit 2.  A scoped request on a
    fresh/destructive DB still full-rebuilds the whole library (the DB must
    stay internally consistent); scope fidelity holds on an existing DB.

    Acquires the cross-process writer lock for the whole build (D2).
    """
    from paperforge.memory.db import WriterLock

    with WriterLock(vault):
        return _build_from_index_locked(vault, keys=keys, bump_seq=bump_seq)


def build_from_index(vault: Path) -> dict:
    """Read formal-library.json and build/rebuild paperforge.db (all keys)."""
    return build_for_keys(vault, None)


def _build_from_index_locked(vault: Path, keys: list[str] | None = None, *, bump_seq: bool = True) -> dict:
    """Build/rebuild paperforge.db (writer lock already held).

    Scheduling:
    1. Schema migration (destructive → full rebuild).
    2. Global hash unchanged → skip (fast path).
    3. Per-paper incremental: diff → delete → upsert → units.

    ``keys``: scoped build (#164/T3) — validate against canonical index keys
    (unknown → ValueError), filter items, never delete, and restrict the
    correction-event rewrite to the requested keys.
    """
    envelope = read_index(vault)
    if envelope is None:
        raise FileNotFoundError(
            "Canonical index not found. Run paperforge sync --rebuild-index."
        )
    if isinstance(envelope, list):
        items = envelope
        generated_at = ""
    else:
        items = envelope.get("items", [])
        generated_at = envelope.get("generated_at", "")
    canonical_hash = (
        compute_hash(items)
        if isinstance(items, list) and (not items or isinstance(items[0], dict))
        else ""
    )

    # ── 0. Scoped request: validate keys against the canonical index BEFORE
    #      any writable DB access — an unknown key is an invalid scope with
    #      ZERO side effects (exit 2 upstream), even on a fresh DB. ──
    if keys is not None:
        canonical_keys = {e["zotero_key"] for e in items if e.get("zotero_key")}
        unknown = sorted(set(keys) - canonical_keys)
        if unknown:
            raise ValueError(f"unknown paper keys: {unknown}")
        items = [e for e in items if e.get("zotero_key") in set(keys)]

    db_path = get_memory_db_path(vault)
    quarantined_path: Path | None = None
    if keys is None:
        quarantined_path = quarantine_corrupt_db(db_path)
        if quarantined_path is not None:
            logger.warning("Quarantined corrupt memory DB to %s before rebuild", quarantined_path)
    conn = get_connection(db_path, read_only=False)
    try:
        # ── 0. Read version BEFORE ensure_schema/migrate_schema ──────────
        stored_version = get_schema_version(conn)

        # ── 1. Schema migration ──────────────────────────────────────────
        migration_action = migrate_schema(conn, stored_version, CURRENT_SCHEMA_VERSION)
        ensure_schema(conn)
        restore_org_from_snapshot_if_empty(conn, vault)
        if migration_action in ("none", "additive"):
            check_and_heal_fts(conn)

        ocr_root = paperforge_paths(vault)["ocr"]

        # ── 2. Fresh or destructive → full rebuild ────────────────────────
        if migration_action in ("fresh", "destructive"):
            if keys is not None:
                # A scoped request must never initialize/migrate the global
                # substrate: every paper would be materialized (violating
                # affected ⊆ requested).  #159 global-first: the substrate
                # needs a memory.build(all) intent instead.
                conn.close()
                return {
                    "global_rebuild_required": True,
                    "reason": migration_action,
                    "db_path": str(db_path),
                    "requested_keys": list(keys),
                }
            result = _full_rebuild(conn, vault, items, canonical_hash, generated_at, ocr_root)
            if quarantined_path is not None:
                result["quarantined_corrupt_db"] = str(quarantined_path)
            conn.commit()
            conn.close()
            if bump_seq:
                try:
                    from paperforge.services.state_signal import bump_state_seq

                    bump_state_seq(vault, reason="memory.build")
                except Exception as exc:  # noqa: BLE001 — best-effort UI notification signal
                    logger.debug("state_seq bump after full rebuild skipped: %s", exc)
            return result

        # ── 3. Global hash unchanged + no schema change → fast path ──────
        if migration_action == "none" and canonical_hash and db_path.exists():
            try:
                cached = conn.execute(
                    "SELECT value FROM meta WHERE key='canonical_index_hash'"
                ).fetchone()
            except Exception:
                cached = None
            if cached and cached[0] == canonical_hash:
                _incremental_units_only(conn, items, ocr_root, vault=vault, scoped=(keys is not None))
                conn.commit()
                papers_count = conn.execute("SELECT COUNT(*) FROM papers").fetchone()[0]
                conn.close()
                logger.info(
                    "Index unchanged, incremental unit update done (%s papers)", papers_count
                )
                return {"papers_indexed": papers_count, "db_path": str(db_path), "hash_match": True}

        # ── 4. Per-paper incremental ─────────────────────────────────────
        diff = _diff_paper_state(conn, items)

        # 4a. Delete removed papers — NEVER in a scoped build: every
        #     requested key is present in the index (validated in 2.5), so a
        #     scoped diff would mass-delete every non-requested paper.
        if keys is None:
            for key in diff["deleted"]:
                _delete_paper(conn, vault, key)

        # 4b. Upsert changed / added papers — per-key outcomes (#167 P0-5 /
        # T7 O1): each paper builds in its own savepoint; a failure rolls
        # back ONLY that paper and is reported in ``failed``, never aborting
        # siblings.  ``successful_keys`` = the keys actually published, the
        # follow-up chain's post-publish reconcile scope.
        now_utc = datetime.now(timezone.utc).isoformat()
        changed_count = 0
        successful_keys: list[str] = []
        failed_keys: list[str] = []
        for entry in items:
            key = entry.get("zotero_key", "")
            if not key:
                continue
            if key in diff["added"] | diff["changed"]:
                try:
                    conn.execute("SAVEPOINT pf_paper")
                    m_entry = materialize_paper_entry(entry)
                    upsert_paper_state(conn, vault=vault, entry=m_entry, generated_at=now_utc)
                    conn.execute("RELEASE pf_paper")
                    changed_count += 1
                    successful_keys.append(key)
                except Exception as exc:  # noqa: BLE001 — per-paper isolation
                    try:
                        conn.execute("ROLLBACK TO pf_paper")
                        conn.execute("RELEASE pf_paper")
                    except Exception as rb_exc:  # noqa: BLE001
                        logger.debug("savepoint rollback cleanup skipped for %s: %s", key, rb_exc)
                    failed_keys.append(key)
                    logger.warning("paper %s build failed and was rolled back: %s", key, exc)

        # 4c. Import corrections + hydrate reading log — ONLY for the
        #     actually-successful keys (#168 T7 P0-2): a failed paper's
        #     paper-owned mutations stop at its rollback boundary.
        successful_set = set(successful_keys)
        valid_keys = (
            {e["zotero_key"] for e in items if e.get("zotero_key")}
            if keys is None
            else successful_set
        )
        if keys is None:
            conn.execute("DELETE FROM paper_events WHERE event_type = 'correction_note';")
        elif valid_keys:
            placeholders = ",".join("?" for _ in valid_keys)
            conn.execute(
                "DELETE FROM paper_events WHERE event_type = 'correction_note' "
                f"AND paper_id IN ({placeholders});",
                tuple(sorted(valid_keys)),
            )
        correction_result = _import_correction_log(conn, vault, valid_keys)
        _hydrate_reading_log_for_keys(conn, vault, diff["added"])
        _import_paper_annotations(conn, vault, items, valid_keys)
        _import_paper_memory_cards(conn, vault, items, valid_keys)
        # 4d. OCR unit rebuilds (per-paper hash comparison) — ALL papers in
        #     scope EXCEPT the failed ones: units are an independent
        #     dimension from paper_state_hash (a re-OCRed paper can have
        #     unchanged metadata but a changed OCR hash; _incremental_units_only
        #     compares manifest vs current OCR hash and decides itself).
        _units_items = (
            items
            if keys is None
            else [e for e in items if e.get("zotero_key") not in failed_keys]
        )
        _incremental_units_only(conn, _units_items, ocr_root, vault=vault, scoped=(keys is not None))

        # 4e. Advance the global canonical hash LAST — ALL-SCOPE builds only,
        #     and NEVER on partial failure (#168 T7 P0-2): a full build with
        #     failed papers must not publish the newest hash, or the next
        #     build's fast path would permanently hide the failure.
        if keys is None and not failed_keys:
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                ("canonical_index_hash", canonical_hash),
            )
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                ("canonical_index_generated_at", generated_at),
            )
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                ("last_full_build_at", now_utc),
            )

        logger.info(
            "Index built: %d changed, %d deleted, %d corrections (orphans: %d)",
            changed_count,
            len(diff["deleted"]),
            correction_result.get("imported", 0),
            correction_result.get("orphaned_skipped", 0),
        )
        papers_count = conn.execute("SELECT COUNT(*) FROM papers").fetchone()[0]
        conn.commit()
        conn.close()
        if bump_seq:
            try:
                from paperforge.services.state_signal import bump_state_seq

                bump_state_seq(vault, reason="memory.build", changed_keys=successful_keys)
            except Exception as exc:  # noqa: BLE001 — best-effort UI notification signal
                logger.debug("state_seq bump after incremental build skipped: %s", exc)
        return {
            "papers_indexed": papers_count,
            "db_path": str(db_path),
            "hash_match": False,
            "changed": list(diff["changed"]),
            "added": list(diff["added"]),
            # Scoped builds never delete; the diff would report every
            # non-requested key as deleted against the filtered item set.
            "deleted": [] if keys is not None else list(diff["deleted"]),
            # T7 O1: per-key outcomes — successful_keys drives the chain's
            # post-publish reconcile scope; failed papers stay untouched.
            "successful_keys": successful_keys,
            "failed": failed_keys,
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _full_rebuild(
    conn: sqlite3.Connection,
    vault: Path,
    items: list[dict],
    canonical_hash: str,
    generated_at: str,
    ocr_root: Path,
) -> dict:
    """Full rebuild: DELETE all tables, re-INSERT everything.

    Only used for destructive schema migrations. Seeds per-paper hashes
    so subsequent builds use the incremental path.
    """
    logger.info("Starting full rebuild")
    ensure_schema(conn)
    conn.execute("PRAGMA foreign_keys=OFF;")
    conn.execute("DELETE FROM paper_events;")
    conn.execute("DELETE FROM reading_log;")
    conn.execute("DELETE FROM paper_annotations;")
    conn.execute("DELETE FROM project_log;")
    conn.execute("DELETE FROM paper_aliases;")
    conn.execute("DELETE FROM paper_assets;")
    conn.execute("DELETE FROM papers;")
    conn.execute("DELETE FROM body_units;")
    conn.execute("DELETE FROM object_units;")
    # Clean residual per-paper meta entries
    conn.execute("DELETE FROM meta WHERE key LIKE 'paper_state_hash:%' OR key LIKE 'manifest:%'")
    conn.execute("PRAGMA foreign_keys=ON;")

    clear_fts(conn)
    conn.execute("DROP TRIGGER IF EXISTS papers_ai")

    now_utc = datetime.now(timezone.utc).isoformat()
    paper_rows: list[dict] = []
    asset_rows: list[tuple] = []
    alias_rows: list[tuple] = []
    all_hashes: list[tuple[str, str]] = []

    cols = ", ".join(PAPER_COLUMNS)
    placeholders = ", ".join([f":{c}" for c in PAPER_COLUMNS])
    paper_sql = f"INSERT OR REPLACE INTO papers ({cols}) VALUES ({placeholders})"

    from paperforge.memory.paper_state import resolve_effective_note_relpath

    for entry in items:
        zotero_key = entry.get("zotero_key", "")
        if not zotero_key:
            continue
        entry = materialize_paper_entry(entry)
        all_hashes.append((f"paper_state_hash:{zotero_key}", _paper_state_hash(entry, "")))
        row_entry = dict(entry)
        resolved_note = resolve_effective_note_relpath(vault, row_entry)
        if resolved_note:
            row_entry["note_path"] = resolved_note
            if not row_entry.get("main_note_path"):
                row_entry["main_note_path"] = resolved_note
        paper_rows.append(build_paper_row(row_entry, now_utc))
        for asset_type, entry_field in ASSET_FIELDS:
            path_val = row_entry.get(entry_field, "")
            if not path_val:
                continue
            rel_path = str(path_val).replace("\\", "/")
            abs_path = _resolve_vault_path(vault, rel_path)
            exists = 1 if abs_path.exists() else 0
            if asset_type == "deep_reading" and abs_path.exists():
                try:
                    content = abs_path.read_text(encoding="utf-8")
                    exists = 1 if "## 🔍 精读" in content else 0
                except Exception:
                    exists = 0
            asset_rows.append((zotero_key, asset_type, rel_path, exists))

        for alias_type in ALIAS_TYPES:
            raw_val = entry.get(alias_type, "")
            if not raw_val:
                continue
            raw_str = str(raw_val)
            alias_rows.append((zotero_key, raw_str, raw_str.lower().strip(), alias_type))

    conn.executemany(paper_sql, paper_rows)
    conn.executemany(
        """INSERT OR REPLACE INTO paper_assets
           (paper_id, asset_type, path, exists_on_disk)
           VALUES (?, ?, ?, ?)""",
        asset_rows,
    )
    conn.executemany(
        """INSERT OR REPLACE INTO paper_aliases
           (paper_id, alias, alias_norm, alias_type)
           VALUES (?, ?, ?, ?)""",
        alias_rows,
    )

    conn.execute(
        """INSERT INTO paper_fts(rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
           SELECT rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json
           FROM papers"""
    )
    conn.execute(PAPERS_AI_TRIGGER)

    # Import logs with orphan guard
    valid_keys = {e["zotero_key"] for e in items if e.get("zotero_key")}
    reading_result = _import_reading_log(conn, vault, valid_keys)
    project_result = _import_project_log(conn, vault)
    _import_paper_annotations(conn, vault, items, valid_keys)
    _import_paper_memory_cards(conn, vault, items, valid_keys)
    restore_org_from_snapshot_if_empty(conn, vault)
    conn.execute("DELETE FROM paper_events WHERE event_type = 'correction_note';")
    correction_result = _import_correction_log(conn, vault, valid_keys)
    conn.execute("DELETE FROM paper_events WHERE event_type != 'correction_note';")

    # Build retrieval units
    body_unit_count = 0
    object_unit_count = 0
    if ocr_root.exists():
        for entry in items:
            zotero_key = entry.get("zotero_key", "")
            if not zotero_key:
                continue
            ocr_dir = ocr_root / zotero_key
            index_root = ocr_dir / "index"
            tree_path = index_root / "structure-tree.json"
            structured_path = ocr_dir / "structure" / "blocks.structured.jsonl"
            if not tree_path.exists() or not structured_path.exists():
                continue
            tree = read_json(tree_path)
            structured_blocks = read_jsonl(structured_path)
            role_index_path = index_root / "role-index.json"
            role_index = read_json(role_index_path) if role_index_path.exists() else {}
            body_units = build_body_units(tree=tree, structured_blocks=structured_blocks)
            object_units = build_object_units(
                tree=tree, structured_blocks=structured_blocks, role_index=role_index
            )
            _upsert_body_units(conn, body_units)
            _upsert_object_units(conn, object_units)
            ocr_result_hash = _resolve_ocr_result_hash(ocr_dir)
            manifest = build_paper_manifest(
                paper_id=zotero_key,
                ocr_result_hash=ocr_result_hash,
                structure_tree_bytes=tree_path.read_bytes(),
                retrieval_policy_version=RETRIEVAL_POLICY_VERSION,
                body_units=body_units,
                object_units=object_units,
                source_paths={
                    "structured_blocks": str(structured_path),
                    "role_index": str(role_index_path),
                    "fulltext": str(ocr_dir / "fulltext.md"),
                },
            )
            _write_manifest_row(conn, manifest)
            body_unit_count += len(body_units)
            object_unit_count += len(object_units)
    if body_unit_count or object_unit_count:
        logger.info("Retrieval units built: %d body, %d object", body_unit_count, object_unit_count)

    # Seed all per-paper hashes (P0-4)
    conn.executemany(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", all_hashes
    )

    meta_upserts = [
        ("schema_version", str(CURRENT_SCHEMA_VERSION)),
        ("paperforge_version", PF_VERSION),
        ("created_at", now_utc),
        ("last_full_build_at", now_utc),
        ("canonical_index_hash", canonical_hash),
        ("canonical_index_generated_at", generated_at),
    ]
    for key, value in meta_upserts:
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", (key, value))

    return {
        "db_path": str(get_memory_db_path(vault)),
        "papers_indexed": len(paper_rows),
        "assets_indexed": len(asset_rows),
        "aliases_indexed": len(alias_rows),
        "reading_notes_imported": reading_result.get("imported", 0),
        "project_entries_imported": project_result.get("imported", 0) if isinstance(project_result, dict) else int(project_result or 0),
        "corrections_imported": correction_result.get("imported", 0),
        "schema_version": str(CURRENT_SCHEMA_VERSION),
        "body_units_built": body_unit_count,
        "object_units_built": object_unit_count,
        "hash_match": True,
    }

def _resolve_ocr_result_hash(paper_dir: Path) -> str:
    """OCR publication identity — delegated to the single source of truth
    (materialization/ocr.py [5] layer, ADR-0002).  Memory must never
    re-implement OCR hash resolution."""
    from paperforge.materialization.ocr import published_identity_hash

    return published_identity_hash(paper_dir)


def _upsert_body_units(
    conn: sqlite3.Connection,
    body_units: list[dict],
    *,
    force_fts_rebuild: bool = False,
) -> None:
    """Insert or replace body unit rows, keeping external-content FTS5 in sync."""
    if not body_units:
        return
    # Remove prior external-content FTS5 entries BEFORE INSERT OR REPLACE alters rowids
    paper_ids = list({u["paper_id"] for u in body_units})
    needs_fts_rebuild = bool(force_fts_rebuild)
    if not needs_fts_rebuild:
        for pid in paper_ids:
            if not safe_delete_body_units_fts(conn, pid):
                needs_fts_rebuild = True

    for unit in body_units:
        conn.execute(
            """INSERT OR REPLACE INTO body_units
               (unit_id, paper_id, node_id, section_path,
                section_path_json, section_level, section_title,
                unit_text, unit_kind, part_ordinal,
                page_span_json, block_span_json,
                token_estimate, indexable, veto_reason, quality_hints_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                unit["unit_id"],
                unit["paper_id"],
                unit.get("node_id", ""),
                unit["section_path"],
                unit.get("section_path_json", "[]"),
                unit.get("section_level", 0),
                unit.get("section_title", ""),
                unit["unit_text"],
                unit.get("unit_kind", "body"),
                unit.get("part_ordinal", 0),
                json.dumps(unit.get("page_span", [])),
                json.dumps(unit.get("block_span", [])),
                unit.get("token_estimate", 0),
                1 if unit.get("indexable") else 0,
                unit.get("veto_reason", ""),
                json.dumps(unit.get("quality_hints", [])),
            ),
        )
    # Refresh FTS for all body units of the affected papers
    if needs_fts_rebuild:
        rebuild_fts_indexes(conn, ("body_units_fts",))
    else:
        try:
            for pid in paper_ids:
                conn.execute(
                    """INSERT INTO body_units_fts(rowid, unit_id, paper_id, section_path, unit_text)
                       SELECT rowid, unit_id, paper_id, section_path, unit_text
                       FROM body_units WHERE paper_id = ? AND indexable = 1""",
                    (pid,),
                )
        except sqlite3.DatabaseError:
            rebuild_fts_indexes(conn, ("body_units_fts",))


def _upsert_object_units(conn: sqlite3.Connection, object_units: list[dict]) -> None:
    """Insert or replace object unit rows."""
    for unit in object_units:
        conn.execute(
            """INSERT OR REPLACE INTO object_units
               (unit_id, paper_id, node_id, section_path,
                section_path_json, object_kind, object_label,
                caption_text, nearby_body_text,
                page_span_json, block_span_json,
                token_estimate, indexable, veto_reason, quality_hints_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                unit["unit_id"],
                unit["paper_id"],
                unit.get("node_id", ""),
                unit["section_path"],
                unit.get("section_path_json", "[]"),
                unit.get("object_kind", ""),
                unit.get("object_label", ""),
                unit.get("caption_text", ""),
                unit.get("nearby_body_text", ""),
                json.dumps(unit.get("page_span", [])),
                json.dumps(unit.get("block_span", [])),
                unit.get("token_estimate", 0),
                1 if unit.get("indexable") else 0,
                unit.get("veto_reason", ""),
                json.dumps(unit.get("quality_hints", [])),
            ),
        )


def _incremental_units_only(
    conn: sqlite3.Connection,
    items: list[dict],
    ocr_root: Path,
    vault: Path | None = None,
    *,
    scoped: bool = False,
) -> None:
    """Incremental: rebuild only body/object units for papers whose OCR hash changed.

    When OCR artifacts are missing for a single/small set of papers, their units
    and vectors are invalidated. A mass-invalidation circuit breaker protects
    stored ``body_units`` and Tier-0 vectors when >=20 papers and >=50% of stored
    papers lack local OCR artifacts (e.g., partial/multi-device clone).
    """
    from paperforge.worker.ocr_hash import has_result_hash_pending

    manifest_rows = dict(
        conn.execute("SELECT substr(key, 10), value FROM meta WHERE key LIKE 'manifest:%'").fetchall()
    )
    unit_paper_ids = {
        str(r[0]) for r in conn.execute("SELECT DISTINCT paper_id FROM body_units").fetchall()
    }
    total_stored_unit_papers = max(len(unit_paper_ids), len(manifest_rows))

    missing_with_state: set[str] = set()
    for entry in items:
        key = entry.get("zotero_key", "")
        if not key:
            continue
        paper_dir = ocr_root / key
        tree_path = paper_dir / "index" / "structure-tree.json"
        blocks_path = paper_dir / "structure" / "blocks.structured.jsonl"
        if (not tree_path.exists() or not blocks_path.exists()) and not has_result_hash_pending(paper_dir):
            if key in manifest_rows or key in unit_paper_ids:
                missing_with_state.add(key)

    skip_missing_invalidation = (
        not scoped
        and len(missing_with_state) >= 20
        and len(missing_with_state) * 2 >= max(1, total_stored_unit_papers)
    )
    if skip_missing_invalidation:
        logger.warning(
            "memory.build: mass-invalidation circuit breaker tripped (%d/%d papers missing local OCR artifacts) — preserving existing body_units & Tier-0 vectors",
            len(missing_with_state),
            total_stored_unit_papers,
        )

    built_count = 0
    cleared_count = 0
    skipped_corrupt = 0
    needs_fts_rebuild = False
    for entry in items:
        key = entry.get("zotero_key", "")
        if not key:
            continue
        paper_dir = ocr_root / key
        tree_path = paper_dir / "index" / "structure-tree.json"
        blocks_path = paper_dir / "structure" / "blocks.structured.jsonl"

        # #126: a pending publication marker means rebuild is mid-flight or
        # failed — never consume half-built artifacts, never clear this
        # paper's previous published state.
        if has_result_hash_pending(paper_dir):
            continue

        if not tree_path.exists() or not blocks_path.exists():
            if key in missing_with_state and not skip_missing_invalidation:
                from paperforge.embedding.vectors import delete_paper_vectors_in_conn
                try:
                    delete_paper_vectors_in_conn(conn, key)
                except Exception:
                    for t in ("vec_body_meta", "vec_objects_meta", "vec_fulltext_meta"):
                        conn.execute(f"DELETE FROM {t} WHERE paper_id=?", (key,))
                if not safe_delete_body_units_fts(conn, key):
                    needs_fts_rebuild = True
                conn.execute("DELETE FROM body_units WHERE paper_id=?", (key,))
                conn.execute("DELETE FROM object_units WHERE paper_id=?", (key,))
                # Only delete manifest — preserve paper_state_hash (metadata layer)
                conn.execute("DELETE FROM meta WHERE key=?", (f"manifest:{key}",))
                cleared_count += 1
            continue

        current_hash = _resolve_ocr_result_hash(paper_dir)
        raw_manifest = manifest_rows.get(key)
        if raw_manifest:
            stored_manifest = json.loads(raw_manifest)
            if (stored_manifest.get("ocr_result_hash") == current_hash
                and stored_manifest.get("retrieval_policy_version") == RETRIEVAL_POLICY_VERSION):
                continue
        try:
            _rebuild_paper_units(conn, key, paper_dir, tree_path, blocks_path, vault=vault)
            built_count += 1
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            # restore-damaged artifacts (corrupt tree/blocks) must not kill
            # the whole batch: skip the paper, leave the manifest unwritten
            # so the next build retries it. Any OTHER exception still
            # propagates (rollback + caller handles — test contract).
            logger.warning("memory.build: skip %s (corrupt artifacts: %s)", key, exc)
            skipped_corrupt += 1
    if needs_fts_rebuild:
        rebuild_fts_indexes(conn, ("body_units_fts",))
    if skipped_corrupt:
        logger.info("Incremental units: %d skipped (corrupt artifacts)", skipped_corrupt)
    if built_count or cleared_count:
        logger.info("Incremental units: %d rebuilt, %d cleared (artifacts gone)", built_count, cleared_count)
    else:
        logger.info("No papers needed incremental unit rebuild")


def _invalidate_unit_vectors(
    conn: sqlite3.Connection, key: str, stale_body: list[str], stale_obj: list[str]
) -> None:
    """Delete vector rows ONLY for removed/changed units (same transaction).

    Fail-closed toward freshness: if selective deletes fail, fall back to the
    legacy paper-wide vector wipe so stale vectors are never served. Extra
    re-encoding is the cost; stale retrieval is the avoided harm.
    """
    from paperforge.embedding.vectors import delete_paper_vectors_in_conn

    from paperforge.memory.db import ensure_vec_extension

    try:
        ensure_vec_extension(conn)
        for uid in stale_body:
            try:
                rowids = [
                    r[0]
                    for r in conn.execute(
                        "SELECT rowid FROM vec_body_meta WHERE paper_id=? AND unit_id=?",
                        (key, uid),
                    ).fetchall()
                ]
            except Exception:
                raise
            for (rid,) in [(r,) for r in rowids]:
                try:
                    conn.execute('DELETE FROM "vec_body" WHERE rowid=?', (rid,))
                except sqlite3.DatabaseError as exc:
                    logger.debug("vec_body cleanup skipped for %s (rowid=%s): %s", key, rid, exc)
                conn.execute("DELETE FROM vec_body_meta WHERE rowid=?", (rid,))
        for uid in stale_obj:
            try:
                rowids = [
                    r[0]
                    for r in conn.execute(
                        "SELECT rowid FROM vec_objects_meta WHERE paper_id=? AND unit_id=?",
                        (key, uid),
                    ).fetchall()
                ]
            except Exception:
                raise
            for (rid,) in [(r,) for r in rowids]:
                try:
                    conn.execute('DELETE FROM "vec_objects" WHERE rowid=?', (rid,))
                except sqlite3.DatabaseError as exc:
                    logger.debug("vec_objects cleanup skipped for %s (rowid=%s): %s", key, rid, exc)
                conn.execute("DELETE FROM vec_objects_meta WHERE rowid=?", (rid,))
    except Exception:
        # Selective path failed (missing tables/extension) — wipe the paper's
        # vectors so nothing stale survives. Re-encode cost, never stale reads.
        try:
            delete_paper_vectors_in_conn(conn, key)
        except Exception:
            for t in ("vec_body_meta", "vec_objects_meta", "vec_fulltext_meta"):
                try:
                    conn.execute(f"DELETE FROM {t} WHERE paper_id=?", (key,))
                except sqlite3.DatabaseError as exc:
                    logger.debug("%s cleanup skipped for %s: %s", t, key, exc)

def _rebuild_paper_units(conn: sqlite3.Connection, key: str, paper_dir: Path,
                          tree_path: Path, blocks_path: Path,
                          vault: Path | None = None) -> None:
    """Delete and rebuild body + object units for a single paper.

    Vector lifecycle is owned by the embed build (per-unit reuse): this step
    invalidates ONLY vectors for removed/changed units so identical units'
    stored vectors survive for safe reuse. Unchanged units keep their rows;
    ``embed build --resume`` re-encodes just the invalidated units.
    Invalidation runs in the same transaction — a later failure rolls back
    units and vector deletes together.
    """
    # Snapshot old outbound texts BEFORE deleting units, so selective
    # invalidation can tell changed/removed units from identical ones.
    _old_body: dict[str, str] = {}
    _old_obj: dict[str, str] = {}
    if vault is not None:
        try:
            for r in conn.execute(
                "SELECT unit_id, unit_text FROM body_units WHERE paper_id=?", (key,)
            ).fetchall():
                _old_body[str(r[0])] = str(r[1] or "")
        except Exception:
            _old_body = {}
        try:
            for r in conn.execute(
                "SELECT unit_id, object_label, caption_text, nearby_body_text"
                " FROM object_units WHERE paper_id=?",
                (key,),
            ).fetchall():
                _old_obj[str(r[0])] = "\n".join(
                    x for x in [r[1] or "", r[2] or "", r[3] or ""] if x
                )
        except Exception:
            _old_obj = {}

    # FTS before body — external-content FTS5 requires matching rows during delete
    fts_ok = safe_delete_body_units_fts(conn, key)
    conn.execute("DELETE FROM body_units WHERE paper_id = ?", (key,))
    conn.execute("DELETE FROM object_units WHERE paper_id = ?", (key,))
    tree = read_json(tree_path)
    blocks = read_jsonl(blocks_path)
    role_index_path = paper_dir / "index" / "role-index.json"
    role_index = read_json(role_index_path) if role_index_path.exists() else {}
    body_units = build_body_units(tree=tree, structured_blocks=blocks)
    object_units = build_object_units(
        tree=tree, structured_blocks=blocks, role_index=role_index
    )
    if vault is not None:
        from paperforge.embedding.builder import object_outbound_text

        _new_body = {u["unit_id"]: str(u.get("unit_text", "")) for u in body_units}
        _new_obj = {u["unit_id"]: object_outbound_text(u) for u in object_units}
        _stale_body = [
            uid for uid, txt in _old_body.items() if _new_body.get(uid) != txt
        ]
        _stale_obj = [
            uid for uid, txt in _old_obj.items() if _new_obj.get(uid) != txt
        ]
        _invalidate_unit_vectors(conn, key, _stale_body, _stale_obj)
    _upsert_body_units(conn, body_units, force_fts_rebuild=not fts_ok)
    if not fts_ok and not body_units:
        rebuild_fts_indexes(conn, ("body_units_fts",))
    _upsert_object_units(conn, object_units)
    current_hash = _resolve_ocr_result_hash(paper_dir)
    manifest = build_paper_manifest(
        paper_id=key,
        ocr_result_hash=current_hash,
        structure_tree_bytes=tree_path.read_bytes(),
        retrieval_policy_version=RETRIEVAL_POLICY_VERSION,
        body_units=body_units,
        object_units=object_units,
        source_paths={
            "structured_blocks": str(blocks_path),
            "role_index": str(role_index_path),
            "fulltext": str(paper_dir / "fulltext.md"),
        },
    )
    _write_manifest_row(conn, manifest)


def _write_manifest_row(conn: sqlite3.Connection, manifest: dict) -> None:
    """Store a paper's retrieval manifest in the meta table."""
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
        (f"manifest:{manifest['paper_id']}", json.dumps(manifest)),
    )
