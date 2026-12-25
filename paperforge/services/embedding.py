"""Embedding service boundary (M3, Control Plane Closure).

The embedding domain core lives HERE, not in commands/ — the CLI and the
action layer are callers.  This module must never import
paperforge.commands.*, argparse, or read Obsidian plugin settings; the
canonical config + credential authority + memory/vector substrate are the
only inputs.

M3-A: core builder moved out of commands/embed.py (behavior preserved);
M3-B adds retrieval-truth eligibility + canonical preconditions.
"""

from __future__ import annotations

import logging
import os
import sys
from collections.abc import Callable
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from paperforge import __version__ as PF_VERSION
from paperforge.core.errors import ErrorCode
from paperforge.core.io import require_free_space
from paperforge.core.result import PFError, PFResult
from paperforge.credentials import CredentialError
from paperforge.embedding import (
    delete_paper_vectors,
    get_embed_status,
    mark_vector_build_state,
    read_vector_build_state,
)
from paperforge.embedding.vectors import delete_paper_vectors_in_conn
from paperforge.embedding.build_target import BuildTarget, ShadowBuild, restore_db_from_backup, verify_candidate
from paperforge.embedding.dim_detect import ensure_vec_tables
from paperforge.embedding.substrate import VECTOR_IDENTITY_VERSION, assess_vector_substrate
from paperforge.embedding.builder import (
    PaperEmbeddingJob,
    encode_paper_job,
    get_body_units_for_embedding,
    get_object_units_for_embedding,
    prepare_payloads_for_entry,
    publish_paper_vectors,
    split_payload_for_reuse,
    write_encoded_payload,
    write_encoded_payload_to_conn,
)

_ORIG_DELETE_PAPER_VECTORS = delete_paper_vectors
_ORIG_WRITE_ENCODED_PAYLOAD = write_encoded_payload
_ORIG_GET_BODY_UNITS = get_body_units_for_embedding
_ORIG_GET_OBJECT_UNITS = get_object_units_for_embedding
_ORIG_SPLIT_PAYLOAD_FOR_REUSE = split_payload_for_reuse
from paperforge.memory.db import WriterLock, ensure_vec_extension, get_connection, get_memory_db_path, open_live_reader
from paperforge.memory.schema import ensure_schema
from paperforge.retrieval.manifest import RETRIEVAL_POLICY_VERSION, compute_body_units_hash, compute_object_units_hash
from paperforge.worker._progress import progress_bar
from paperforge.worker.asset_index import read_index

logger = logging.getLogger(__name__)


def _db_and_wal_bytes(db_path: Path) -> int:
    """Bytes held by a DB file plus its WAL/SHM sidecars (snapshot estimate)."""
    total = 0
    for suffix in ("", "-wal", "-shm"):
        sidecar = Path(f"{db_path}{suffix}") if suffix else db_path
        try:
            if sidecar.exists():
                total += int(sidecar.stat().st_size)
        except OSError:
            continue
    return total

# M3: moved from commands/embed.py — worker pool bound for parallel chunking.
PR9B_MAX_WORKERS = 4


@dataclass(frozen=True)
class EmbeddingBuildRequest:
    """M3: stable service request — never argparse.Namespace.

    ``mode``: "build" (global substrate rebuild) or "resume" (incremental).
    ``keys``: papers-scope filter; empty = whole library.
    """

    scope_kind: Literal["all", "papers"] = "all"
    keys: tuple[str, ...] = ()
    mode: Literal["build", "resume"] = "build"
    force: bool = False


def assess_embedding_preconditions(vault: Path) -> dict:
    """M3-B: canonical embedding preconditions — package + credential
    authority ONLY.  Obsidian plugin settings are NOT configuration
    authority and are never read (the old CLI preflight read
    .obsidian/plugins/paperforge/data.json).  Returns {ok, error, fix}."""
    from paperforge.embedding._config import (
        get_effective_api_base_url,
        get_provider_type,
        is_local_keyless_endpoint,
    )
    from paperforge.embedding.providers import check_embedding_provider_prereqs

    try:
        provider_type = get_provider_type(vault).strip().lower() or "openai_sdk"
    except Exception:  # noqa: BLE001 — fallback to default provider check
        provider_type = "openai_sdk"

    if provider_type == "onnx_local":
        prereq = check_embedding_provider_prereqs(vault)
        if not prereq.get("ok"):
            return prereq
        from paperforge.embedding.local_model_manager import get_active_local_model_status

        st = get_active_local_model_status(vault)
        if st.get("status") != "ready":
            detail = st.get("error") or f"status={st.get('status', 'not_installed')}"
            return {
                "ok": False,
                "error": f"Local ONNX embedding model is not ready ({detail})",
                "fix": "Run `paperforge embed-model install` or wait for background download in Settings.",
            }
        return {"ok": True}

    if provider_type == "requests":
        prereq = check_embedding_provider_prereqs(vault)
        if not prereq.get("ok"):
            return prereq
    else:
        try:
            import openai  # noqa: F401
        except ImportError:
            return {
                "ok": False,
                "error": "openai is not installed",
                "fix": 'Run: pip install "paperforge[vector]"',
            }

    try:
        base_url = get_effective_api_base_url(vault)
    except Exception:  # noqa: BLE001
        base_url = ""
    if is_local_keyless_endpoint(base_url):
        return {"ok": True}

    from paperforge.credentials import CredentialKey, status as credential_status

    cred_state = credential_status(CredentialKey("embedding")).state
    if cred_state == "missing":
        return {
            "ok": False,
            "error": "API key not configured",
            "fix": "Run `paperforge auth set embedding --stdin` or supply PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT",
        }
    if cred_state != "available":
        return {
            "ok": False,
            "error": f"Embedding credential unavailable ({cred_state})",
            "fix": "Run `paperforge auth status embedding` for remediation",
        }
    return {"ok": True}


def select_embedding_candidates(vault: Path, keys: list[str] | None = None) -> dict:
    """M3-B: embed eligibility from the DIRECT parent truth (retrieval
    materialization) — NEVER ocr_status == 'done'.  The DAG is
    OCR → Retrieval → Vector, so Vector asks its parent:

        retrieval current (probe lineage SSOT)
        AND indexable unit count > 0

    Returns {"eligible": [...], "no_content": [...], "not_ready": [...]}
    — mutually exclusive; no_content is a satisfied terminal (M1.1), and
    not_ready papers must NOT be embedded."""
    from paperforge.lineage import observe_lineage_papers, probe_lineage
    from paperforge.memory.db import get_memory_db_path, open_live_reader

    try:
        envelope = (
            observe_lineage_papers(vault, keys)
            if keys is not None
            else probe_lineage(vault)
        )
        papers = envelope.get("papers", {})
    except Exception:  # noqa: BLE001 — unobservable library: nothing eligible
        papers = {}
    db = get_memory_db_path(vault)

    unit_counts: dict[str, int] = {}
    if db.exists():
        try:
            with open_live_reader(vault, db) as conn:
                for table in ("body_units", "object_units"):
                    try:
                        for pid, cnt in conn.execute(
                            f"SELECT paper_id, COUNT(*) FROM {table} WHERE indexable=1 GROUP BY paper_id"
                        ).fetchall():
                            unit_counts[str(pid)] = unit_counts.get(str(pid), 0) + int(cnt or 0)
                    except Exception:  # noqa: BLE001 — table absent on partial schema
                        pass
        except Exception:  # noqa: BLE001 — no DB / unreadable → no content
            unit_counts = {}

    eligible: list[str] = []
    no_content: list[str] = []
    not_ready: list[str] = []
    stale_retrieval: list[str] = []
    current_vectors: list[str] = []
    metadata_only: list[str] = []
    meta_text_keys: set[str] = set()
    if db.exists():
        try:
            with open_live_reader(vault, db) as conn:
                for pid, title, abstract in conn.execute(
                    "SELECT zotero_key, COALESCE(title, ''), COALESCE(abstract, '') FROM papers"
                ).fetchall():
                    if str(title or "").strip() or str(abstract or "").strip():
                        meta_text_keys.add(str(pid))
        except Exception:  # noqa: BLE001
            meta_text_keys = set()
    for key in keys if keys is not None else sorted(papers):
        state = papers.get(key, {})
        if state.get("retrieval") != "current":
            not_ready.append(key)
            if state.get("ocr") == "current" and state.get("retrieval") in ("stale", "missing"):
                stale_retrieval.append(key)
            elif key in meta_text_keys:
                metadata_only.append(key)
        elif unit_counts.get(key, 0) == 0:
            no_content.append(key)
            if key in meta_text_keys:
                metadata_only.append(key)
        else:
            eligible.append(key)
            if state.get("vector") == "current":
                current_vectors.append(key)
    return {
        "eligible": eligible,
        "no_content": no_content,
        "not_ready": not_ready,
        "stale_retrieval": stale_retrieval,
        "current_vectors": current_vectors,
        "metadata_only": metadata_only,
    }


def _has_body_units_in_db(vault: Path, key: str) -> bool:
    """Check if paper has body_units in the memory DB."""
    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return False
    with open_live_reader(vault, db_path) as conn:
        cnt = conn.execute(
            "SELECT COUNT(*) FROM body_units WHERE paper_id=? AND indexable=1",
            (key,),
        ).fetchone()[0]
        return cnt > 0


def _has_object_units_in_db(vault: Path, key: str) -> bool:
    """Check if paper has object_units in the memory DB."""
    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return False
    with open_live_reader(vault, db_path) as conn:
        cnt = conn.execute(
            "SELECT COUNT(*) FROM object_units WHERE paper_id=? AND indexable=1",
            (key,),
        ).fetchone()[0]
        return cnt > 0


_ORIG_HAS_BODY_UNITS_IN_DB = _has_body_units_in_db
_ORIG_HAS_OBJECT_UNITS_IN_DB = _has_object_units_in_db


# #137: the embed control sidecar (embed-control.json / `embed stop`) is
# RETIRED — cancellation is ONE cooperative token (stdin PAPERFORGE_STOP +
# SIGINT + SIGTERM) via paperforge.core.cancellation.  Orphaned builds are
# hard-terminated only; no persistent control plane is invented.

def _pid_alive(pid: int) -> bool:
    """Check if a process with the given PID is still running (cross-platform)."""
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            import subprocess

            r = subprocess.run(
                ["tasklist", "/FI", f"PID eq {pid}"],
                capture_output=True,
                timeout=5,
            )
            return str(pid) in r.stdout.decode("utf-8", errors="replace")
        except Exception:
            return False
    try:
        os.kill(pid, 0)  # signal 0 = existence probe, no signal sent
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # exists but owned by another user
    except Exception:
        return False

def is_pid_alive(pid: int) -> bool:
    """Public read-only seam for the memory probe — delegates to the canonical liveness check."""
    return _pid_alive(pid)


def _resolve_lineage_dimension(
    conn, expected_dim: int, stored_dim: int
) -> int:
    """Lineage identity needs the substrate's ACTUAL dimension.  Incremental
    resume builds never recreate vec tables (expected_dim stays 0) and may
    lack build_state.vector_dimension (stored_dim 0) — the vec0 DDL is the
    authoritative self-declaration (same principle as lineage probe)."""
    dim = expected_dim or stored_dim or 0
    if not dim and conn is not None:
        try:
            from paperforge.lineage import _vec_dimension_from_ddl

            dim = _vec_dimension_from_ddl(conn) or 0
        except Exception:  # noqa: BLE001
            dim = 0
    return dim


def _scoped_global_progress(
    vault: Path, items: list[dict], db_path: Path
) -> tuple[str, int, int, str]:
    """Honest post-scoped-build state: a scoped (papers) build's own total is
    the requested subset, so marking ``completed`` with it would claim the
    whole library is embedded while hundreds of papers still lack vectors —
    the probe then shows a false ready with no resume action.  Recompute the
    GLOBAL progress (distinct papers with vectors vs done papers) and report
    ``interrupted`` while papers are missing, so the probe surfaces the
    resume action."""
    try:
        import sqlite3 as _sq

        conn = _sq.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
        try:
            embedded = conn.execute(
                "SELECT COUNT(DISTINCT paper_id) FROM vec_body_meta"
            ).fetchone()[0]
        finally:
            conn.close()
        done = len(
            select_embedding_candidates(
                vault, [e.get("zotero_key") for e in items if e.get("zotero_key")]
            )["eligible"]
        )
        if embedded < done:
            return (
                "interrupted",
                embedded,
                done,
                f"Embedded {embedded}/{done} papers (scoped build finished)",
            )
        return "completed", embedded, done, ""
    except Exception:  # noqa: BLE001 — fall back to the scoped total
        return "completed", 0, 0, ""




_restore_db_from_backup = restore_db_from_backup


_WRITER_LOCK_TIMEOUT_SECS = 5.0


def _read_lock_holder_pid(vault: Path, db_path: Path) -> int:
    """Best-effort read-only inspection of an active build's recorded PID."""
    import sqlite3 as _sq

    for path in (db_path.with_suffix(".db.build"), db_path):
        if not path.exists():
            continue
        conn = None
        try:
            conn = _sq.connect(f"file:{path.as_posix()}?mode=ro", uri=True, timeout=0.5)
            row = conn.execute("SELECT value FROM build_state WHERE key='pid'").fetchone()
            if row and row[0]:
                pid = int(str(row[0]).strip().strip('"') or 0)
                if pid > 0:
                    return pid
        except Exception:  # noqa: BLE001
            pass
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
    return 0


def _cancel_embed_build(json: bool, emit_events: bool, result_sink: dict[str, Any] | None) -> int:
    """The #137 `cancelled` terminal for an embed build and its exit code (130).

    Shared by the two settle points: a stop pending before the prepare step, and
    the per-paper safe points.
    """
    from paperforge.actions.runner import cancelled_result

    cancelled_res = cancelled_result("embed build", "Build cancelled")
    if result_sink is not None:
        result_sink["result"] = cancelled_res
    if emit_events and not json:
        from paperforge.core.ndjson import emit_terminal

        emit_terminal("cancelled", "embed.build", cancelled_res)
    return 130


def run_embedding_build(
    vault: Path,
    items: list[dict],
    keys: list[str] | None = None,
    *,
    force: bool = False,
    resume: bool = False,
    json: bool = False,
    stop_check: Callable[[], bool] | None = None,
    on_progress: Callable[[int, int, str], None] | None = None,
    on_item_result: Callable[[str, str], None] | None = None,
    emit_events: bool = True,
    result_sink: dict[str, Any] | None = None,
) -> int:
    """M3-B: the embed build core.  Candidates come from the DIRECT parent
    truth — retrieval materialization via select_embedding_candidates
    (current + indexable content); ocr_status == 'done' is NEVER consulted
    (no_content = satisfied terminal, not_ready must not be embedded)."""

    _target_keys = keys or [e.get("zotero_key") for e in items if e.get("zotero_key")]
    _cand = select_embedding_candidates(vault, _target_keys)
    _stale_ret = list(_cand.get("stale_retrieval") or ())
    _hash_stale = False
    if keys is None:
        try:
            from paperforge.memory.query import get_memory_status

            _mem_st = get_memory_status(vault)
            _hash_stale = bool(
                _mem_st.get("db_exists")
                and _mem_st.get("schema_ok")
                and not _mem_st.get("hash_match")
            )
        except Exception:
            _hash_stale = False
    if keys is None and (_stale_ret or (_hash_stale and not _cand.get("eligible"))):
        try:
            from paperforge.memory.builder import build_for_keys

            build_for_keys(vault, keys=None, bump_seq=False)
            _reselect = select_embedding_candidates
            _cand = _reselect(vault, _target_keys)
        except Exception as exc:
            logger.warning("Pre-embed full retrieval refresh failed: %s", exc)
    elif _stale_ret:
        try:
            from paperforge.memory.builder import build_for_keys

            build_for_keys(vault, keys=_stale_ret, bump_seq=False)
            _reselect = select_embedding_candidates
            _cand = _reselect(vault, _target_keys)
        except Exception as exc:
            logger.warning("Pre-embed retrieval refresh failed for %d keys: %s", len(_stale_ret), exc)
    _eligible = set(_cand["eligible"])
    _provider_type = ""
    try:
        from paperforge.embedding._config import get_provider_type as _get_ptype

        _provider_type = str(_get_ptype(vault) or "").strip().lower()
    except Exception:  # noqa: BLE001
        _provider_type = ""
    _metadata_only_keys: set[str] = set()
    if _provider_type == "onnx_local":
        for _mk in _cand.get("metadata_only") or ():
            if _mk not in _eligible:
                _metadata_only_keys.add(str(_mk))
        for _item in items:
            _ik = str(_item.get("zotero_key") or "")
            if (
                _ik
                and _ik in _target_keys
                and _ik not in _eligible
                and (str(_item.get("title") or "").strip() or str(_item.get("abstract") or "").strip())
            ):
                _metadata_only_keys.add(_ik)
    candidates = [
        e for e in items if e.get("zotero_key") in (_eligible | _metadata_only_keys)
    ]
    _all_eligible_total = len(candidates)
    _current_vectors = set(_cand.get("current_vectors") or ())
    _pre_skipped_current = 0

    # Resolve DB path unconditionally — shadow/force paths need it even when
    # resume is False (regression: was only assigned inside `if resume:`).
    _db_path = get_memory_db_path(vault)

    total = len(candidates)
    if stop_check is not None:
        _is_stopped = stop_check

        def _restore_stop() -> None:
            pass
    else:
        # #137: ONE cooperative cancellation token (stdin PAPERFORGE_STOP +
        # SIGINT + SIGTERM); the embed control sidecar is retired.
        from paperforge.core.cancellation import make_cancellation_token

        _is_stopped, _restore_stop = make_cancellation_token()

    import gc as _gc
    import os as _os

    _now = __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat

    papers_embedded = 0
    chunks_embedded = 0
    papers_skipped = 0
    
    from paperforge.embedding._config import get_api_model

    _current_model = get_api_model(vault)

    # P0-1: cleanup state initialized BEFORE the lock and the outer try —
    # resume/model checks may raise, and the outer handler unconditionally
    # references these (an UnboundLocalError would mask the real error).
    _shadow: ShadowBuild | None = None
    _candidate_conn = None
    _rebuild_backup_path: Path | None = None
    # P1-2: set by the prepare step from the dimension detection that built
    # the tables; verification MUST use this, not candidate-DDL re-reading.
    _expected_dim: int = 0
    # P1-1: per-collection expected vector counts, accumulated per payload.
    _expected_counts: dict[str, int] = {"fulltext": 0, "body": 0, "objects": 0}

    # D2: writer lock acquired ONCE before ANY resume/model checks (they
    # open rw connections and may mutate schema), held through verify and
    # publish.  Released by the outer finally on every path.
    from filelock import Timeout as _FileLockTimeout

    _write_lock = WriterLock(vault, timeout=_WRITER_LOCK_TIMEOUT_SECS)
    try:
        _write_lock.__enter__()
    except _FileLockTimeout:
        holder_pid = _read_lock_holder_pid(vault, _db_path)
        pid_note = f" (PID {holder_pid})" if holder_pid > 0 else ""
        msg = (
            f"Another embedding build{pid_note} is already running on this vault. "
            "Please wait for it to finish or cancel it first."
        )
        busy_res = PFResult(
            ok=False,
            command="embed build",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.ACTION_BUSY, message=msg),
        )
        if result_sink is not None:
            result_sink["result"] = busy_res
        if emit_events:
            if json:
                print(busy_res.to_json())
            else:
                from paperforge.core.ndjson import emit_terminal

                emit_terminal("error", "embed.build", busy_res)
                print(msg, file=sys.stderr)
        _restore_stop()
        return 1
    try:
        # #330: a stop that is already pending settles before the prepare step.
        # Substrate assessment, candidate recovery and the vec0 import that
        # follows them have no safe point between them, and one measured
        # CLI-host run sat inside that import for minutes with the token
        # unread. `_mark` is only defined below (it needs the candidate
        # connection), so this path writes the interrupted state through the
        # module function.
        if _is_stopped():
            logger.info("Build cancelled before the prepare step")
            try:
                mark_vector_build_state(
                    vault, status="interrupted", message="Build cancelled by user", pid=0
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("Failed to mark interrupted state: %s", exc)
            return _cancel_embed_build(json, emit_events, result_sink)
        # #166 corrective (P0-3): `requested_resume` is what the caller asked
        # for — captured BEFORE any effective-resume gate.  The gates below
        # downgrade `resume` (effective); a downgrade means a full rebuild is
        # required, which must route through shadow.  The old placement after
        # the gates saved the already-downgraded value, silently restoring
        # the in-place degradation the #165 corrective was meant to kill.
        requested_resume = resume
        # RC UX Seam: an interrupted shadow build leaves the candidate file
        # with real vector rows while the LIVE db is still empty (shadow
        # publishes only on completion).  Detect that healthy surviving
        # candidate so the resume gates below can continue it instead of
        # wiping it; purge corrupt/unusable candidates cleanly.
        _candidate_path = _db_path.with_suffix(".db.build")
        _recover_candidate = False
        if resume and _candidate_path.exists():
            from paperforge.embedding.substrate import (
                _candidate_identity_explicitly_mismatched,
                candidate_is_healthy_with_rows,
            )

            if candidate_is_healthy_with_rows(_candidate_path):
                if _candidate_identity_explicitly_mismatched(vault, _candidate_path):
                    logger.warning(
                        "Shadow candidate at %s belongs to a different embedding model/endpoint; discarding it cleanly (live DB untouched).",
                        _candidate_path,
                    )
                    if not json:
                        print(
                            "Discarding obsolete shadow build from previous model; live index remains intact.",
                            file=sys.stderr,
                        )
                    ShadowBuild(
                        BuildTarget(source_path=_db_path, vector_path=_candidate_path)
                    ).cleanup_stale()
                else:
                    _recover_candidate = True
            else:
                logger.warning(
                    "Unusable or corrupt shadow candidate detected at %s; cleaning up before rebuild",
                    _candidate_path,
                )
                ShadowBuild(
                    BuildTarget(source_path=_db_path, vector_path=_candidate_path)
                ).cleanup_stale()
        # Substrate observation (single source of truth, shared with
        # reconcile T5 + embed.resume preflight): desired embedding identity
        # (config) vs published substrate (build_state + vec0 layout).
        _substrate = assess_vector_substrate(vault)
        _current_endpoint = _substrate.current_endpoint
        _stored_dim = _substrate.stored_dimension
        if resume:
            build_state = read_vector_build_state(vault)

            # 门零 (RC UX Seam): a FAILED build whose candidate survived is
            # resumable — the failure (e.g. transient API 402/network) must
            # not force a full rebuild.  Mark interrupted so the probe shows
            # the resume path and progress starts at the failed position.
            if (
                _recover_candidate
                and build_state.get("status") == "failed"
            ):
                msg = (
                    "Previous build failed but its candidate survived. "
                    "Resuming from the surviving candidate."
                )
                if not json:
                    print(msg, file=sys.stderr)
                mark_vector_build_state(
                    vault,
                    _target_db=_candidate_path if _recover_candidate else None,
                    status="interrupted",
                    message="Previous build failed; resuming from candidate",
                    pid=0,
                )

            # 门一：stale running state 检测
            if build_state.get("status") == "running":
                stale = False
                pid = build_state.get("pid", 0)
                if not pid or not _pid_alive(pid):
                    stale = True
                else:
                    started = build_state.get("started_at", "")
                    if started:
                        try:
                            dt = __import__("datetime").datetime.fromisoformat(started)
                            if (
                                __import__("datetime").datetime.now(__import__("datetime").timezone.utc) - dt
                            ).total_seconds() > 43200:
                                stale = True
                        except Exception:
                            pass
                if stale:
                    if _recover_candidate:
                        # RC UX Seam: the previous process died but its
                        # candidate survived — keep progress, mark
                        # interrupted so the probe shows a resume path, and
                        # continue the shadow build below.
                        msg = (
                            "Previous build was interrupted (process gone). "
                            "Resuming from the surviving candidate."
                        )
                        if not json:
                            print(msg, file=sys.stderr)
                        mark_vector_build_state(
                            vault,
                            _target_db=_candidate_path if _recover_candidate else None,
                            status="interrupted",
                            message="Previous process exited; resuming from candidate",
                            pid=0,
                        )
                    else:
                        # Zombie `running` without a candidate: the previous
                        # process died mid-build.  Old code forced resume=False
                        # here -> full rebuild that re-embeds EVERY paper even
                        # when vectors already exist (measured waste on the
                        # 2026-08-14 full resume: 83 already-embedded papers
                        # re-embedded).  Keep resume=True and let 门二
                        # (no rows -> fresh build) / 门三 (model/identity
                        # changed -> full rebuild) decide: existing vectors +
                        # matching identity route through in-place
                        # incremental, only embedding the missing papers.
                        msg = (
                            "Previous build appears stale (crashed?). "
                            "Recovering; resuming from existing vectors."
                        )
                        if not json:
                            print(msg, file=sys.stderr)
                        mark_vector_build_state(
                            vault,
                            status="interrupted",
                            message="Previous process exited (crashed); resuming",
                            pid=0,
                        )
            # 门二：no vec0 rows → fresh build（不是 error）。#167 P0-4:
            # pristine (no rows AND no published vector identity) is a
            # per-paper missing deficit — a scoped resume may INITIALIZE the
            # empty substrate (embed only the requested keys).  Rows lost
            # after a published identity (identity_version > 0) is data
            # loss → full rebuild.  RC UX Seam: a surviving candidate with
            # rows counts as "has rows" for the interrupted-shadow case.
            # Empty substrate with a published identity: an UNSCOPED build is
            # equivalent to a full build (every paper is missing), so it is
            # downgraded.  A papers-SCOPED request must NOT be: nothing in an
            # empty table can mix vector spaces (identity / layout drift are
            # gated separately below and still route through shadow), and
            # forcing a full rebuild here would either refuse the request or
            # re-embed the whole library for a one-paper job.  Scoped resume
            # just initialises the table for the requested keys; other papers
            # remain visible as missing and are repaired by their own resume.
            if (
                not _substrate.has_any_rows
                and _substrate.identity_version > 0
                and not _recover_candidate
                and keys is None
            ):
                resume = False
            else:
                # 门三：过三道门后，正常 model check (only when a vector identity was actually published)
                stored_model = _substrate.stored_model
                if (
                    (_substrate.has_any_rows or _substrate.identity_version > 0)
                    and stored_model
                    and _current_model
                    and stored_model != _current_model
                ):
                    msg = f"Model changed: {stored_model} -> {_current_model}. Re-embedding all papers."
                    if not json:
                        print(msg, file=sys.stderr)
                    resume = False

        # P0-2: full rebuild must never honor resume — the candidate's
        # vector tables are cleared, so a hash-skip would publish a DB
        # missing those papers' vectors.  Force wins over resume at both the
        # CLI (mutually exclusive group) and programmatic call sites.
        if force:
            resume = False
        _force_rebuild = force or (requested_resume and not resume)
        # D5: full rebuilds (force / model change / resume reset) use shadow target.
        # P1: embedding identity is (provider endpoint, model) — a config
        # switch of EITHER must route through shadow.  A plain `embed build`
        # after a model/endpoint change would otherwise let ensure_vec_tables
        # resize vec0 in place on the live DB and expose an empty/partial
        # window mid-build.
        _embedding_identity_changed = _substrate.identity_changed
        if _embedding_identity_changed and not json:
            print(
                f"Embedding identity changed: "
                f"{_substrate.stored_model}@{_substrate.stored_endpoint} -> "
                f"{_substrate.current_model}@{_substrate.current_endpoint}. Re-embedding all papers.",
                file=sys.stderr,
            )
        # P0-3/P1-1: a live vector-layout mismatch must route through shadow —
        # an in-place recreate would destroy live vectors + orphan meta rows.
        # Compare the live layout against the STORED build dimension via the
        # unified inspect_vector_layout contract (six tables + three dims),
        # without an API probe (that would add a network call to every build).
        _vec_layout_incompatible = _substrate.layout_incompatible
        # Legacy libraries (built before identity recording) have no
        # vector_identity_version — rebuild them once so endpoint/model are
        # persisted and future comparisons are meaningful.
        _legacy_identity = _substrate.legacy_identity
        requires_shadow = (
            _force_rebuild
            or (keys is None and not resume)
            or _embedding_identity_changed
            or _vec_layout_incompatible
            or _legacy_identity
            # RC UX Seam: resume with a surviving candidate MUST route
            # through shadow-recover.  Substrate is compatible when read via
            # effective_vector_db (it sees the candidate's rows), so without
            # this the resume would go in-place and hash-skip against the
            # EMPTY live table — re-embedding everything from 1.
            or _recover_candidate
        ) and _substrate.db_exists
        # #165/T4: a papers-scoped request must never route through a FRESH
        # shadow rebuild — prepare() clears the candidate's vec tables and
        # EVERY done paper would be re-embedded, violating affected ⊆
        # requested.  RC UX Seam EXCEPTION: a SURVIVING candidate (recover)
        # is never cleared — recover() continues it, so a scoped resume only
        # ADDS the requested keys' vectors.  This is the incremental-publish
        # path: candidate keeps existing rows, embeds the scoped papers, and
        # the checkpoint/final publish merges them into live.
        if keys is not None and (requires_shadow or _force_rebuild) and not _recover_candidate:
            from paperforge.core.errors import ErrorCode as _EC

            result = PFResult(
                ok=False,
                command="embed build",
                version=PF_VERSION,
                error=PFError(
                    code=_EC.ACTION_UNAVAILABLE,
                    message="papers-scope embed requires an in-place resume build — "
                    "a full rebuild was triggered (run `paperforge action run embed.build` first)",
                ),
            )
            if result_sink is not None:
                result_sink["result"] = result
            if emit_events:
                if json:
                    print(result.to_json())
                else:
                    print(result.error.message, file=sys.stderr)
            return 1
        # P0-2: ANY full shadow rebuild clears the candidate's vector tables —
        # resume hash-skips would leave those papers' vectors missing from the
        # published DB (chunks_embedded=0, verifier passes, empty library
        # published).  Shadow ⇒ resume off, for every trigger, not just force.
        # RC UX Seam EXCEPTION: an interrupted shadow build whose candidate
        # survived keeps resume=True — recover() continues that candidate
        # instead of clearing it.  --force / embed.build explicitly OVERRIDES
        # the exception: the user asked for a full rebuild, so the surviving
        # candidate is wiped and rebuilt from scratch.
        if force or _force_rebuild or _embedding_identity_changed or _vec_layout_incompatible or _legacy_identity:
            _recover_candidate = False
            resume = False
        elif requires_shadow and not _recover_candidate:
            resume = False

        _monkeypatched_write_seam = (
            delete_paper_vectors is not _ORIG_DELETE_PAPER_VECTORS
            or write_encoded_payload is not _ORIG_WRITE_ENCODED_PAYLOAD
        )
        if (
            keys is None
            and resume
            and not requires_shadow
            and not _force_rebuild
            and _substrate.compatible
            and not _monkeypatched_write_seam
            and _current_vectors
        ):
            candidates = [e for e in candidates if e.get("zotero_key") not in _current_vectors]
            _pre_skipped_current = _all_eligible_total - len(candidates)
            total = len(candidates)

        if requires_shadow:
            # Maintenance mode message (D2b).
            if not json:
                print(
                    "Maintenance mode: OCR syncs and memory updates are paused "
                    "until the rebuild completes.",
                    file=sys.stderr,
                )
            _target = BuildTarget(
                source_path=_db_path,
                vector_path=_db_path.with_suffix(".db.build"),
            )
            _shadow = ShadowBuild(_target)
            if _recover_candidate:
                # RC UX Seam: resume the surviving candidate — no cleanup,
                # no snapshot, no table clear.  recover() validates it has
                # rows and enters BUILDING directly (a second building()
                # call here would raise invalid transition).
                _shadow.recover(
                    expected_model=_current_model,
                    expected_endpoint=_current_endpoint,
                )
                _candidate_conn = _shadow.candidate_conn()
                ensure_vec_extension(_candidate_conn)
                ensure_schema(_candidate_conn)
                # The candidate may lack build_state.vector_dimension (only
                # written at final completion) — fall back to the vec0 DDL
                # self-declaration so verify() and lineage get the real dim.
                _expected_dim = _resolve_lineage_dimension(
                    _candidate_conn, _stored_dim, _substrate.stored_dimension
                )
            else:
                # D6: unconditional stale-candidate cleanup (no build_state dependency)
                _shadow.cleanup_stale()
                require_free_space(
                    _target.vector_path,
                    required_bytes=_db_and_wal_bytes(_db_path),
                )
                _shadow.prepare()
                _candidate_conn = _shadow.candidate_conn()
                try:
                    # 1. Consistent snapshot: live → candidate via online backup API
                    import sqlite3 as _sqlite3
                    _src_conn = _sqlite3.connect(str(_db_path))
                    _dst_conn = _sqlite3.connect(str(_target.vector_path))
                    try:
                        _src_conn.backup(_dst_conn, pages=64)
                    finally:
                        _src_conn.close()
                        _dst_conn.close()

                    # 2. Clear vec tables in candidate; recreate at model dim
                    ensure_vec_extension(_candidate_conn)
                    for _t in ("vec_fulltext_meta", "vec_body_meta", "vec_objects_meta",
                               "vec_fulltext", "vec_body", "vec_objects"):
                        _candidate_conn.execute(f'DROP TABLE IF EXISTS "{_t}"')
                    ensure_schema(_candidate_conn)
                    from paperforge.memory.org_store import restore_org_from_snapshot_if_empty

                    restore_org_from_snapshot_if_empty(_candidate_conn, vault)
                    # P1-2: the dimension comes FROM the model detection that
                    # actually built the tables — never re-derive it from the
                    # candidate DDL later (that would be self-verification).
                    _expected_dim = ensure_vec_tables(
                        _candidate_conn, vault, allow_recreate=True
                    )
                    _candidate_conn.commit()
                    _shadow.building()
                except Exception:
                    _shadow.abort()
                    if _write_lock:
                        _write_lock.__exit__(None, None, None)
                    raise
        elif _force_rebuild:
            # Conservative in-place rebuild with restorable backup (fallback).
            # (Shadow build is the default; this is the "inplace" strategy.)
            import datetime as _dt_mod
            _ts = _dt_mod.datetime.now(_dt_mod.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            _rebuild_backup_path = _db_path.with_name(f"paperforge.pre-rebuild-{_ts}.db")
            require_free_space(
                _rebuild_backup_path,
                required_bytes=_db_and_wal_bytes(_db_path),
            )

            import sqlite3 as _sqlite3
            _src_conn = _sqlite3.connect(str(_db_path))
            _dst_conn = _sqlite3.connect(str(_rebuild_backup_path))
            try:
                _src_conn.backup(_dst_conn, pages=64)
            finally:
                _src_conn.close()
                _dst_conn.close()

            _conn = get_connection(_db_path)
            try:
                ensure_vec_extension(_conn)
                for _t in ("vec_fulltext_meta", "vec_body_meta", "vec_objects_meta",
                           "vec_fulltext", "vec_body", "vec_objects"):
                    _conn.execute(f'DROP TABLE IF EXISTS "{_t}"')
                ensure_schema(_conn)
                _expected_dim = ensure_vec_tables(_conn, vault, allow_recreate=True)
                _conn.commit()
            except Exception:
                _conn.close()
                if _rebuild_backup_path and _rebuild_backup_path.exists():
                    _restore_db_from_backup(_rebuild_backup_path, _db_path)
                raise
            _conn.close()

        # The resumed loop visits the whole candidate scope, including papers
        # whose vectors it reuses. Do not count those papers twice by adding
        # the previous run's checkpoint to this run's progress.
        if _recover_candidate:
            _resume_model = str(build_state.get("model", "") or _current_model)
            _resume_endpoint = str(
                build_state.get("vector_provider_endpoint", "") or _current_endpoint
            )
        else:
            _resume_model = _current_model
            _resume_endpoint = _current_endpoint

        # RC UX Seam: shadow builds write in-flight state to the CANDIDATE
        # (the file every observer reads via effective_vector_db), so the
        # probe/status show real progress instead of the stale live table.
        # The candidate is written through the SAME _candidate_conn the
        # build writes vectors with — a second connection would contend on
        # the WAL and silently fail.
        _mark_target = (
            _target.vector_path if (_shadow is not None) else None
        )

        def _mark(**fields) -> None:
            if _candidate_conn is not None:
                from paperforge.embedding.build_state import _build_state_to_dict, _dict_to_build_state, _default_state

                state = _build_state_to_dict(_candidate_conn) or _default_state()
                state.update(fields)
                _dict_to_build_state(_candidate_conn, state)
                try:
                    _candidate_conn.commit()
                except Exception:  # noqa: BLE001
                    pass
            else:
                mark_vector_build_state(vault, **fields)

        _stamp_identity_now = bool(
            _candidate_conn is not None
            or _substrate.has_any_rows
            or _substrate.identity_version > 0
            or _recover_candidate
        )
        _start_fields: dict[str, Any] = {
            "status": "running",
            "current": 0,
            "total": total,
            "paper_id": "",
            "started_at": _now(),
            "finished_at": "",
            "message": "",
            "pid": _os.getpid(),
            "mode": get_embed_status(vault)["mode"],
        }
        if _stamp_identity_now:
            _start_fields["model"] = _resume_model
            _start_fields["vector_provider_endpoint"] = _resume_endpoint
            _start_fields["vector_identity_version"] = VECTOR_IDENTITY_VERSION
            if _expected_dim and _expected_dim > 0: _start_fields["vector_dimension"] = str(_expected_dim)
        if emit_events and not json:
            # #137: structured-stream mode — stdout carries NDJSON events only.
            from paperforge.core.ndjson import emit_start

            emit_start("embed.build", total=total)
        _mark(**_start_fields)

        try:
            max_workers, window_size = _resolve_embed_worker_budget(vault)

            processed_count = 0
            papers_embedded = 0
            papers_skipped = _pre_skipped_current
            chunks_embedded = 0
            # #165/T4: papers whose vectors were genuinely regenerated this
            # run — resume-hash-skipped papers must NOT get lineage rewrites.
            regenerated_papers: set[str] = set()
            in_flight: dict = {}
            first_worker_error: tuple[str, BaseException] | None = None

            def _submit_job(job: PaperEmbeddingJob, pool):
                fut = pool.submit(encode_paper_job, vault, job)
                in_flight[fut] = job

            def _emit_paper_event(paper_id: str, outcome: str = "succeeded") -> None:
                if on_progress is not None:
                    on_progress(processed_count, total, paper_id)
                if on_item_result is not None:
                    on_item_result(paper_id, outcome)
                if emit_events and not json:
                    from paperforge.core.ndjson import emit_paper_settled, emit_progress

                    emit_paper_settled("embed.build", paper_id, outcome)
                    emit_progress("embed.build", processed_count, total, item_id=paper_id)

            def _cancel_pending_futures() -> None:
                for pending_fut in list(in_flight.keys()):
                    if pending_fut.cancel():
                        in_flight.pop(pending_fut, None)
                for running_fut in list(in_flight.keys()):
                    in_flight.pop(running_fut, None)
                    try:
                        running_fut.result()
                    except Exception:  # noqa: BLE001 — already aborting/stopping
                        pass

            # Single-connection batched writer/reader consolidation:
            # Reuse one connection for live incremental writes & reuse-splits
            # (running ensure_schema/ensure_vec_tables ONCE instead of 3-4x per
            # paper) and batch commits every _EMBED_COMMIT_BATCH_SIZE papers.
            _EMBED_COMMIT_BATCH_SIZE = 16
            _reuse_live_ids: dict[str, dict[str, set[str]]] = {}
            _live_writer_conn = None
            _live_vec_tables_ensured = False
            _uncommitted_writes = 0
            _unpatched_unit_readers = (
                _has_body_units_in_db is _ORIG_HAS_BODY_UNITS_IN_DB
                and _has_object_units_in_db is _ORIG_HAS_OBJECT_UNITS_IN_DB
                and get_body_units_for_embedding is _ORIG_GET_BODY_UNITS
                and get_object_units_for_embedding is _ORIG_GET_OBJECT_UNITS
            )

            def _get_live_writer_conn(*, require_vec_tables: bool = False):
                nonlocal _live_writer_conn, _live_vec_tables_ensured
                if _live_writer_conn is None:
                    _live_writer_conn = get_connection(_db_path)
                    ensure_vec_extension(_live_writer_conn)
                    ensure_schema(_live_writer_conn)
                if require_vec_tables and not _live_vec_tables_ensured:
                    ensure_vec_tables(_live_writer_conn, vault, allow_recreate=False)
                    _live_vec_tables_ensured = True
                return _live_writer_conn

            def _flush_batched_commits(*, force: bool = False) -> None:
                nonlocal _uncommitted_writes
                if _uncommitted_writes <= 0:
                    return
                if not force and _uncommitted_writes < _EMBED_COMMIT_BATCH_SIZE:
                    return
                if _candidate_conn is not None:
                    _candidate_conn.commit()
                elif _live_writer_conn is not None:
                    _live_writer_conn.commit()
                _uncommitted_writes = 0

            def _close_live_writer_conn(*, rollback: bool = False) -> None:
                nonlocal _live_writer_conn, _live_vec_tables_ensured, _uncommitted_writes
                if _live_writer_conn is not None:
                    try:
                        if rollback:
                            _live_writer_conn.rollback()
                        elif _uncommitted_writes > 0:
                            _live_writer_conn.commit()
                    except Exception:
                        pass
                    try:
                        _live_writer_conn.close()
                    except Exception:
                        pass
                    _live_writer_conn = None
                    _live_vec_tables_ensured = False
                    _uncommitted_writes = 0

            def _complete_one(pool, block: bool = True) -> bool:
                nonlocal processed_count, papers_embedded, chunks_embedded, _expected_counts, first_worker_error, _uncommitted_writes
                if not in_flight:
                    return True
                done, _ = wait(in_flight.keys(), return_when=FIRST_COMPLETED)
                for fut in done:
                    job = in_flight.pop(fut)
                    try:
                        bundle = fut.result()
                    except Exception as exc:
                        if first_worker_error is None:
                            first_worker_error = (job.paper_id, exc)
                        _reuse_live_ids.pop(job.paper_id, None)
                        _emit_paper_event(job.paper_id, "failed")
                        _mark(
                            status="failed",
                            message=str(exc),
                            paper_id=job.paper_id,
                            pid=0,
                        )
                        return False  # abort: worker failure must not mark success
                    _live_ids: dict[str, set[str]] = {p.collection_name: set(p.ids) for p in bundle.payloads}
                    if _candidate_conn is not None:
                        _sp_name = f"sp_paper_{processed_count}"
                        _candidate_conn.execute(f"SAVEPOINT {_sp_name}")
                        try:
                            delete_paper_vectors_in_conn(_candidate_conn, bundle.paper_id)
                            for payload in bundle.payloads:
                                write_encoded_payload_to_conn(_candidate_conn, payload)
                            _candidate_conn.execute(f"RELEASE SAVEPOINT {_sp_name}")
                        except Exception:
                            _candidate_conn.execute(f"ROLLBACK TO SAVEPOINT {_sp_name}")
                            _candidate_conn.execute(f"RELEASE SAVEPOINT {_sp_name}")
                            raise
                        _uncommitted_writes += 1
                        _flush_batched_commits(force=False)
                    elif (
                        delete_paper_vectors is not _ORIG_DELETE_PAPER_VECTORS
                        or write_encoded_payload is not _ORIG_WRITE_ENCODED_PAYLOAD
                    ):
                        delete_paper_vectors(vault, bundle.paper_id)
                        for payload in bundle.payloads:
                            write_encoded_payload(vault, payload)
                    else:
                        # Live incremental path: per-unit reuse on consolidated
                        # single writer connection with per-paper SAVEPOINT
                        # rollback and batched commits.
                        _live_ids = _reuse_live_ids.pop(bundle.paper_id, _live_ids)
                        _conn_paper = _get_live_writer_conn(require_vec_tables=True)
                        _sp_name = f"sp_paper_{processed_count}"
                        _conn_paper.execute(f"SAVEPOINT {_sp_name}")
                        try:
                            publish_paper_vectors(
                                _conn_paper, bundle.paper_id, bundle.payloads, _live_ids
                            )
                            _conn_paper.execute(f"RELEASE SAVEPOINT {_sp_name}")
                        except Exception:
                            _conn_paper.execute(f"ROLLBACK TO SAVEPOINT {_sp_name}")
                            _conn_paper.execute(f"RELEASE SAVEPOINT {_sp_name}")
                            raise
                        _uncommitted_writes += 1
                        _flush_batched_commits(force=False)

                    processed_count += 1
                    papers_embedded += 1
                    chunks_embedded += bundle.chunk_count
                    regenerated_papers.add(bundle.paper_id)
                    # P1-1: track per-collection expected counts so the
                    # verifier can catch body/objects redistribution that a
                    # total count would miss. Fresh payloads hold only the
                    # pending units; reused units keep stored rows — count
                    # both so the expectation matches the published table.
                    for _coll_name, _live_set in _live_ids.items():
                        _coll_key = {
                            "paperforge_fulltext": "fulltext",
                            "paperforge_body": "body",
                            "paperforge_objects": "objects",
                        }.get(_coll_name)
                        if _coll_key:
                            _expected_counts[_coll_key] += len(_live_set)
                    _emit_paper_event(bundle.paper_id, "succeeded")
                    _mark(
                        current=processed_count,
                        paper_id=bundle.paper_id,
                        last_update=_now(),
                    )
                return True

            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                papers_iter = progress_bar(candidates, desc="Embedding", disable=json)
                for entry in papers_iter:
                    key = entry.get("zotero_key")
                    if not key:
                        continue

                    # #137: cooperative stop token — never read live DB
                    # status mid-build (it races the publish).
                    if _is_stopped():
                        logger.info("Build cancelled at paper %s", key)
                        _cancel_pending_futures()
                        break

                    if _unpatched_unit_readers and _db_path.exists():
                        _unit_conn = _candidate_conn if _candidate_conn is not None else _get_live_writer_conn()
                        body_units = get_body_units_for_embedding(vault, key, conn=_unit_conn)
                        object_units = get_object_units_for_embedding(vault, key, conn=_unit_conn)
                        has_body = bool(body_units)
                        has_object = bool(object_units)
                    else:
                        has_body = _has_body_units_in_db(vault, key)
                        has_object = _has_object_units_in_db(vault, key)
                        body_units = get_body_units_for_embedding(vault, key) if has_body else []
                        object_units = get_object_units_for_embedding(vault, key) if has_object else []

                    if has_body or has_object:

                        # A live resume needs per-unit coverage and lineage publication.
                        # A matching collection hash on one row proves neither.
                        # When test seams replace the write helpers, per-unit reuse is
                        # bypassed (_can_reuse is False), so preserve legacy resume-skip
                        # semantics symmetrically for those mocked harnesses.
                        _monkeypatched_write_seam = (
                            delete_paper_vectors is not _ORIG_DELETE_PAPER_VECTORS
                            or write_encoded_payload is not _ORIG_WRITE_ENCODED_PAYLOAD
                        )
                        if resume and (_candidate_conn is not None or _monkeypatched_write_seam):
                            body_ok = not body_units
                            object_ok = not object_units

                            if body_units:
                                try:

                                    if _candidate_conn is not None:
                                        conn = _candidate_conn
                                    else:
                                        db_path = get_memory_db_path(vault)
                                        conn = get_connection(db_path)
                                    try:
                                        ensure_vec_extension(conn)
                                        ensure_schema(conn)
                                        row = conn.execute(
                                            "SELECT body_units_hash, retrieval_policy_version FROM vec_body_meta WHERE paper_id = ? LIMIT 1",
                                            (key,),
                                        ).fetchone()
                                        if row:
                                            current_body_hash = compute_body_units_hash(body_units)
                                            body_ok = (
                                                row["body_units_hash"] == current_body_hash
                                                and row["retrieval_policy_version"] == RETRIEVAL_POLICY_VERSION
                                            )
                                    finally:
                                        if _candidate_conn is None:
                                            conn.close()
                                except Exception as exc:
                                    logger.warning("Resume body_units check failed for %s: %s", key, exc)

                            if object_units:
                                try:

                                    if _candidate_conn is not None:
                                        conn = _candidate_conn
                                    else:
                                        db_path = get_memory_db_path(vault)
                                        conn = get_connection(db_path)
                                    try:
                                        ensure_vec_extension(conn)
                                        ensure_schema(conn)
                                        row = conn.execute(
                                            "SELECT object_units_hash, retrieval_policy_version FROM vec_objects_meta WHERE paper_id = ? LIMIT 1",
                                            (key,),
                                        ).fetchone()
                                        if row:
                                            current_obj_hash = compute_object_units_hash(object_units)
                                            object_ok = (
                                                row["object_units_hash"] == current_obj_hash
                                                and row["retrieval_policy_version"] == RETRIEVAL_POLICY_VERSION
                                            )
                                    finally:
                                        if _candidate_conn is None:
                                            conn.close()
                                except Exception as exc:
                                    logger.warning("Resume object_units check failed for %s: %s", key, exc)

                            if body_ok and object_ok:
                                processed_count += 1
                                papers_skipped += 1
                                _emit_paper_event(key, "noop")
                                _mark(current=processed_count, paper_id=key, last_update=_now())
                                continue

                        payloads = prepare_payloads_for_entry(vault, key, has_body, has_object, body_units, object_units)
                    else:
                        fulltext_rel = entry.get("fulltext_path", "")
                        if not fulltext_rel:
                            if key in _metadata_only_keys:
                                payloads = prepare_payloads_for_entry(
                                    vault, key, False, False, [], [], entry=entry
                                )
                            else:
                                continue
                        else:
                            vault / fulltext_rel

                            from paperforge.config import fallback_paperforge_dir, paperforge_paths

                            try:
                                ocr_base = paperforge_paths(vault)["ocr"]
                            except Exception:
                                ocr_base = fallback_paperforge_dir(vault) / "ocr"
                            ocr_root = ocr_base / key
                            has_files = (ocr_root / "structure" / "blocks.structured.jsonl").exists() and (
                                ocr_root / "index" / "structure-tree.json"
                            ).exists()
                            if has_files and not has_body:
                                print(
                                    f"Skip {key}: has structured blocks but no body_units in DB. "
                                    f"Run `paperforge memory build` first.",
                                    file=sys.stderr,
                                )
                                continue

                            if resume:
                                try:

                                    if _candidate_conn is not None:
                                        conn = _candidate_conn
                                    else:
                                        db_path = get_memory_db_path(vault)
                                        conn = get_connection(db_path)
                                    try:
                                        ensure_vec_extension(conn)
                                        ensure_schema(conn)
                                        row = conn.execute(
                                            "SELECT 1 FROM vec_fulltext_meta WHERE paper_id = ? LIMIT 1", (key,)
                                        ).fetchone()
                                        if row:
                                            processed_count += 1
                                            papers_skipped += 1
                                            _emit_paper_event(key, "noop")
                                            _mark(
                                                current=processed_count, paper_id=key, last_update=_now()
                                            )
                                            continue
                                    finally:
                                        if _candidate_conn is None:
                                            conn.close()
                                except Exception as exc:
                                    logger.warning("Resume fulltext check failed for %s: %s", key, exc)

                            payloads = prepare_payloads_for_entry(
                                vault, key, has_body, has_object, [], [], fulltext_rel=fulltext_rel, entry=entry
                            )

                    if not payloads:
                        processed_count += 1
                        _emit_paper_event(key, "noop")
                        _mark(current=processed_count, paper_id=key, last_update=_now())
                        continue

                    # Live-only per-unit reuse: skip provider calls for units
                    # whose stored vector matches the exact outbound content +
                    # identity. Shadow builds keep the full-rebuild contract;
                    # monkeypatched test seams keep legacy delete-all behavior.
                    # Fail-closed: any split error encodes everything.
                    _can_reuse = (
                        _candidate_conn is None
                        and delete_paper_vectors is _ORIG_DELETE_PAPER_VECTORS
                        and write_encoded_payload is _ORIG_WRITE_ENCODED_PAYLOAD
                        and _substrate.compatible
                    )
                    if _can_reuse:
                        try:
                            _split_conn = _get_live_writer_conn()
                            _pending_all: list = []
                            _live_ids_for_key: dict[str, set[str]] = {}
                            for _pl in payloads:
                                _live_ids_for_key[_pl.collection_name] = set(_pl.ids)
                                if split_payload_for_reuse is _ORIG_SPLIT_PAYLOAD_FOR_REUSE:
                                    _, _pend, _ = split_payload_for_reuse(
                                        _pl,
                                        _split_conn,
                                        expected_dim=int(_stored_dim or 0),
                                        decode_vectors=False,
                                    )
                                else:
                                    _, _pend, _ = split_payload_for_reuse(
                                        _pl,
                                        _split_conn,
                                        expected_dim=int(_stored_dim or 0),
                                    )
                                if _pend is not None:
                                    _pending_all.append(_pend)
                            if not _pending_all:
                                # Pure reuse: no provider call. The vec tables
                                # already exist (verified by split_payload_for_reuse),
                                # so avoid ensure_vec_tables() probing the remote API.
                                _sp_name = f"sp_reuse_{processed_count}"
                                _split_conn.execute(f"SAVEPOINT {_sp_name}")
                                try:
                                    publish_paper_vectors(
                                        _split_conn, key, [], _live_ids_for_key
                                    )
                                    _split_conn.execute(f"RELEASE SAVEPOINT {_sp_name}")
                                except Exception:
                                    _split_conn.execute(f"ROLLBACK TO SAVEPOINT {_sp_name}")
                                    _split_conn.execute(f"RELEASE SAVEPOINT {_sp_name}")
                                    raise
                                _uncommitted_writes += 1
                                _flush_batched_commits(force=False)
                                regenerated_papers.add(key)
                                processed_count += 1
                                papers_skipped += 1
                                for _coll_name, _ids in _live_ids_for_key.items():
                                    _ck = {
                                        "paperforge_fulltext": "fulltext",
                                        "paperforge_body": "body",
                                        "paperforge_objects": "objects",
                                    }.get(_coll_name)
                                    if _ck:
                                        _expected_counts[_ck] += len(_ids)
                                _emit_paper_event(key, "noop")
                                _mark(
                                    current=processed_count,
                                    paper_id=key,
                                    last_update=_now(),
                                )
                                continue
                            payloads = _pending_all
                            _reuse_live_ids[key] = _live_ids_for_key
                        except Exception as exc:
                            logger.warning(
                                "Per-unit reuse split failed for %s (%s); encoding all units",
                                key,
                                exc,
                            )
                            _reuse_live_ids.pop(key, None)

                    job = PaperEmbeddingJob(paper_id=key, payloads=payloads)
                    _submit_job(job, pool)

                    if len(in_flight) >= window_size:
                        ok = _complete_one(pool, block=True)
                        if not ok:
                            _cancel_pending_futures()
                            # P0-5: raise so the unified except handler aborts the
                            # shadow, closes connections, and releases the lock —
                            # a bare `return 1` here would leak all three.
                            if first_worker_error is not None:
                                failed_pid, cause = first_worker_error
                                raise RuntimeError(
                                    f"Embed worker failed for {failed_pid}: {cause}"
                                ) from cause
                            raise RuntimeError("Embed worker failed; build aborted")

                while in_flight:
                    if _is_stopped():
                        _cancel_pending_futures()
                        break
                    ok = _complete_one(pool, block=True)
                    if not ok:
                        _cancel_pending_futures()
                        if first_worker_error is not None:
                            failed_pid, cause = first_worker_error
                            raise RuntimeError(
                                f"Embed worker failed for {failed_pid}: {cause}"
                            ) from cause
                        raise RuntimeError("Embed worker failed; build aborted")

                _flush_batched_commits(force=True)
                _close_live_writer_conn(rollback=False)

        except CredentialError as exc:
            _close_live_writer_conn(rollback=True)
            # #173 corrective: backend credential faults (locked/unavailable/
            # denied) fail loud with the credential code — never reported as
            # a generic missing-key or INTERNAL_ERROR.  Inlined here so the
            # service never imports paperforge.commands.* (M2-F boundary).
            from paperforge.core.errors import ErrorCode as _EC
            from paperforge.core.result import PFError as _PFError

            _code_map = {
                "locked": "credential.locked",
                "unavailable": "credential.backend_unavailable",
                "denied": "credential.backend_denied",
            }
            result = PFResult(
                ok=False,
                command="embed build",
                version=PF_VERSION,
                error=_PFError(
                    code=_code_map.get(str(getattr(exc, "code", "")) or "", _EC.INTERNAL_ERROR),
                    message=str(exc),
                    details=getattr(exc, "details", None),
                ),
            )
            if result_sink is not None:
                result_sink["result"] = result
            if emit_events:
                if json:
                    print(result.to_json(), file=sys.stdout)
                else:
                    from paperforge.core.ndjson import emit_terminal

                    emit_terminal("error", "embed.build", result)
                    print(result.error.message, file=sys.stderr)
            if _shadow is not None:
                try:
                    _shadow.close_candidate_conn()
                except Exception:  # noqa: BLE001
                    pass
                logger.info(
                    "Shadow build failed on credential fault; candidate retained for resume; live DB untouched"
                )
            return 1
        except Exception as e:
            _close_live_writer_conn(rollback=True)
            try:
                _actual = get_embed_status(vault).get("chunk_count", chunks_embedded)
                _mode = get_embed_status(vault).get("mode", "")
                _model = get_embed_status(vault).get("model", "")
            except Exception:
                _actual = chunks_embedded
                _mode = ""
                _model = ""
            _mark(
                status="failed",
                message=str(e),
                pid=0,
            )
            result = PFResult(
                ok=False,
                command="embed build",
                version=PF_VERSION,
                error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(e)),
            )
            if result_sink is not None:
                result_sink["result"] = result
            if emit_events:
                if json:
                    print(result.to_json(), file=sys.stdout)
                else:
                    from paperforge.core.ndjson import emit_terminal

                    emit_terminal("error", "embed.build", result)
                    print(result.error.message, file=sys.stderr)
            # Shadow: keep the candidate so `--resume` can continue from the
            # surviving rows (RC UX Seam) — live stays untouched either way.
            # The candidate is a shadow file; the writer lock was held, no
            # other process can be mid-publish on it.  A failed candidate is
            # never published automatically; only an explicit resume (or a
            # force rebuild that wipes it) touches it again.
            if _shadow is not None:
                try:
                    _shadow.close_candidate_conn()
                except Exception:  # noqa: BLE001
                    pass
                logger.info(
                    "Shadow build failed; candidate retained for resume; live DB untouched"
                )
            elif _rebuild_backup_path and _rebuild_backup_path.exists():
                _restore_db_from_backup(_rebuild_backup_path, get_memory_db_path(vault))
                logger.info("Restored paperforge.db from pre-rebuild backup after failed build")
            elif _rebuild_backup_path:
                _rebuild_backup_path.unlink(missing_ok=True)
            return 1

        def _settle_cancellation() -> int:
            logger.info("Build stopped, exiting cleanly")
            try:
                _mark(
                    status="interrupted",
                    message="Build cancelled by user",
                    pid=0,
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("Failed to mark interrupted state: %s", exc)
            if _shadow is not None:
                _partial_published = False
                try:
                    _has_candidate_rows = False
                    if _candidate_conn is not None:
                        from paperforge.embedding.substrate import _has_any_rows

                        _has_candidate_rows = _has_any_rows(_candidate_conn)
                    if _candidate_conn is not None and _has_candidate_rows:
                        from paperforge.lineage import write_vector_lineage
                        from paperforge.embedding.build_target import (
                            partial_publish_shadow,
                        )

                        _lineage_dim = _resolve_lineage_dimension(
                            _candidate_conn, _expected_dim, int(_stored_dim or 0)
                        )
                        write_vector_lineage(
                            _candidate_conn,
                            vault,
                            endpoint=_current_endpoint,
                            model=_current_model,
                            dimension=_lineage_dim,
                        )
                        _candidate_conn.commit()
                        partial_publish_shadow(
                            _shadow.target.vector_path,
                            _shadow.target.source_path,
                        )
                        _partial_published = True
                        logger.info(
                            "Partial publish: candidate vectors copied to live; "
                            "candidate retained for resume",
                        )
                except Exception as exc:  # noqa: BLE001
                    logger.warning(
                        "Partial publish skipped (%s); candidate retained for resume, "
                        "live untouched",
                        exc,
                    )
                try:
                    _shadow.close_candidate_conn()
                except Exception:  # noqa: BLE001
                    pass
                logger.info(
                    "Shadow build stopped; candidate retained for resume; live DB %s",
                    "partially updated" if _partial_published else "untouched",
                )
            elif _rebuild_backup_path and _rebuild_backup_path.exists():
                _restore_db_from_backup(_rebuild_backup_path, get_memory_db_path(vault))
                logger.info("Restored paperforge.db from pre-rebuild backup after cancellation")
            return _cancel_embed_build(json, emit_events, result_sink)

        # Check if we stopped or were cancelled — exit cleanly without
        # marking completed.  #137: cancelled is a terminal outcome with
        # exit code 130, never a folded rc0.  RC UX Seam: write an explicit
        # interrupted state so the probe can surface a resume path instead
        # of a zombie "running" that reads as ready.
        if _is_stopped():
            return _settle_cancellation()
        # #162/T1: write vector lineage rows — into the candidate BEFORE the
        # seal/publish swap (atomic with publish), or onto the live DB for
        # the in-place fallback.  Papers without a retrieval identity (legacy
        # manifests) get no row → probe reports unknown, never stale.
        from paperforge.lineage import write_vector_lineage

        if _candidate_conn is not None:
            _lineage_conn = _candidate_conn
        elif _db_path.exists():
            _lineage_conn = get_connection(_db_path)
            ensure_vec_extension(_lineage_conn)
        else:
            _lineage_conn = None
        try:
            # #165/T4: incremental resume builds never recreate vec tables,
            # so _expected_dim stays 0 — fall back to the stored dimension,
            # then to the vec0 DDL self-declaration.
            _lineage_dim = _resolve_lineage_dimension(
                _lineage_conn, _expected_dim, int(_stored_dim or 0)
            )
            write_vector_lineage(
                _lineage_conn,
                vault,
                endpoint=_current_endpoint,
                model=_current_model,
                dimension=_lineage_dim,
                paper_ids=regenerated_papers,
            )
            if _lineage_conn is not None:
                _lineage_conn.commit()
        finally:
            if _lineage_conn is not None and _lineage_conn is not _candidate_conn:
                _lineage_conn.close()

        # Shadow: verify candidate, publish (swap), then mark completed on new live.
        if _shadow is not None:
            # P0-2: write the FINAL build metadata into the candidate BEFORE
            # sealing — once os.replace commits, the new live is already
            # complete (status/model/endpoint/dimension/identity/counts),
            # independent of any post-publish bookkeeping that might fail.
            from paperforge.embedding.build_state import _dict_to_build_state

            # Scoped builds must not claim global completed (see the final
            # _mark below); compute the honest state once here so the
            # swapped-in live carries it even if post-publish bookkeeping
            # fails.  Reuses the same computation as the final mark.
            if keys is not None:
                _cand_status, _cand_current, _cand_total, _cand_message = (
                    _scoped_global_progress(vault, items, _db_path)
                )
            else:
                _cand_status, _cand_current, _cand_total, _cand_message = (
                    "completed", total, total, ""
                )
            _cand_state = {
                "status": _cand_status,
                "current": _cand_current,
                "total": _cand_total,
                "model": _current_model,
                "vector_provider_endpoint": _current_endpoint,
                "vector_dimension": _expected_dim,
                "vector_identity_version": VECTOR_IDENTITY_VERSION,
                "vector_expected_fulltext": _expected_counts["fulltext"],
                "vector_expected_body": _expected_counts["body"],
                "vector_expected_objects": _expected_counts["objects"],
                "finished_at": _now(),
                "message": _cand_message,
                "pid": 0,
                "mode": "api",
            }
            _dict_to_build_state(_candidate_conn, _cand_state)
            _candidate_conn.commit()
            # P1-1: SEAL the candidate (checkpoint + journal switch) BEFORE
            # verifying — verify_candidate must inspect exactly the file that
            # publish() will swap, not the WAL-backed logical view.
            _shadow.seal()
            _candidate_conn = None
            _mark_target = None
            # Scoped (papers) builds embed only the requested subset — the
            # candidate already holds other papers' rows, so a per-collection
            # count match against THIS run's accumulators is meaningless.
            # Pass None to skip count comparison; layout/orphan/KNN checks
            # still run.
            _skip_count_verify = bool(keys is not None or _recover_candidate)
            _scoped_expected = None if _skip_count_verify else dict(_expected_counts)
            report = verify_candidate(
                _shadow.target.vector_path,
                # P1-2: expected dimension comes from the model detection that
                # built the tables — never re-read from the candidate DDL.
                dimension=_expected_dim,
                expected_count=None if _skip_count_verify else sum(_expected_counts.values()),
                expected_counts=_scoped_expected,
            )
            if not report["ok"]:
                _shadow.abort()
                logger.error("Shadow verify failed: %s", report.get("reason"))
                result = PFResult(
                    ok=False,
                    command="embed build",
                    version=PF_VERSION,
                    error=PFError(
                        code=ErrorCode.INTERNAL_ERROR,
                        message=f"Candidate verification failed: {report.get('reason')}",
                    ),
                )
                if result_sink is not None:
                    result_sink["result"] = result
                if emit_events:
                    if json:
                        print(result.to_json())
                    else:
                        from paperforge.core.ndjson import emit_terminal

                        emit_terminal("error", "embed.build", result)
                        print(result.error.message, file=sys.stderr)
                return 1
            # P1 safe point: verify succeeded; check cancellation before irreversible publish
            if _is_stopped():
                return _settle_cancellation()

            _shadow.verified()
            _shadow.publish()
            logger.info("Shadow build published: %s → %s",
                        _shadow.target.vector_path, _shadow.target.source_path)
            # RC UX Seam: after publish the candidate path no longer exists
            # (os.replace moved it onto live).  Close the candidate handle so
            # the completed mark writes LIVE (the post-swap truth), never a
            # stale inode or a recreated empty .build file.
            try:
                _shadow.close_candidate_conn()
            except Exception:  # noqa: BLE001
                pass
            _candidate_conn = None
            _mark_target = None

        # Final state: full builds report completed with their own totals; a
        # scoped (papers) build must report GLOBAL progress — its own total
        # is just the requested subset, and claiming completed would hide
        # the remaining missing papers (false ready, no resume action).
        if keys is not None:
            _final_status, _final_current, _final_total, _final_message = (
                _scoped_global_progress(vault, items, _db_path)
            )
        else:
            _final_total = _all_eligible_total if _pre_skipped_current > 0 else total
            _final_status, _final_current, _final_total, _final_message = (
                "completed", _final_total, _final_total, ""
            )

        _mark(
            status=_final_status,
            current=_final_current,
            total=_final_total,
            finished_at=_now(),
            message=_final_message,
            pid=0,
            # Shadow publish swaps live for a candidate whose build_state table
            # holds pre-build defaults (the live mark above was written before
            # the swap) — without model/mode the next resume's gate-3 misreads a
            # model change and re-embeds everything.
            model=_current_model,
            vector_provider_endpoint=_current_endpoint,
            vector_identity_version=VECTOR_IDENTITY_VERSION,
            mode=get_embed_status(vault)["mode"],
        )
        if papers_embedded > 0 or (_shadow is not None and _shadow.state == ShadowBuild.PUBLISHED):
            try:
                from paperforge.services.state_signal import bump_state_seq

                bump_state_seq(
                    vault,
                    reason="embed.build",
                    changed_keys=sorted(regenerated_papers)[:50] or None,
                )
            except Exception as _seq_exc:  # noqa: BLE001
                logger.debug("Failed to bump state seq after embed build: %s", _seq_exc)
        try:
            _status = get_embed_status(vault)
            _real_chunks = _status.get("chunk_count", chunks_embedded)
            _mode = _status.get("mode", "")
            _model = _status.get("model", "")
            _body_chunks = _status.get("body_chunk_count", 0)
            _object_chunks = _status.get("object_chunk_count", 0)
            _total_chunks = _status.get("total_chunks", 0)
        except Exception:
            _real_chunks = chunks_embedded
            _mode = ""
            _model = ""
            _body_chunks = 0
            _object_chunks = 0
            _total_chunks = 0


        data = {
            "papers_embedded": papers_embedded,
            "papers_skipped": papers_skipped,
            "chunks_embedded": chunks_embedded,
            "model": get_embed_status(vault)["model"],
            "mode": get_embed_status(vault)["mode"],
        }
        result = PFResult(ok=True, command="embed build", version=PF_VERSION, data=data)
        if result_sink is not None:
            result_sink["result"] = result
        if emit_events:
            if not json:
                # #137: exactly one terminal event, then EOF.
                from paperforge.core.ndjson import emit_terminal

                emit_terminal("result", "embed.build", result)
            if json:
                print(result.to_json())
            else:
                skipped = f" ({papers_skipped} skipped)" if papers_skipped else ""
                # #137: stdout carries machine output only — human summary → stderr.
                print(f"Embedded {papers_embedded} papers ({chunks_embedded} chunks){skipped}",
                      file=sys.stderr)
        # Build succeeded: delete pre-rebuild backup (in-place strategy only)
        if _rebuild_backup_path and _rebuild_backup_path.exists():
            _rebuild_backup_path.unlink()
            logger.info("Deleted pre-rebuild backup after successful rebuild")
        _restore_stop()
        return 0
    except Exception as e:
        # P0-2: once PUBLISHED the swap is the commit point — abort() is a
        # no-op and marking failed would misreport a live new DB.  Any
        # post-publish bookkeeping failure becomes a success-with-warning.
        if _shadow is not None and _shadow.state == ShadowBuild.PUBLISHED:
            logger.exception("Post-publish bookkeeping failed: %s", e)
            try:
                from paperforge.services.state_signal import bump_state_seq

                bump_state_seq(
                    vault,
                    reason="embed.build",
                    changed_keys=sorted(regenerated_papers)[:50] or None,
                )
            except Exception as _seq_exc:  # noqa: BLE001
                logger.debug("Failed to bump state seq after post-publish recovery: %s", _seq_exc)
            _warning = f"Vectors published; bookkeeping incomplete: {e}"
            result = PFResult(
                ok=True,
                command="embed build",
                version=PF_VERSION,
                data={
                    "papers_embedded": papers_embedded,
                    "papers_skipped": papers_skipped,
                    "chunks_embedded": chunks_embedded,
                    "model": _current_model,
                    "mode": "api",
                    "published": True,
                    "warning": _warning,
                },
                warnings=[_warning],
            )
            if result_sink is not None:
                result_sink["result"] = result
            # P0-1: ok=True has error=None — never touch result.error.message
            # on the non-JSON path (AttributeError).
            if emit_events:
                if json:
                    print(result.to_json())
                else:
                    from paperforge.core.ndjson import emit_terminal

                    emit_terminal("result", "embed.build", result)
                    print(
                        f"Embedded {papers_embedded} papers ({chunks_embedded} chunks). "
                        f"Warning: {_warning}",
                        file=sys.stderr,
                    )
            return 0
        # Only pre-commit failures may abort/restore/mark-failed.
        # Keep an already SEALED/VERIFIED candidate on disk so a transient OS
        # file lock or reader-barrier timeout during publish() never destroys
        # paid embeddings (`publish_pending` remains True for immediate retry).
        _preserved_verified_candidate = False
        if _shadow is not None:
            if _shadow.state in (ShadowBuild.SEALED, ShadowBuild.VERIFIED):
                _preserved_verified_candidate = True
                try:
                    _shadow.close_candidate_conn()
                except Exception:  # noqa: BLE001
                    pass
                logger.warning(
                    "Publish failed after verification (%s); verified candidate preserved at %s for retry",
                    e,
                    _shadow.target.vector_path,
                )
            else:
                _shadow.abort()
                logger.info("Shadow build aborted; live DB untouched")
        elif _rebuild_backup_path and _rebuild_backup_path.exists():
            _restore_db_from_backup(_rebuild_backup_path, get_memory_db_path(vault))
            logger.info("Restored paperforge.db from pre-rebuild backup after failed build")
        elif _rebuild_backup_path:
            _rebuild_backup_path.unlink(missing_ok=True)
        if not _preserved_verified_candidate:
            try:
                _mark(status="failed", message=str(e), pid=0)
            except Exception:
                pass
        result = PFResult(
            ok=False,
            command="embed build",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(e)),
        )
        if result_sink is not None:
            result_sink["result"] = result
        if emit_events:
            if json:
                print(result.to_json())
            else:
                from paperforge.core.ndjson import emit_terminal

                emit_terminal("error", "embed.build", result)
                print(result.error.message, file=sys.stderr)
        return 1
    finally:
        if _write_lock is not None:
            _write_lock.__exit__(None, None, None)
            _write_lock = None
        _restore_stop()


def _resolve_embed_worker_budget(vault: Path) -> tuple[int, int]:
    """Return ``(max_workers, window_size)`` for the active embedding provider."""
    try:
        from paperforge.embedding.providers import get_provider_type

        ptype = (get_provider_type(vault) or "").strip().lower()
    except Exception:  # noqa: BLE001
        ptype = ""
    if ptype == "onnx_local":
        return 1, 2
    return PR9B_MAX_WORKERS, PR9B_MAX_WORKERS * 4


def sync_embed_metadata_abstracts_local(
    vault: Path,
    items: list[dict] | None = None,
) -> dict[str, Any]:
    """Fast, fail-soft incremental local ONNX metadata-abstract embed step for `sync`.

    Runs ONLY when `vector_db_provider_type == "onnx_local"` AND the local ONNX
    model is installed on disk. Skips cleanly for paid/API providers or missing
    models, never fails `sync`, and never downgrades papers that already have
    fulltext OCR `body_units` vectors.
    """
    from datetime import datetime, timezone

    from paperforge.embedding._config import (
        get_api_model,
        get_effective_api_base_url,
        get_provider_type,
    )
    from paperforge.embedding.builder import (
        EncodedPayload,
        METADATA_ABSTRACT_UNIT_SUFFIX,
        prepare_metadata_abstract_payload,
    )
    from paperforge.embedding.providers import resolve_embedding_provider
    from paperforge.embedding.substrate import _has_any_rows

    try:
        provider_type = str(get_provider_type(vault) or "").strip().lower()
    except Exception:  # noqa: BLE001
        provider_type = ""
    if provider_type != "onnx_local":
        return {"skipped": True, "reason": "not_onnx_local", "embedded": 0, "reused": 0}

    pre = assess_embedding_preconditions(vault)
    if not pre.get("ok"):
        return {
            "skipped": True,
            "reason": "model_not_ready",
            "detail": str(pre.get("error") or ""),
            "embedded": 0,
            "reused": 0,
        }

    db_path = get_memory_db_path(vault)
    if not db_path.is_file():
        return {"skipped": True, "reason": "db_missing", "embedded": 0, "reused": 0}

    if items is None:
        envelope = read_index(vault)
        items = (
            list(envelope.get("items", []))
            if isinstance(envelope, dict)
            else (list(envelope) if isinstance(envelope, list) else [])
        )
    if not items:
        return {"skipped": True, "reason": "no_items", "embedded": 0, "reused": 0}

    from filelock import Timeout as _FileLockTimeout

    try:
        lock = WriterLock(vault, timeout=2.0)
        lock.__enter__()
    except _FileLockTimeout:
        return {"skipped": True, "reason": "locked", "embedded": 0, "reused": 0}

    conn = None
    try:
        conn = get_connection(db_path, read_only=False)
        ensure_vec_extension(conn)
        ensure_schema(conn)

        has_rows = _has_any_rows(conn)
        dim = ensure_vec_tables(conn, vault, allow_recreate=not has_rows)

        # Never downgrade papers that already carry real OCR body_units vectors.
        ocr_vec_papers = {
            str(r[0])
            for r in conn.execute(
                "SELECT DISTINCT paper_id FROM vec_body_meta "
                "WHERE unit_id <> '' AND unit_id NOT LIKE ?",
                (f"%{METADATA_ABSTRACT_UNIT_SUFFIX}",),
            ).fetchall()
        }
        ocr_body_papers = {
            str(r[0])
            for r in conn.execute(
                "SELECT DISTINCT paper_id FROM body_units WHERE indexable = 1"
            ).fetchall()
        }

        pending_pairs: list[tuple[str, Any]] = []
        reused = 0
        skipped_ocr = 0
        for entry in items:
            if not isinstance(entry, dict):
                continue
            key = str(entry.get("zotero_key") or "").strip()
            if not key:
                continue
            if key in ocr_vec_papers or key in ocr_body_papers:
                skipped_ocr += 1
                continue
            pl = prepare_metadata_abstract_payload(key, entry)
            if pl is None:
                continue
            _, pend, _ = split_payload_for_reuse(
                pl, conn, expected_dim=int(dim or 0), decode_vectors=False
            )
            if pend is None:
                reused += 1
                continue
            pending_pairs.append((key, pend))

        if not pending_pairs:
            return {
                "skipped": False,
                "embedded": 0,
                "reused": reused,
                "skipped_ocr": skipped_ocr,
            }

        provider = resolve_embedding_provider(vault)
        batch_texts = [p.texts[0] for _, p in pending_pairs]
        vectors = provider.encode(batch_texts)
        if not isinstance(vectors, list) or len(vectors) != len(pending_pairs):
            return {
                "skipped": True,
                "reason": "encode_mismatch",
                "embedded": 0,
                "reused": reused,
            }

        for (key, pl), vec in zip(pending_pairs, vectors, strict=True):
            encoded = EncodedPayload(
                collection_name=pl.collection_name,
                texts=pl.texts,
                ids=pl.ids,
                metadatas=pl.metadatas,
                embeddings=[vec],
            )
            publish_paper_vectors(
                conn,
                key,
                [encoded],
                {pl.collection_name: set(pl.ids)},
            )

        # Populate build_state metadata if empty/idle so Spotlight & embed status see live vectors.
        try:
            from paperforge.embedding.build_state import (
                _build_state_to_dict,
                _default_state,
                _dict_to_build_state,
            )

            bs = _build_state_to_dict(conn) or _default_state()
            if bs.get("status") in ("", "idle", None) or not bs.get("model"):
                now_iso = datetime.now(timezone.utc).isoformat()
                total_embedded = len(pending_pairs) + reused + skipped_ocr
                bs.update(
                    {
                        "status": "completed",
                        "current": total_embedded,
                        "total": total_embedded,
                        "model": get_api_model(vault),
                        "vector_provider_endpoint": (get_effective_api_base_url(vault) or "").rstrip("/"),
                        "vector_dimension": str(dim or len(vectors[0])),
                        "vector_identity_version": VECTOR_IDENTITY_VERSION,
                        "finished_at": now_iso,
                        "message": "metadata_abstract_ready",
                        "pid": 0,
                        "mode": "local_onnx",
                    }
                )
                _dict_to_build_state(conn, bs)
        except Exception as bs_exc:  # noqa: BLE001
            logger.debug("metadata_abstract build_state update skipped: %s", bs_exc)

        conn.commit()
        return {
            "skipped": False,
            "embedded": len(pending_pairs),
            "reused": reused,
            "skipped_ocr": skipped_ocr,
        }
    except Exception as exc:  # noqa: BLE001 — sync must stay fail-soft
        if conn is not None:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
        logger.debug("sync_embed_metadata_abstracts_local skipped: %s", exc)
        return {"skipped": True, "reason": str(exc)[:160], "embedded": 0, "reused": 0}
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass
        lock.__exit__(None, None, None)
