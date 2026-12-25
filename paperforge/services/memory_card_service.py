"""Service for faceted evolving Living Paper Memory Cards & Base table snapshots."""
from __future__ import annotations

import contextlib
import json
import os
import re
import tempfile
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from paperforge.lineage import workspace_dir_for_key
from paperforge.memory.db import WriterLock, get_connection, get_memory_db_path, open_live_reader
from paperforge.memory.schema import ensure_schema
from paperforge.services.state_signal import bump_state_seq, read_state_seq
from paperforge.worker.asset_index import read_index

FACET_LABELS: OrderedDict[str, str] = OrderedDict(
    [
        ("overview", "文章概览"),
        ("idea_logic", "研究思路与逻辑链"),
        ("methods_params", "实验技术与关键参数"),
        ("research_craft", "研究技巧与巧思"),
        ("critique_limits", "硬伤、边界与存疑"),
        ("my_connection", "课题迁移与灵感"),
    ]
)

CUSTOM_FACET_RE = re.compile(r"^[a-z0-9_]{2,32}$")
MAX_FACET_CHARS = 4000
MAX_HISTORY_ENTRIES = 100


def _read_card_history(card_path: Path) -> list[dict[str, Any]]:
    if not card_path.exists():
        return []
    try:
        data = json.loads(card_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return []
    raw_history = data.get("history", [])
    if not isinstance(raw_history, list):
        return []
    out: list[dict[str, Any]] = []
    for entry in raw_history:
        if not isinstance(entry, dict):
            continue
        facet_slug = str(entry.get("facet") or "").strip()
        content = str(entry.get("content") or "").strip()
        if not facet_slug or not content:
            continue
        out.append(
            {
                "facet": facet_slug,
                "label": str(entry.get("label") or facet_label(facet_slug)),
                "content": content,
                "revision": int(entry.get("revision") or 1),
                "created_at": str(entry.get("created_at") or entry.get("updated_at") or ""),
            }
        )
    return out


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def normalize_facet_slug(raw: str) -> str:
    slug = str(raw or "").strip().lower().replace("-", "_")
    if slug in FACET_LABELS or CUSTOM_FACET_RE.match(slug):
        return slug
    raise ValueError(
        f"Invalid facet {raw!r}; expected one of {list(FACET_LABELS)} or ^[a-z0-9_]{{2,32}}$"
    )


def facet_label(slug: str) -> str:
    return FACET_LABELS.get(slug, slug)


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    from paperforge.core.io import write_json_atomic

    write_json_atomic(path, payload)


def _resolve_workspace_optional(vault: Path, paper_key: str) -> tuple[dict[str, Any], Path | None]:
    vault_root = Path(vault).expanduser().resolve()
    idx = read_index(vault_root)
    items = idx.get("items", []) if isinstance(idx, dict) else (idx or [])
    matched = [it for it in items if isinstance(it, dict) and it.get("zotero_key") == paper_key]
    item = matched[0] if matched else {}
    if item.get("paper_root"):
        return item, (vault_root / str(item["paper_root"]).rstrip("/")).resolve()
    return item, workspace_dir_for_key(vault_root, paper_key)


def _card_file_for_workspace(ws_dir: Path) -> Path:
    return ws_dir / "ai" / "memory-card.json"


def _read_card_file(card_path: Path) -> dict[str, dict[str, Any]]:
    if not card_path.exists():
        return {}
    try:
        data = json.loads(card_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return {}
    facets_raw = data.get("facets", {})
    if isinstance(facets_raw, list):
        return {
            str(entry["facet"]): dict(entry)
            for entry in facets_raw
            if isinstance(entry, dict) and entry.get("facet")
        }
    if isinstance(facets_raw, dict):
        return {
            str(k): dict(v)
            for k, v in facets_raw.items()
            if isinstance(v, dict)
        }
    return {}


def _sort_facets(raw_facets: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    known_order = list(FACET_LABELS.keys())
    ordered_keys = [k for k in known_order if k in raw_facets]
    extra_keys = sorted(k for k in raw_facets if k not in FACET_LABELS)
    out: list[dict[str, Any]] = []
    for k in ordered_keys + extra_keys:
        entry = raw_facets[k]
        content = str(entry.get("content") or "").strip()
        if not content:
            continue
        out.append(
            {
                "facet": k,
                "label": str(entry.get("label") or facet_label(k)),
                "content": content,
                "revision": int(entry.get("revision") or 1),
                "updated_at": str(entry.get("updated_at") or ""),
            }
        )
    return out


def get_memory_card(vault: Path, paper_key: str) -> dict[str, Any]:
    """Return the active faceted Living Paper Memory Card for *paper_key*."""
    vault_root = Path(vault).expanduser().resolve()
    _item, ws_dir = _resolve_workspace_optional(vault_root, paper_key)
    raw_facets: dict[str, dict[str, Any]] = {}
    if ws_dir is not None:
        raw_facets = _read_card_file(_card_file_for_workspace(ws_dir))

    if not raw_facets:
        with contextlib.suppress(Exception):
            db_path = get_memory_db_path(vault_root)
            if db_path.exists():
                with open_live_reader(vault_root, db_path) as conn:
                    rows = conn.execute(
                        "SELECT facet, content, revision, updated_at "
                        "FROM paper_memory_cards WHERE zotero_key = ?",
                        (paper_key,),
                    ).fetchall()
                    for r in rows:
                        raw_facets[str(r["facet"])] = {
                            "facet": str(r["facet"]),
                            "label": facet_label(str(r["facet"])),
                            "content": str(r["content"] or ""),
                            "revision": int(r["revision"] or 1),
                            "updated_at": str(r["updated_at"] or ""),
                        }

    facets = _sort_facets(raw_facets)
    latest = max((f["updated_at"] for f in facets if f.get("updated_at")), default="")
    return {
        "paper_id": paper_key,
        "updated_at": latest,
        "facet_count": len(facets),
        "facets": facets,
    }


def refine_memory_facet(
    vault: Path,
    paper_key: str,
    *,
    facet: str,
    content: str,
) -> dict[str, Any]:
    """Upsert & refine one cognitive facet of a paper's Living Memory Card."""
    slug = normalize_facet_slug(facet)
    cleaned = str(content or "").strip()
    if not cleaned:
        raise ValueError("content must be non-empty")
    if len(cleaned) > MAX_FACET_CHARS:
        raise ValueError(f"content exceeds {MAX_FACET_CHARS} chars; keep memory facets concise")

    vault_root = Path(vault).expanduser().resolve()
    item, ws_dir = _resolve_workspace_optional(vault_root, paper_key)
    now = _utcnow_iso()

    # Check DB presence too in case index/workspace isn't populated for paper_key
    in_db = False
    db_path: Path | None = None
    with contextlib.suppress(FileNotFoundError):
        cand = get_memory_db_path(vault_root)
        if cand.exists():
            db_path = cand
            with open_live_reader(vault_root, cand) as conn:
                row = conn.execute(
                    "SELECT 1 FROM papers WHERE zotero_key = ?",
                    (paper_key,),
                ).fetchone()
                in_db = row is not None

    if ws_dir is None and not item and not in_db:
        raise ValueError(f"Unknown paper key: {paper_key}")

    current_map: dict[str, dict[str, Any]] = {}
    if ws_dir is not None:
        current_map = _read_card_file(_card_file_for_workspace(ws_dir))
    elif in_db and db_path is not None:
        with open_live_reader(vault_root, db_path) as conn:
            for r in conn.execute(
                "SELECT facet, content, revision, updated_at FROM paper_memory_cards WHERE zotero_key = ?",
                (paper_key,),
            ).fetchall():
                current_map[str(r["facet"])] = dict(r)

    prev = current_map.get(slug)
    revision = int(prev.get("revision") or 0) + 1 if prev else 1
    record = {
        "facet": slug,
        "label": facet_label(slug),
        "content": cleaned,
        "revision": revision,
        "updated_at": now,
    }
    current_map[slug] = record

    if ws_dir is not None:
        card_path = _card_file_for_workspace(ws_dir)
        history_entries = _read_card_history(card_path)
        history_entries.append(
            {
                "facet": slug,
                "label": facet_label(slug),
                "content": cleaned,
                "revision": revision,
                "created_at": now,
            }
        )
        card_payload = {
            "paper_id": paper_key,
            "updated_at": now,
            "facets": {f["facet"]: f for f in _sort_facets(current_map)},
            "history": history_entries[-MAX_HISTORY_ENTRIES:],
        }
        _atomic_write_json(card_path, card_payload)

    if db_path is not None and db_path.exists():
        from filelock import Timeout as FileLockTimeout

        try:
            with WriterLock(vault_root, timeout=2.0):
                conn = get_connection(db_path)
                try:
                    ensure_schema(conn)
                    paper_row = conn.execute(
                        "SELECT 1 FROM papers WHERE zotero_key = ?",
                        (paper_key,),
                    ).fetchone()
                    if paper_row is not None:
                        conn.execute(
                            """INSERT OR REPLACE INTO paper_memory_cards
                               (zotero_key, facet, content, revision, updated_at)
                               VALUES (?, ?, ?, ?, ?)""",
                            (paper_key, slug, cleaned, revision, now),
                        )
                        conn.execute(
                            """INSERT INTO paper_memory_history
                               (zotero_key, facet, content, revision, created_at)
                               VALUES (?, ?, ?, ?, ?)""",
                            (paper_key, slug, cleaned, revision, now),
                        )
                        conn.commit()
                finally:
                    conn.close()
        except FileLockTimeout as exc:
            raise TimeoutError(
                "Database is busy (WriterLock timed out after 2.0s); "
                "sidecar memory-card.json was saved safely — wait for the active build to finish."
            ) from exc

    with contextlib.suppress(Exception):
        bump_state_seq(vault_root, reason="memory_card.refine", changed_keys=[paper_key])

    return {
        "paper_id": paper_key,
        "updated": record,
        "card": get_memory_card(vault_root, paper_key),
    }


def get_memory_history(vault: Path, paper_key: str, *, facet: str = "") -> dict[str, Any]:
    """Return chronological revision snapshots from ``paper_memory_history``."""
    vault_root = Path(vault).expanduser().resolve()
    slug = normalize_facet_slug(facet) if facet else ""
    history: list[dict[str, Any]] = []
    with contextlib.suppress(FileNotFoundError):
        db_path = get_memory_db_path(vault_root)
        if db_path.exists():
            with open_live_reader(vault_root, db_path) as conn:
                if slug:
                    rows = conn.execute(
                        "SELECT facet, content, revision, created_at FROM paper_memory_history "
                        "WHERE zotero_key = ? AND facet = ? ORDER BY id DESC LIMIT 50",
                        (paper_key, slug),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT facet, content, revision, created_at FROM paper_memory_history "
                        "WHERE zotero_key = ? ORDER BY id DESC LIMIT 50",
                        (paper_key,),
                    ).fetchall()
                for r in rows:
                    history.append(
                        {
                            "facet": str(r["facet"]),
                            "label": facet_label(str(r["facet"])),
                            "content": str(r["content"]),
                            "revision": int(r["revision"]),
                            "created_at": str(r["created_at"]),
                        }
                    )
    if not history:
        _item, ws_dir = _resolve_workspace_optional(vault_root, paper_key)
        if ws_dir is not None:
            sidecar_hist = _read_card_history(_card_file_for_workspace(ws_dir))
            if slug:
                sidecar_hist = [h for h in sidecar_hist if h["facet"] == slug]
            history = list(reversed(sidecar_hist))[:50]
    return {"paper_id": paper_key, "facet": slug, "history": history}


def clear_memory_facet(vault: Path, paper_key: str, *, facet: str = "") -> dict[str, Any]:
    """Remove a single facet or all facets for *paper_key*."""
    vault_root = Path(vault).expanduser().resolve()
    slug = normalize_facet_slug(facet) if facet else ""
    _item, ws_dir = _resolve_workspace_optional(vault_root, paper_key)
    removed = 0

    if ws_dir is not None:
        card_path = _card_file_for_workspace(ws_dir)
        current_map = _read_card_file(card_path)
        existing_history = _read_card_history(card_path)
        if slug:
            if slug in current_map:
                del current_map[slug]
                removed += 1
        else:
            removed += len(current_map)
            current_map = {}
        payload: dict[str, Any] = {
            "paper_id": paper_key,
            "updated_at": _utcnow_iso(),
            "facets": {f["facet"]: f for f in _sort_facets(current_map)},
        }
        if existing_history:
            payload["history"] = existing_history
        _atomic_write_json(card_path, payload)

    with contextlib.suppress(FileNotFoundError):
        db_path = get_memory_db_path(vault_root)
        if db_path.exists():
            with WriterLock(vault_root):
                conn = get_connection(db_path)
                try:
                    ensure_schema(conn)
                    if slug:
                        cur = conn.execute(
                            "DELETE FROM paper_memory_cards WHERE zotero_key = ? AND facet = ?",
                            (paper_key, slug),
                        )
                    else:
                        cur = conn.execute(
                            "DELETE FROM paper_memory_cards WHERE zotero_key = ?",
                            (paper_key,),
                        )
                    removed = max(removed, cur.rowcount)
                    conn.commit()
                finally:
                    conn.close()

    with contextlib.suppress(Exception):
        bump_state_seq(vault_root, reason="memory_card.clear", changed_keys=[paper_key])

    return {"paper_id": paper_key, "facet": slug, "removed": removed}


def get_base_table_snapshot(vault: Path) -> dict[str, Any]:
    """Return lightweight read-only status/cognitive counts keyed by ``zotero_key``.

    Designed for Obsidian ``PaperForgeBasesView`` (`paperforge-table`): keeps all
    mutable workflow status and cognitive summaries out of Markdown YAML.
    """
    vault_root = Path(vault).expanduser().resolve()
    seq_info = read_state_seq(vault_root)
    idx = read_index(vault_root)
    items = idx.get("items", []) if isinstance(idx, dict) else (idx or [])
    items_by_key: dict[str, dict[str, Any]] = {
        str(it.get("zotero_key") or "").strip(): it
        for it in items
        if isinstance(it, dict) and str(it.get("zotero_key") or "").strip()
    }

    ann_counts: dict[str, tuple[int, int]] = {}
    mem_counts: dict[str, tuple[int, str]] = {}
    body_counts: dict[str, int] = {}
    vec_counts: dict[str, int] = {}
    db_papers: dict[str, dict[str, Any]] = {}
    db_has_papers_table = False

    with contextlib.suppress(Exception):
        db_path = get_memory_db_path(vault_root)
        if db_path.exists():
            with open_live_reader(vault_root, db_path) as conn:
                has_papers = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='papers'"
                ).fetchone()
                if has_papers is not None:
                    db_has_papers_table = True
                    paper_cols = {
                        str(c["name"])
                        for c in conn.execute("PRAGMA table_info(papers)").fetchall()
                    }
                    has_root_col = "paper_root" in paper_cols
                    has_pdf_col = "pdf_path" in paper_cols
                    has_part_col = "journal_partition" in paper_cols
                    has_if_src_col = "impact_factor_source" in paper_cols
                    for r in conn.execute(
                        f"""SELECT zotero_key, title, first_author, year, journal,
                                   impact_factor, domain, collections_json, has_pdf,
                                   do_ocr, analyze, ocr_status, deep_reading_status,
                                   main_note_path, note_path,
                                   {"COALESCE(paper_root, '')" if has_root_col else "''"} AS paper_root,
                                   {"COALESCE(pdf_path, '')" if has_pdf_col else "''"} AS pdf_path,
                                   {"COALESCE(journal_partition, '')" if has_part_col else "''"} AS journal_partition,
                                   {"COALESCE(impact_factor_source, '')" if has_if_src_col else "''"} AS impact_factor_source
                            FROM papers"""
                    ).fetchall():
                        cols_val: list[str] = []
                        raw_cols_json = r["collections_json"]
                        if raw_cols_json:
                            with contextlib.suppress(Exception):
                                parsed_cols = json.loads(raw_cols_json)
                                if isinstance(parsed_cols, list):
                                    cols_val = [str(c) for c in parsed_cols if str(c).strip()]
                        db_papers[str(r["zotero_key"])] = {
                            "title": str(r["title"] or ""),
                            "first_author": str(r["first_author"] or ""),
                            "year": str(r["year"] or ""),
                            "journal": str(r["journal"] or ""),
                            "impact_factor": str(r["impact_factor"] or ""),
                            "impact_factor_source": str(r["impact_factor_source"] or ""),
                            "journal_partition": str(r["journal_partition"] or ""),
                            "domain": str(r["domain"] or ""),
                            "collections": cols_val,
                            "has_pdf": bool(r["has_pdf"]),
                            "do_ocr": bool(r["do_ocr"]),
                            "analyze": bool(r["analyze"]),
                            "ocr_status": str(r["ocr_status"] or "pending"),
                            "deep_reading_status": str(r["deep_reading_status"] or "pending"),
                            "main_note_path": str(r["main_note_path"] or r["note_path"] or ""),
                            "paper_root": str(r["paper_root"] or ""),
                            "pdf_path": str(r["pdf_path"] or ""),
                        }
                has_ann = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='paper_annotations'"
                ).fetchone()
                if has_ann is not None:
                    cols = {
                        str(c["name"])
                        for c in conn.execute("PRAGMA table_info(paper_annotations)").fetchall()
                    }
                    if "author" in cols:
                        sql = (
                            "SELECT paper_id, "
                            "SUM(CASE WHEN COALESCE(author, 'user') = 'agent' THEN 0 ELSE 1 END) AS u_cnt, "
                            "SUM(CASE WHEN COALESCE(author, 'user') = 'agent' THEN 1 ELSE 0 END) AS a_cnt "
                            "FROM paper_annotations GROUP BY paper_id"
                        )
                    else:
                        sql = "SELECT paper_id, COUNT(*) AS u_cnt, 0 AS a_cnt FROM paper_annotations GROUP BY paper_id"
                    for r in conn.execute(sql).fetchall():
                        ann_counts[str(r["paper_id"])] = (int(r["u_cnt"] or 0), int(r["a_cnt"] or 0))
                has_mem = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='paper_memory_cards'"
                ).fetchone()
                if has_mem is not None:
                    for r in conn.execute(
                        "SELECT zotero_key, COUNT(*) AS f_cnt, MAX(updated_at) AS last_upd "
                        "FROM paper_memory_cards GROUP BY zotero_key"
                    ).fetchall():
                        mem_counts[str(r["zotero_key"])] = (int(r["f_cnt"] or 0), str(r["last_upd"] or ""))
                tbl_rows = {
                    str(r["name"])
                    for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
                }
                if "body_units" in tbl_rows:
                    for r in conn.execute(
                        "SELECT paper_id, COUNT(*) AS b_cnt FROM body_units WHERE indexable = 1 GROUP BY paper_id"
                    ).fetchall():
                        body_counts[str(r["paper_id"])] = int(r["b_cnt"] or 0)
                for vec_tbl in ("vec_body_meta", "vec_objects_meta"):
                    if vec_tbl in tbl_rows:
                        for r in conn.execute(
                            f"SELECT paper_id, COUNT(*) AS v_cnt FROM {vec_tbl} WHERE unit_id <> '' GROUP BY paper_id"
                        ).fetchall():
                            pid = str(r["paper_id"])
                            vec_counts[pid] = vec_counts.get(pid, 0) + int(r["v_cnt"] or 0)

    from paperforge.config import paperforge_paths
    from paperforge.services.index_pipeline import (
        _ocr_artifact_status,
        _resolve_entry_pdf,
        derive_paper_index_status,
        observe_vault_vector_truth,
    )

    try:
        ocr_root = paperforge_paths(vault_root)["ocr"]
    except Exception:  # noqa: BLE001
        ocr_root = None

    vec_truth = observe_vault_vector_truth(vault_root, require_unit_join=True)
    vec_papers = vec_truth["papers"]
    compat_ok = vec_truth["compat_state"] == "compatible"

    rows: dict[str, dict[str, Any]] = {}
    # PF-P0-01: Fall back to formal-library.json whenever `papers` table is empty
    # while formal-library.json already has records (e.g. freshly initialized DB).
    use_sqlite = db_has_papers_table and (bool(db_papers) or not items_by_key)
    state_authority = "sqlite" if use_sqlite else "index_json"

    if use_sqlite:
        # SQLite `papers` is SSOT: never resurrect deleted keys or empty tables from formal-library.json.
        for key, db_p in db_papers.items():
            item = items_by_key.get(key, {})
            ocr_status = str(db_p.get("ocr_status") or "pending")
            dr_status = str(db_p.get("deep_reading_status") or "pending")
            health = item.get("health") if isinstance(item.get("health"), dict) else {}
            ocr_health = str(health.get("ocr_health") or "")
            u_cnt, a_cnt = ann_counts.get(key, (0, 0))
            m_cnt, m_upd = mem_counts.get(key, (0, ""))
            has_pdf = bool(db_p.get("has_pdf"))
            pt = vec_papers.get(key, {})
            body_cnt = int(pt.get("expected_unit_count", body_counts.get(key, 0)) or 0)
            obj_cnt = int(pt.get("expected_object_count", 0) or 0)
            vec_meta_cnt = int(pt.get("vector_metadata_count", vec_counts.get(key, 0)) or 0)
            val_b = int(pt.get("valid_body_units", 0) or 0) if compat_ok else 0
            val_o = int(pt.get("valid_object_units", 0) or 0) if compat_ok else 0
            valid_vec_cnt = int(pt.get("valid_vector_count", 0) or 0) if compat_ok else 0
            body_sem_ready = bool(pt.get("body_semantic_ready", False)) and compat_ok
            obj_sem_ready = bool(pt.get("object_semantic_ready", False)) and compat_ok
            sem_ready = bool(pt.get("semantic_ready", False)) and compat_ok
            lineage_state = str(pt.get("lineage_state") or "unverified")
            sem_verified = bool(sem_ready and lineage_state == "current")
            sem_compat_mode = (
                "verified"
                if sem_verified
                else ("legacy_unverified" if (sem_ready and lineage_state == "unverified") else ("stale" if (not compat_ok or lineage_state == "stale") else "missing"))
            )

            pdf_entry = {
                "zotero_key": key,
                "pdf_path": db_p.get("pdf_path") or item.get("pdf_path") or "",
                "paper_root": db_p.get("paper_root") or item.get("paper_root") or "",
            }
            resolved_pdf = _resolve_entry_pdf(vault_root, pdf_entry) if has_pdf else None

            ocr_asset_usable = bool(body_cnt > 0 or ocr_status == "done")
            ocr_asset_state = "unverified"
            if ocr_root is not None and (ocr_root / key).is_dir():
                ocr_asset_usable, ocr_asset_state = _ocr_artifact_status(
                    ocr_root,
                    key,
                    pdf_path=resolved_pdf,
                    verify_pdf_fingerprint=True,
                    fast_batch=True,
                )
                if not ocr_asset_usable:
                    body_cnt = 0
                    obj_cnt = 0
                    val_b = 0
                    val_o = 0
                    valid_vec_cnt = 0
                    body_sem_ready = False
                    obj_sem_ready = False
                    sem_ready = False
                    sem_verified = False
                    if sem_compat_mode in {"verified", "legacy_unverified"}:
                        sem_compat_mode = "stale"

            eff_vec_for_status = valid_vec_cnt if sem_ready else 0
            # PDF flag set but the file is absent and no usable OCR exists: the
            # paper cannot be processed - report no_pdf instead of pdf_only.
            pdf_file_missing = bool(
                has_pdf
                and str(pdf_entry.get("pdf_path") or "").strip()
                and resolved_pdf is None
                and not ocr_asset_usable
            )
            eff_ocr_status = (
                "done_incomplete"
                if (not ocr_asset_usable and ocr_asset_state in {"pdf_replaced", "corrupt", "stale", "missing"})
                else ocr_status
            )
            index_status = derive_paper_index_status(
                has_pdf=has_pdf and not pdf_file_missing,
                has_ocr=ocr_asset_usable,
                body_units_count=body_cnt,
                valid_vector_count=eff_vec_for_status,
                ocr_status=eff_ocr_status,
            )

            rows[key] = {
                "zotero_key": key,
                "title": str(db_p.get("title") or item.get("title") or key),
                "first_author": str(db_p.get("first_author") or item.get("first_author") or ""),
                "year": str(db_p.get("year") or item.get("year") or ""),
                "journal": str(db_p.get("journal") or item.get("journal") or ""),
                "impact_factor": str(db_p.get("impact_factor") or item.get("impact_factor") or ""),
                "impact_factor_source": str(db_p.get("impact_factor_source") or item.get("impact_factor_source") or ""),
                "journal_partition": str(db_p.get("journal_partition") or item.get("journal_partition") or ""),
                "domain": str(db_p.get("domain") or item.get("domain") or ""),
                "collections": db_p.get("collections") or [
                    str(c) for c in (item.get("collections") or []) if str(c).strip()
                ],
                "has_pdf": has_pdf,
                "pdf_file_missing": pdf_file_missing,
                "do_ocr": bool(item["do_ocr"]) if "do_ocr" in item else bool(db_p.get("do_ocr")),
                "analyze": bool(item["analyze"]) if "analyze" in item else bool(db_p.get("analyze")),
                "ocr_status": ocr_status,
                "deep_reading_status": dr_status,
                "index_status": index_status,
                "ocr_asset_state": ocr_asset_state,
                "body_units_count": body_cnt,
                "expected_unit_count": body_cnt,
                "expected_object_count": obj_cnt,
                "vector_metadata_count": vec_meta_cnt,
                "valid_body_units": val_b,
                "valid_object_units": val_o,
                "valid_vector_count": eff_vec_for_status,
                "body_semantic_ready": body_sem_ready,
                "object_semantic_ready": obj_sem_ready,
                "semantic_ready": sem_ready,
                "semantic_verified": sem_verified,
                "semantic_compatibility_mode": sem_compat_mode,
                "lineage_state": lineage_state,
                "main_note_path": str(
                    db_p.get("main_note_path") or item.get("main_note_path") or item.get("note_path") or ""
                ),
                "user_ann_count": u_cnt,
                "agent_ann_count": a_cnt,
                "memory_facet_count": m_cnt,
                "memory_updated_at": m_upd,
                "needs_diagnostic": ocr_status in ("failed", "done_incomplete", "unknown")
                or (not ocr_asset_usable and ocr_asset_state in {"pdf_replaced", "corrupt", "stale", "missing"})
                or (ocr_status == "done" and ocr_health not in ("", "healthy")),
            }
    else:
        for key, item in items_by_key.items():
            ocr_status = str(item.get("ocr_status") or "pending")
            dr_status = str(item.get("deep_reading_status") or "pending")
            health = item.get("health") if isinstance(item.get("health"), dict) else {}
            ocr_health = str(health.get("ocr_health") or "")
            u_cnt, a_cnt = ann_counts.get(key, (0, 0))
            m_cnt, m_upd = mem_counts.get(key, (0, ""))
            has_pdf = bool(item.get("has_pdf"))
            pt = vec_papers.get(key, {})
            body_cnt = int(pt.get("expected_unit_count", body_counts.get(key, 0)) or 0)
            obj_cnt = int(pt.get("expected_object_count", 0) or 0)
            vec_meta_cnt = int(pt.get("vector_metadata_count", vec_counts.get(key, 0)) or 0)
            val_b = int(pt.get("valid_body_units", 0) or 0) if compat_ok else 0
            val_o = int(pt.get("valid_object_units", 0) or 0) if compat_ok else 0
            valid_vec_cnt = int(pt.get("valid_vector_count", 0) or 0) if compat_ok else 0
            body_sem_ready = bool(pt.get("body_semantic_ready", False)) and compat_ok
            obj_sem_ready = bool(pt.get("object_semantic_ready", False)) and compat_ok
            sem_ready = bool(pt.get("semantic_ready", False)) and compat_ok
            lineage_state = str(pt.get("lineage_state") or "unverified")
            sem_verified = bool(sem_ready and lineage_state == "current")
            sem_compat_mode = (
                "verified"
                if sem_verified
                else ("legacy_unverified" if (sem_ready and lineage_state == "unverified") else ("stale" if (not compat_ok or lineage_state == "stale") else "missing"))
            )

            resolved_pdf = _resolve_entry_pdf(vault_root, item) if has_pdf else None

            ocr_asset_usable = bool(body_cnt > 0 or ocr_status == "done")
            ocr_asset_state = "unverified"
            if ocr_root is not None and (ocr_root / key).is_dir():
                ocr_asset_usable, ocr_asset_state = _ocr_artifact_status(
                    ocr_root,
                    key,
                    pdf_path=resolved_pdf,
                    verify_pdf_fingerprint=True,
                    fast_batch=True,
                )
                if not ocr_asset_usable:
                    body_cnt = 0
                    obj_cnt = 0
                    val_b = 0
                    val_o = 0
                    valid_vec_cnt = 0
                    body_sem_ready = False
                    obj_sem_ready = False
                    sem_ready = False
                    sem_verified = False
                    if sem_compat_mode in {"verified", "legacy_unverified"}:
                        sem_compat_mode = "stale"

            eff_vec_for_status = valid_vec_cnt if sem_ready else 0
            eff_ocr_status = (
                "done_incomplete"
                if (not ocr_asset_usable and ocr_asset_state in {"pdf_replaced", "corrupt", "stale", "missing"})
                else ocr_status
            )
            index_status = derive_paper_index_status(
                has_pdf=has_pdf,
                has_ocr=ocr_asset_usable,
                body_units_count=body_cnt,
                valid_vector_count=eff_vec_for_status,
                ocr_status=eff_ocr_status,
            )

            if item.get("paper_root"):
                ws_dir = vault_root / str(item["paper_root"]).rstrip("/")
                c_map = _read_card_file(_card_file_for_workspace(ws_dir))
                if c_map:
                    sorted_f = _sort_facets(c_map)
                    m_cnt = len(sorted_f)
                    m_upd = max((f["updated_at"] for f in sorted_f if f.get("updated_at")), default="")
                if (ws_dir / "annotations.jsonl").is_file():
                    from paperforge.services.annotations_service import read_active_annotations_for_workspace

                    anns = read_active_annotations_for_workspace(ws_dir)
                    u_cnt = sum(1 for a in anns if str(a.get("author") or "user") != "agent")
                    a_cnt = sum(1 for a in anns if str(a.get("author") or "user") == "agent")

            rows[key] = {
                "zotero_key": key,
                "title": str(item.get("title") or key),
                "first_author": str(item.get("first_author") or ""),
                "year": str(item.get("year") or ""),
                "journal": str(item.get("journal") or ""),
                "impact_factor": str(item.get("impact_factor") or ""),
                "impact_factor_source": str(item.get("impact_factor_source") or ""),
                "journal_partition": str(item.get("journal_partition") or ""),
                "domain": str(item.get("domain") or ""),
                "collections": [str(c) for c in (item.get("collections") or []) if str(c).strip()],
                "has_pdf": has_pdf,
                "do_ocr": bool(item.get("do_ocr")),
                "analyze": bool(item.get("analyze")),
                "ocr_status": ocr_status,
                "deep_reading_status": dr_status,
                "index_status": index_status,
                "ocr_asset_state": ocr_asset_state,
                "body_units_count": body_cnt,
                "expected_unit_count": body_cnt,
                "expected_object_count": obj_cnt,
                "vector_metadata_count": vec_meta_cnt,
                "valid_body_units": val_b,
                "valid_object_units": val_o,
                "valid_vector_count": eff_vec_for_status,
                "body_semantic_ready": body_sem_ready,
                "object_semantic_ready": obj_sem_ready,
                "semantic_ready": sem_ready,
                "semantic_verified": sem_verified,
                "semantic_compatibility_mode": sem_compat_mode,
                "lineage_state": lineage_state,
                "main_note_path": str(item.get("main_note_path") or item.get("note_path") or ""),
                "user_ann_count": u_cnt,
                "agent_ann_count": a_cnt,
                "memory_facet_count": m_cnt,
                "memory_updated_at": m_upd,
                "needs_diagnostic": ocr_status in ("failed", "done_incomplete", "unknown")
                or (not ocr_asset_usable and ocr_asset_state in {"pdf_replaced", "corrupt", "stale", "missing"})
                or (ocr_status == "done" and ocr_health not in ("", "healthy")),
            }

    return {
        "seq": seq_info["seq"],
        "updated_at": seq_info["updated_at"],
        "state_authority": state_authority,
        "rows": rows,
    }
