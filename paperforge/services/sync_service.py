from __future__ import annotations

import json as _sync_progress_json
import logging
import re
import sqlite3
import sys as _sync_progress_sys
from pathlib import Path
from typing import Any

from paperforge import __version__
from paperforge.adapters.bbt import (
    load_export_rows,
)
from paperforge.adapters.obsidian_frontmatter import (
    candidate_markdown,
    read_frontmatter_dict,
)
from paperforge.core import timing
from paperforge.core.errors import ErrorCode
from paperforge.core.fs_safe import LITERATURE_SKIP_DIRS, safe_rglob
from paperforge.core.result import PFError, PFResult

logger = logging.getLogger(__name__)


def _emit_sync_progress(phase: str, current: int, total: int = 5, detail: str = "") -> None:
    """Emit out-of-band sync progress frame on stderr for Rust daemon `task.updated` relay."""
    try:
        frame = _sync_progress_json.dumps(
            {"phase": phase, "current": current, "total": total, "detail": detail},
            ensure_ascii=False,
        )
        _sync_progress_sys.stderr.write(f"PF_PROGRESS:{frame}\n")
        _sync_progress_sys.stderr.flush()
    except Exception:
        pass

_OCR_RUNTIME_FILES: tuple[str, ...] = (
    "paperforge/worker/ocr_render.py",
    "paperforge/worker/ocr_objects.py",
)


def _get_dirty_files() -> list[str]:
    """Return list of files with unstaged changes via git diff --name-only."""
    import subprocess

    try:
        result = subprocess.run(
            ["git", "diff", "--name-only"],
            capture_output=True, text=True, timeout=10,
        )
        if result.returncode == 0 and result.stdout.strip():
            return [line.strip() for line in result.stdout.splitlines() if line.strip()]
    except Exception:
        pass
    return []


def detect_ocr_runtime_preflight_issues(dirty_files: list[str]) -> list[str]:
    """Check if any watched OCR runtime files have uncommitted changes.

    Args:
        dirty_files: Relative paths of files with uncommitted changes.

    Returns:
        List of warning strings. Empty if no issues.
    """
    watched = {f.replace("\\", "/") for f in _OCR_RUNTIME_FILES}
    warnings: list[str] = []
    for dirty in dirty_files:
        normalized = dirty.replace("\\", "/")
        if normalized in watched:
            warnings.append(f"OCR runtime file has uncommitted changes: {dirty}")
    return warnings


def summarize_ocr_version_actions(papers: list[dict]) -> dict:
    """Summarize OCR version actions across a list of paper version states.

    Args:
        papers: List of paper dicts with derived_stale and raw_upgradable flags.

    Returns:
        Dict with derived_rebuild_count, raw_upgrade_count, and paper list.
    """
    derived_stale = [p for p in papers if p.get("derived_stale")]
    raw_upgradable = [p for p in papers if p.get("raw_upgradable")]
    return {
        "derived_rebuild_count": len(derived_stale),
        "raw_upgrade_count": len(raw_upgradable),
        "derived_stale_keys": [p["zotero_key"] for p in derived_stale],
        "raw_upgrade_keys": [p["zotero_key"] for p in raw_upgradable],
    }


def summarize_ocr_runtime_followups(
    papers: list[dict],
    dirty_runtime_files: bool = False,
) -> dict:
    """Summarize OCR runtime follow-up actions with scheduling mode.

    When dirty_runtime_files is True, auto-derived-rebuild is suppressed
    and the mode is 'suppressed_dirty_runtime'. Otherwise the mode is
    'deferred' --- sync records what needs doing but does not execute inline.
    """
    derived_stale = [p for p in papers if p.get("derived_stale") and not p.get("raw_upgradable")]
    raw_upgradable = [p for p in papers if p.get("raw_upgradable")]
    legacy = [p for p in papers if p.get("is_legacy")]

    mode = "suppressed_dirty_runtime" if dirty_runtime_files else "deferred"

    result: dict = {
        "derived_rebuild_count": len(derived_stale),
        "raw_upgrade_count": len(raw_upgradable),
        "derived_stale_keys": [p["zotero_key"] for p in derived_stale],
        "raw_upgrade_keys": [p["zotero_key"] for p in raw_upgradable],
        "derived_rebuild_mode": mode,
        "legacy_count": len(legacy),
        "legacy_keys": [p["zotero_key"] for p in legacy],
        "backfill_count": len(legacy),
        "backfill_keys": [p["zotero_key"] for p in legacy],
    }

    if mode == "suppressed_dirty_runtime":
        result["suppressed_keys"] = [p["zotero_key"] for p in derived_stale]

    return result


class SyncService:
    """Orchestrates the sync lifecycle: load BBT exports, match entries, generate notes.

    v2.1: This service currently delegates heavy lifting to worker/sync.py.
    The load_exports / build_candidates methods are functional; run() wraps
    the legacy worker and enforces the PFResult contract.  Full migration
    of note-writing logic is planned for v2.2.
    """

    def __init__(self, vault: Path):
        self.vault = vault
        self.paths: dict[str, Path] = {}
        self._resolved = False

    def resolve_paths(self) -> dict[str, Path]:
        """Resolve vault paths using paperforge_paths."""
        from paperforge.config import paperforge_paths

        self.paths = paperforge_paths(self.vault)
        self._resolved = True
        return self.paths

    def load_exports(self) -> list[dict]:
        """Load all BBT export JSON files."""
        from paperforge.config import paperforge_paths

        exports_dir = paperforge_paths(self.vault)["exports"]
        if not exports_dir.exists():
            logger.warning("Exports directory not found: %s", exports_dir)
            return []

        rows = []
        json_files = sorted(
            p for p in exports_dir.iterdir() if p.is_file() and p.suffix.lower() == ".json"
        )
        for f in json_files:
            try:
                rows.extend(load_export_rows(f))
            except Exception as e:
                logger.error("Failed to load %s: %s", f.name, e)
        return rows

    def clean_orphaned_records(
        self, exports: dict[str, dict[str, dict]], paths: dict[str, Path], json_output: bool = False
    ) -> int:
        """Remove formal notes whose title duplicates an exported item but lacks PDF.

        Migrated from worker/sync.py run_index_refresh (v2.2).
        Returns number of orphaned records deleted.
        """
        from paperforge.config import paperforge_paths

        _paths = paths if paths else paperforge_paths(self.vault)
        lit_dir = _paths.get("literature")
        if not lit_dir or not lit_dir.exists():
            return 0

        total_deleted = 0
        for domain_dir in lit_dir.iterdir():
            if not domain_dir.is_dir():
                continue
            domain = domain_dir.name
            domain_export_keys = set(exports.get(domain, {}).keys())
            records_by_title: dict[str, list[str]] = {}
            records_info: dict[str, dict] = {}

            for record_file in safe_rglob(domain_dir, suffix=".md", skip_dirs=LITERATURE_SKIP_DIRS):
                if record_file.name in ("fulltext.md", "deep-reading.md", "discussion.md"):
                    continue
                try:
                    content = record_file.read_text(encoding="utf-8")
                    fm = read_frontmatter_dict(content)
                    key = str(fm.get("zotero_key", "")).strip()
                    if not key:
                        continue
                    title = str(fm.get("title", ""))
                    has_pdf = fm.get("has_pdf", False) is True
                    normalized = re.sub(r"[^a-z0-9\u4e00-\u9fff]", "", title.lower())
                    if not normalized:
                        continue
                    records_info[key] = {
                        "file": record_file,
                        "title": title,
                        "has_pdf": has_pdf,
                        "normalized": normalized,
                    }
                    if normalized not in records_by_title:
                        records_by_title[normalized] = []
                    records_by_title[normalized].append(key)
                except Exception:
                    continue

            to_delete: list[str] = []
            for _normalized, keys in records_by_title.items():
                keys_in_export = [k for k in keys if k in domain_export_keys]
                keys_not_in_export = [k for k in keys if k not in domain_export_keys]
                if keys_in_export and keys_not_in_export:
                    for k in keys_not_in_export:
                        if not records_info[k]["has_pdf"]:
                            to_delete.append(k)

            from paperforge.worker.trash import trash_remove

            deleted = 0
            for key in to_delete:
                try:
                    rec = trash_remove(
                        records_info[key]["file"],
                        vault=self.vault,
                        allowed_root=domain_dir,
                        operation="sync.clean_orphaned_records",
                        paper_key=key,
                    )
                    if rec is not None:
                        deleted += 1
                except Exception:
                    pass
            if deleted > 0 and not json_output:
                print(f"index-refresh: cleaned {deleted} orphaned records in {domain}")
            total_deleted += deleted

        return total_deleted

    def clean_flat_notes(self, paths: dict[str, Path], json_output: bool = False) -> int:
        """Quarantine flat formal notes whose verified workspace equivalent exists.

        Uses structured ``zotero_key`` identity anchors rather than title-slug
        path guessing and moves duplicates to ``.paperforge/trash/`` via
        ``quarantine_move`` instead of calling ``unlink()``.
        """
        from paperforge.config import paperforge_paths
        from paperforge.services.identity_resolver import scan_vault_identities
        from paperforge.services.vault_engine import quarantine_move

        _paths = paths if paths else paperforge_paths(self.vault)
        lit_dir = _paths.get("literature")
        if not lit_dir or not lit_dir.exists():
            return 0

        scan = scan_vault_identities(lit_dir)
        if not scan.workspaces or not scan.flat_notes:
            return 0

        cleaned = 0
        for flat in scan.flat_notes:
            if flat.classification != "verified_legacy_flat":
                continue
            ws = scan.workspaces.get(flat.zotero_key)
            if ws is None or ws.main_note_path is None or not ws.main_note_path.is_file():
                continue
            try:
                rec = quarantine_move(
                    flat.note_path,
                    vault=self.vault,
                    allowed_root=lit_dir,
                    operation="clean_migrated_flat_note",
                    paper_key=flat.zotero_key,
                )
                if rec is not None:
                    cleaned += 1
            except Exception:
                pass

        if cleaned > 0 and not json_output:
            print(f"index-refresh: quarantined {cleaned} flat note(s) (migrated to workspace)")

        return cleaned

    def build_candidates(self, rows: list[dict]) -> list[dict]:
        """Generate candidate markdown entries from BBT rows."""
        candidates = []
        for row in rows:
            try:
                markdown = candidate_markdown(row)
                candidates.append({"row": row, "markdown": markdown})
            except Exception as e:
                logger.error("Failed to build candidate: %s", e)
        return candidates

    def _collect_missing_pdf_storage_keys(self, exports: dict[str, dict[str, dict]]) -> list[str]:
        """Collect Zotero storage keys whose PDF attachment is currently missing/0-byte locally."""
        import re as _re

        missing: set[str] = set()
        for domain_rows in exports.values():
            for row in domain_rows.values():
                if not isinstance(row, dict):
                    continue
                for att in row.get("attachments") or []:
                    if not isinstance(att, dict):
                        continue
                    if att.get("contentType") != "application/pdf":
                        continue
                    if int(att.get("size") or 0) > 0:
                        continue
                    raw_p = str(att.get("path") or "")
                    m = _re.search(r"storage[:/\\]([A-Za-z0-9]{8})", raw_p, _re.IGNORECASE)
                    if m:
                        missing.add(m.group(1))
                if row.get("path_error") == "not_found" and row.get("zotero_storage_key"):
                    missing.add(str(row["zotero_storage_key"]).strip())
        return sorted(k for k in missing if k)

    def _compute_sync_fastpath_digest(
        self,
        paths: dict[str, Path],
        *,
        missing_storage_keys: list[str] | None = None,
    ) -> str:
        """Stat-based digest across exports, OCR meta.json, paperforge.json, workspace notes,
        and Zotero SQLite metadata without scanning all ``zotero_dir/storage/*/*`` subdirectories."""
        import hashlib
        import json as _json
        import os as _os

        h = hashlib.sha256()
        cfg_file = self.vault / "paperforge.json"
        if cfg_file.exists():
            try:
                st = cfg_file.stat()
                h.update(f"cfg:{st.st_size}:{st.st_mtime_ns}\n".encode("utf-8"))
            except OSError:
                pass
        exports_dir = paths.get("exports")
        if exports_dir and exports_dir.exists():
            for ep in sorted(exports_dir.glob("*.json")):
                try:
                    st = ep.stat()
                    h.update(f"exp:{ep.name}:{st.st_size}:{st.st_mtime_ns}\n".encode("utf-8"))
                except OSError:
                    pass
        ocr_dir = paths.get("ocr")
        if ocr_dir and ocr_dir.exists():
            try:
                with _os.scandir(ocr_dir) as it:
                    entries = sorted((e.name, e.path) for e in it if e.is_dir())
                for name, pdir in entries:
                    mp = Path(pdir) / "meta.json"
                    if mp.exists():
                        st = mp.stat()
                        h.update(f"ocr:{name}:{st.st_size}:{st.st_mtime_ns}\n".encode("utf-8"))
            except OSError:
                pass
        lit_dir = paths.get("literature")
        if lit_dir and lit_dir.exists():
            try:
                with _os.scandir(lit_dir) as d_it:
                    doms = sorted((d.name, d.path) for d in d_it if d.is_dir())
                for dname, dpath in doms:
                    with _os.scandir(dpath) as n_it:
                        for ne in sorted(n_it, key=lambda x: x.name):
                            if ne.is_file() and ne.name.endswith(".md"):
                                st = ne.stat()
                                h.update(f"note:{dname}/{ne.name}:{st.st_size}:{st.st_mtime_ns}\n".encode("utf-8"))
                            elif ne.is_dir():
                                try:
                                    ws_st = _os.stat(ne.path)
                                    h.update(f"ws:{dname}/{ne.name}:{ws_st.st_mtime_ns}\n".encode("utf-8"))
                                    with _os.scandir(ne.path) as ws_it:
                                        for wse in sorted(ws_it, key=lambda x: x.name):
                                            if wse.is_file() and wse.name.endswith(".md"):
                                                wst = _os.stat(wse.path)
                                                h.update(
                                                    f"wsn:{dname}/{ne.name}/{wse.name}:{wst.st_size}:{wst.st_mtime_ns}\n".encode("utf-8")
                                                )
                                except OSError:
                                    pass
            except OSError:
                pass
        zdir = paths.get("zotero_dir")
        if zdir:
            for zname in ("zotero.sqlite", "zotero.sqlite-wal"):
                zp = zdir / zname
                if zp.is_file():
                    try:
                        st = zp.stat()
                        h.update(f"zot:{zname}:{st.st_size}:{st.st_mtime_ns}\n".encode("utf-8"))
                    except OSError:
                        pass
            storage_dir = zdir / "storage"
            if storage_dir.is_dir():
                try:
                    # O(1) top-level storage directory mtime check (avoids walking all
                    # zotero_dir/storage/*/* subdirectories on clean fastpath hits).
                    h.update(f"zst:{storage_dir.stat().st_mtime_ns}\n".encode("utf-8"))
                    watch_keys = missing_storage_keys
                    if watch_keys is None:
                        fp_file = paths["paperforge"] / "indexes" / ".sync-fastpath.json"
                        if fp_file.is_file():
                            try:
                                cached_fp = _json.loads(fp_file.read_text(encoding="utf-8"))
                                raw_keys = cached_fp.get("missing_storage_keys")
                                if isinstance(raw_keys, list):
                                    watch_keys = [str(k) for k in raw_keys if k]
                            except (OSError, ValueError):
                                watch_keys = []
                    for skey in sorted(set(watch_keys or [])):
                        sdir = storage_dir / skey
                        if sdir.is_dir():
                            h.update(f"zsd:{skey}:{sdir.stat().st_mtime_ns}\n".encode("utf-8"))
                            with _os.scandir(sdir) as f_it:
                                for fe in sorted(f_it, key=lambda x: x.name):
                                    if fe.is_file():
                                        fst = fe.stat()
                                        h.update(
                                            f"zsf:{skey}/{fe.name}:{fst.st_size}:{fst.st_mtime_ns}\n".encode("utf-8")
                                        )
                except OSError:
                    pass
        return h.hexdigest()

    def _materialize_sqlite_exports_if_enabled(
        self, paths: dict[str, Path], *, all_collections: bool = False
    ) -> None:
        """Direct read-only sync from zotero.sqlite using ONE shared SQLite snapshot."""
        enabled, zdir, domain_mode, selected = self._check_sqlite_config_and_header(
            paths, all_collections=all_collections
        )
        if not enabled or zdir is None:
            return
        from paperforge.adapters.zotero_sqlite import (
            materialize_zotero_sqlite_exports,
            open_zotero_snapshot_ro,
        )

        # Single shared SQLite snapshot for BOTH collection-scope validation AND export materialization.
        with open_zotero_snapshot_ro(zdir) as snapshot:
            if selected != ["*"]:
                self._validate_sqlite_selected_collections(zdir, selected or [], _snapshot=snapshot)
            materialize_zotero_sqlite_exports(
                self.vault,
                paths["exports"],
                zdir,
                selected_collections=selected,
                domain_mode=domain_mode,
                allow_all=all_collections,
                _snapshot=snapshot,
            )

    def _check_vault_sync_authorization(self) -> PFResult | None:
        """Authoritative backend gate: refuse sync on unmigrated/unknown/healing vaults."""
        try:
            from paperforge.services.vault_engine import read_vault_manifest
            from paperforge.services.vault_upgrade import detect_vault_provenance

            dot_pf = self.vault / ".paperforge"
            journal_path = dot_pf / ".migration-journal.json"
            if journal_path.is_file():
                jdata = _sync_progress_json.loads(journal_path.read_text(encoding="utf-8"))
                if isinstance(jdata, dict) and jdata.get("state") == "in_progress":
                    return PFResult(
                        ok=False,
                        command="sync",
                        version=__version__,
                        error=PFError(
                            code=ErrorCode.VAULT_UPGRADE_REQUIRED,
                            message="Vault migration is incomplete (.migration-journal.json in_progress). Complete upgrade or rollback before syncing.",
                            details={"phase": "vault_auth", "reason": "migration_in_progress"},
                        ),
                    )

            prov = detect_vault_provenance(self.vault)
            if prov.get("state") == "manifest_corrupt":
                return PFResult(
                    ok=False,
                    command="sync",
                    version=__version__,
                    error=PFError(
                        code=ErrorCode.VALIDATION_ERROR,
                        message=(
                            "Vault manifest (.paperforge/vault-manifest.json) is corrupt JSON: "
                            f"{prov.get('manifest_error', 'parse error')}. "
                            "Restore from backup or run `paperforge upgrade --apply` to rewrite it."
                        ),
                        details={
                            "phase": "vault_auth",
                            "vault_state": "manifest_corrupt",
                            "manifest_path": prov.get("manifest_path", ""),
                            "manifest_error": prov.get("manifest_error", ""),
                        },
                    ),
                )
            if prov.get("needs_upgrade"):
                return PFResult(
                    ok=False,
                    command="sync",
                    version=__version__,
                    error=PFError(
                        code=ErrorCode.VAULT_UPGRADE_REQUIRED,
                        message=f"Vault requires upgrade before syncing (state={prov.get('state')}). Run `paperforge upgrade --apply` first.",
                        details={
                            "phase": "vault_auth",
                            "vault_state": prov.get("state"),
                            "tier1_evidence": prov.get("tier1_evidence", []),
                            "tier2_evidence": prov.get("tier2_evidence", []),
                        },
                    ),
                )

            manifest = read_vault_manifest(self.vault)
            if isinstance(manifest, dict) and manifest.get("heal_pending") is True:
                return PFResult(
                    ok=False,
                    command="sync",
                    version=__version__,
                    error=PFError(
                        code=ErrorCode.VAULT_HEALING_IN_PROGRESS,
                        message="Vault background healing is still pending after cutover. Complete `paperforge upgrade --heal` before syncing.",
                        details={"phase": "vault_auth", "reason": "heal_pending"},
                    ),
                )
        except Exception as exc:
            return PFResult(
                ok=False,
                command="sync",
                version=__version__,
                error=PFError(
                    code=ErrorCode.VAULT_STATE_UNKNOWN,
                    message=f"Unable to verify vault migration state before sync: {exc}",
                    details={"phase": "vault_auth", "exception_type": type(exc).__name__},
                ),
            )
        return None

    def _finish_post_upgrade_sync(self) -> None:
        from paperforge.services.vault_engine import read_vault_manifest, write_vault_manifest

        mf = read_vault_manifest(self.vault)
        if not mf or mf.get("post_upgrade_sync_pending") is not True:
            return

        # Heal can create the search DB before Zotero has populated the formal
        # index. Project the first synced index before declaring the vault ready.
        from paperforge.memory.refresh import refresh_papers
        from paperforge.worker.asset_index import read_index

        index = read_index(self.vault)
        entries = index.get("items", []) if isinstance(index, dict) else index if isinstance(index, list) else []
        if entries and refresh_papers(self.vault, entries) != len(entries):
            raise ValueError("First sync could not publish all papers to the search index.")
        write_vault_manifest(self.vault, post_upgrade_sync_pending=False)

    def _check_fastpath_preflight(self, *, all_collections: bool = False) -> tuple[dict[str, Path] | None, PFResult | None]:
        """Delegate to bottom-defined helper."""
        return self._check_fastpath_or_sqlite_preflight(all_collections=all_collections)

    def run(
        self, verbose: bool = False, json_output: bool = False, selection_only: bool = False, index_only: bool = False,
        prune: bool = False, prune_force: bool = False, rebuild_index: bool = False, all_collections: bool = False,
    ) -> PFResult:
        """Full sync orchestration. Returns PFResult contract."""
        import json as _json
        import os as _os

        auth_err = self._check_vault_sync_authorization()
        if auth_err is not None:
            return auth_err

        from paperforge.services.vault_engine import VaultOperationConflictError, VaultOperationLock

        try:
            lock_ctx = VaultOperationLock(self.vault, operation="sync", timeout=0.0, create_dir=False)
            with lock_ctx:
                reauth_err = self._check_vault_sync_authorization()
                if reauth_err is not None:
                    return reauth_err
                res = self._run_locked(
                    verbose=verbose,
                    json_output=json_output,
                    selection_only=selection_only,
                    index_only=index_only,
                    prune=prune,
                    prune_force=prune_force,
                    rebuild_index=rebuild_index,
                    all_collections=all_collections,
                )
                if res.ok and not selection_only and not index_only:
                    try:
                        self._finish_post_upgrade_sync()
                    except (OSError, sqlite3.Error, ValueError) as exc:
                        return PFResult(
                            ok=False,
                            command="sync",
                            version=__version__,
                            error=PFError(
                                code=ErrorCode.SYNC_FAILED,
                                message=f"Could not finish post-upgrade sync: {exc}",
                                details={"phase": "post_upgrade_sync"},
                            ),
                        )
                return res
        except VaultOperationConflictError as exc:
            err_code = (
                ErrorCode.VAULT_HEALING_IN_PROGRESS
                if exc.operation == "upgrade.heal"
                else ErrorCode.OPERATION_CONFLICT
            )
            return PFResult(
                ok=False,
                command="sync",
                version=__version__,
                error=PFError(
                    code=err_code,
                    message=str(exc),
                    details={
                        "phase": "vault_lock",
                        "conflicting_operation": exc.operation,
                        "holder_pid": exc.holder_pid,
                    },
                ),
            )

    def _run_locked(
        self, verbose: bool = False, json_output: bool = False, selection_only: bool = False, index_only: bool = False,
        prune: bool = False, prune_force: bool = False, rebuild_index: bool = False, all_collections: bool = False,
    ) -> PFResult:
        import json as _json
        import os as _os

        fastpath_eligible = not (selection_only or index_only or rebuild_index or prune or prune_force)
        fastpath_paths: dict[str, Path] | None = None
        fastpath_digest = ""
        if fastpath_eligible:
            fastpath_paths, fp_err_or_hit = self._check_fastpath_or_sqlite_preflight(
                all_collections=all_collections
            )
            if fp_err_or_hit is not None:
                return fp_err_or_hit

        # ── Phase 0: Direct zotero.sqlite materialization (when fastpath missed) ──
        _emit_sync_progress("read_zotero", 1, 5)
        if fastpath_paths is None:
            fastpath_paths = self.resolve_paths()
        mat_err = self._safe_materialize_sqlite_phase0(fastpath_paths, all_collections=all_collections)
        if mat_err is not None:
            return mat_err

        # ── Pre-check: BBT / materialized exports ──
        _export_code = "ok"
        try:
            with timing.phase("sync.load_exports"):
                rows = self.load_exports()
            if not rows:
                _export_code = "BBT_EXPORT_NOT_FOUND"
        except PermissionError as exc:
            return PFResult(
                ok=False,
                command="sync",
                version=__version__,
                error=PFError(
                    code=ErrorCode.SYNC_FAILED,
                    message=f"Permission denied reading exports directory: {exc}",
                    details={"phase": "load_exports", "exception_type": type(exc).__name__},
                ),
            )
        except Exception:
            _export_code = "BBT_EXPORT_INVALID"

        selection_result: dict = {"new": 0, "updated": 0, "skipped": 0, "failed": 0, "errors": []}
        _prune_preview: list[dict] = []
        ocr_runtime_summary: dict = {
            "derived_rebuild_count": 0, "raw_upgrade_count": 0,
            "derived_stale_keys": [], "raw_upgrade_keys": [],
            "derived_rebuild_mode": "deferred",
        }

        # ── Phase 1: Select ──
        import time as _time

        _emit_sync_progress("sync_notes", 2, 5)
        if not index_only:
            from paperforge.worker.sync import run_selection_sync

            _t0 = _time.time()
            try:
                with timing.phase("sync.selection"):
                    selection_result = run_selection_sync(self.vault, verbose=verbose, json_output=json_output)
                _t1 = _time.time()
                logger.info("select: %d items in %.1fs", selection_result.get("updated", 0), _t1 - _t0)
            except Exception as exc:
                return PFResult(
                    ok=False,
                    command="sync",
                    version=__version__,
                    error=PFError(
                        code=ErrorCode.SYNC_FAILED,
                        message=str(exc),
                        details={"phase": "selection", "exception_type": type(exc).__name__},
                    ),
                )

        # ── Phase 2: Index ──
        index_count = 0
        orphaned = 0
        flat_cleaned = 0
        missing_pdf_storage_keys: list[str] = []

        if not selection_only:
            from paperforge.worker._domain import load_domain_config
            from paperforge.worker.base_views import ensure_base_views

            with timing.phase("sync.resolve_paths"):
                paths = self.resolve_paths()
                config = load_domain_config(paths)
                ensure_base_views(self.vault, paths, config)
            domain_lookup = {entry["export_file"]: entry["domain"] for entry in config["domains"]}

            from paperforge.config import load_vault_config

            load_vault_config(self.vault)
            exports: dict[str, dict[str, dict]] = {}
            with timing.phase("sync.load_export_rows"):
                for export_path in sorted(paths["exports"].glob("*.json")):
                    domain = domain_lookup.get(export_path.name, export_path.stem)
                    export_rows = load_export_rows(export_path)
                    exports[domain] = {row["key"]: row for row in export_rows}
            missing_pdf_storage_keys = self._collect_missing_pdf_storage_keys(exports)

            from paperforge.worker.sync import migrate_to_workspace

            with timing.phase("sync.migrate_to_workspace"):
                migrate_to_workspace(self.vault, paths)

            import paperforge.worker.asset_index as asset_index

            _t2 = _time.time()
            _emit_sync_progress("build_index", 3, 5)
            with timing.phase("sync.build_index"):
                index_count = asset_index.build_index(self.vault, verbose, force_rebuild=rebuild_index)
            _t3 = _time.time()
            logger.info("build_index: %d entries in %.1fs", index_count, _t3 - _t2)

            # ── Phase 3: Clean ──
            _emit_sync_progress("verify_library", 4, 5, str(index_count))
            with timing.phase("sync.cleanup"):
                orphaned = self.clean_orphaned_records(exports, paths, json_output=json_output)
                flat_cleaned = self.clean_flat_notes(paths, json_output=json_output)

            if orphaned > 0 or flat_cleaned > 0:
                with timing.phase("sync.rebuild_index_after_cleanup"):
                    index_count = asset_index.build_index(self.vault, verbose, force_rebuild=rebuild_index)

            # PF-P1-19 / CN-10: ensure .paperforge/logs/ exists so runtime-health is never degraded
            try:
                pf_dir = paths.get("paperforge")
                if pf_dir is not None:
                    (Path(pf_dir) / "logs").mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                logger.debug("logs dir init skipped: %s", exc)

            # PF-P0-01: Incrementally project formal-library.json into SQLite `papers` & `paper_fts`
            # so immediate `paperforge search` and `memory-card base-snapshot` work after sync
            # without requiring a manual `memory build` or `rebuild-db`.
            metadata_embed_info: dict[str, Any] = {}
            try:
                from paperforge.memory.refresh import refresh_papers

                envelope = asset_index.read_index(self.vault)
                idx_items = envelope.get("items", []) if isinstance(envelope, dict) else (envelope or [])
                idx_gen_at = str(envelope.get("generated_at", "") or "") if isinstance(envelope, dict) else ""
                if idx_items:
                    with timing.phase("sync.project_sqlite"):
                        refresh_papers(
                            self.vault,
                            idx_items,
                            prune_missing=True,
                            generated_at_index=idx_gen_at,
                        )
                    # Tier A #1: Instant fail-soft local ONNX Title+Abstract embedding on sync
                    # (<1s Day-1 semantic search when onnx_local model is installed on disk;
                    # skips cleanly if model missing or API-paid provider, never fails sync).
                    try:
                        from paperforge.services.embedding import sync_embed_metadata_abstracts_local

                        with timing.phase("sync.metadata_embed"):
                            metadata_embed_info = sync_embed_metadata_abstracts_local(
                                self.vault, idx_items
                            )
                    except Exception as emb_exc:  # noqa: BLE001
                        logger.debug("Sync metadata-abstract ONNX embed skipped: %s", emb_exc)
            except Exception as exc:
                logger.warning("SQLite metadata/FTS projection skipped: %s", exc)

            try:
                db_file = paths["paperforge"] / "indexes" / "paperforge.db"
                if db_file.is_file():
                    from paperforge.services.vault_engine import sync_workspace_registry

                    with timing.phase("sync.workspace_registry"):
                        sync_workspace_registry(self.vault, lit_root=paths["literature"])
            except Exception as exc:
                logger.warning("workspace_registry sync skipped: %s", exc)

            # ── Phase 4: Prune orphans ──
            prune_data = None
            try:
                # Zotero is the authority (2026-08-14): orphans = workspace
                # papers absent from the LIVE export.  The index snapshot
                # may lag a freshly added Zotero paper and falsely orphan
                # its workspace — never compare against the index here.
                _zotero_keys = {
                    k for _domain in exports.values() for k in _domain
                }
                _source_ok = _export_code == "ok" and bool(_zotero_keys)
                with timing.phase("sync.prune_preview"):
                    prune_data = self.prune(paths, fresh_keys=_zotero_keys, dry_run=True, source_ok=_source_ok)
                if prune_force:
                    prune_data = self.prune(
                        paths, fresh_keys=_zotero_keys, dry_run=False, source_ok=_source_ok
                    )
            except Exception as exc:
                logger.warning("prune skipped: %s", exc)
                prune_data = {"preview": [], "deleted": [], "counts": {"workspace": 0, "ocr": 0, "vectors": 0, "failed": 0}}
            if prune or prune_force:
                if not json_output:
                    pdata = prune_data or {}
                    preview = pdata.get("preview", [])
                    if preview:
                        print(f"prune: found {len(preview)} orphan paper(s)")
                        if not prune_force:
                            print("prune: dry-run (pass --prune-force to delete)")
                        else:
                            counts = pdata.get("counts", {})
                            msg = (f"prune: deleted {len(pdata.get('deleted', []))} paper(s) "
                                   f"(ws={counts.get('workspace',0)} ocr={counts.get('ocr',0)} "
                                   f"vec={counts.get('vectors',0)})")
                            print(msg)
                    else:
                        print("prune: no orphans found")
            # always include prune preview in result (for plugin consumption)
            _prune_preview = prune_data.get("preview", []) if prune_data else []

            if not json_output:
                print(f"index-refresh: {index_count} entries in index")
                total = len(safe_rglob(paths["literature"], suffix=".md", skip_dirs=LITERATURE_SKIP_DIRS)) if paths["literature"].exists() else 0
                print(f"index-refresh: {total} formal note(s) in literature")

            # ── Phase 5: OCR version scan ──
            try:
                from paperforge.core.io import read_json

                from paperforge.worker._utils import pipeline_paths
                from paperforge.worker.ocr_versions import (
                    classify_legacy_ocr_state,
                    classify_version_state,
                    expected_derived_payload,
                    expected_raw_payload,
                )

                ocr_root = pipeline_paths(self.vault)["ocr"]
                if ocr_root.exists():
                    papers: list[dict] = []
                    for paper_dir in ocr_root.iterdir():
                        if not paper_dir.is_dir():
                            continue
                        meta_path = paper_dir / "meta.json"
                        if not meta_path.exists():
                            continue
                        meta = read_json(meta_path)
                        raw_ver = meta.get("raw_version", {})
                        state = classify_version_state(
                            meta=meta,
                            expected_raw=expected_raw_payload(ocr_model=raw_ver.get("ocr_model", "unknown")),
                            expected_derived=expected_derived_payload(),
                        )

                        legacy_state = classify_legacy_ocr_state(
                            meta=meta,
                            ocr_dir=paper_dir,
                        )

                        papers.append({
                            "zotero_key": paper_dir.name,
                            "derived_stale": state["derived_stale"],
                            "raw_upgradable": state["raw_upgradable"],
                            "derived_reasons": state["derived_reasons"],
                            "raw_reasons": state["raw_reasons"],
                            "is_legacy": legacy_state["is_legacy"],
                            "can_backfill": legacy_state["can_backfill"],
                        })

                    # Check for dirty runtime files only when explicitly enabled
                    _dirty = (
                        _get_dirty_files()
                        if _os.environ.get("PAPERFORGE_CHECK_GIT_DIRTY") == "1"
                        else []
                    )
                    watched_dirty = bool(detect_ocr_runtime_preflight_issues(_dirty))

                    ocr_runtime_summary = summarize_ocr_runtime_followups(
                        papers=papers,
                        dirty_runtime_files=watched_dirty,
                    )

                    if ocr_runtime_summary["derived_rebuild_count"] > 0 and not json_output:
                        mode = ocr_runtime_summary["derived_rebuild_mode"]
                        count = ocr_runtime_summary["derived_rebuild_count"]
                        if mode == "suppressed_dirty_runtime":
                            print(f"ocr: {count} derived-stale paper(s) deferred (dirty runtime files)")
                        elif mode == "deferred":
                            print(f"ocr: {count} derived-stale paper(s) identified (deferred)")

                    if ocr_runtime_summary["raw_upgrade_count"] > 0 and not json_output:
                        print(f"ocr: {ocr_runtime_summary['raw_upgrade_count']} paper(s) can be upgraded (redo available)")

                    # Legacy backfill: can_backfill papers get derived artifacts rebuilt
                    if ocr_runtime_summary.get("backfill_count", 0) > 0:
                        from paperforge.worker.ocr_rebuild import (
                            backfill_from_result,
                            select_legacy_papers_for_backfill,
                        )

                        backfill_keys = select_legacy_papers_for_backfill(papers)
                        backfill_results: list[dict] = []
                        for bk in backfill_keys:
                            br = backfill_from_result(self.vault, bk)
                            backfill_results.append(br)

                        ocr_runtime_summary["backfill_results"] = backfill_results
                        done_count = sum(1 for r in backfill_results if r.get("backfill_status") == "done")

                        if not json_output and done_count > 0:
                            print(f"ocr: backfilled {done_count} legacy paper(s) with derived artifacts")

            except Exception as exc:
                logger.warning("ocr version scan skipped: %s", exc)

        is_ok = selection_result.get("failed", 0) == 0 and not selection_result.get("errors")

        result_data: dict[str, Any] = {
            "selection": selection_result,
            "index": {"updated": index_count, "orphaned_cleaned": orphaned, "flat_cleaned": flat_cleaned},
            "prune": {"preview": _prune_preview} if _prune_preview else None,
            "ocr_runtime": ocr_runtime_summary,
        }
        if metadata_embed_info:
            result_data["metadata_embed"] = metadata_embed_info

        result = PFResult(
            ok=is_ok,
            command="sync",
            version=__version__,
            data=result_data,
        )

        if _export_code != "ok":
            result.warnings.append(f"BBT exports: {_export_code}")

        # ── Preflight: OCR runtime dirty files (opt-in dev check) ──
        _dirty = (
            _get_dirty_files()
            if _os.environ.get("PAPERFORGE_CHECK_GIT_DIRTY") == "1"
            else []
        )
        if _dirty:
            result.warnings.extend(detect_ocr_runtime_preflight_issues(_dirty))

        if fastpath_eligible and is_ok:
            try:
                _fp_paths = fastpath_paths or self.resolve_paths()
                _fp_file = _fp_paths["paperforge"] / "indexes" / ".sync-fastpath.json"
                _fp_file.parent.mkdir(parents=True, exist_ok=True)
                _new_digest = self._compute_sync_fastpath_digest(
                    _fp_paths, missing_storage_keys=missing_pdf_storage_keys
                )
                _fp_file.write_text(
                    _json.dumps(
                        {
                            "digest": _new_digest,
                            "data": result.data,
                            "missing_storage_keys": missing_pdf_storage_keys,
                        },
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )
            except Exception:
                pass

        return result

    def prune(
        self,
        paths: dict,
        fresh_index: dict | None = None,
        *,
        fresh_keys: set[str] | None = None,
        dry_run: bool = True,
        source_ok: bool = True,
    ) -> dict:
        """Run orphan paper cleanup. Default dry_run=True (preview only).

        Zotero is the authority: pass ``fresh_keys`` = the live export key
        set so an orphan is a workspace paper absent from Zotero (the index
        snapshot can lag a fresh Zotero addition and falsely orphan it)."""
        from paperforge.worker.prune import prune_orphan_papers

        return prune_orphan_papers(
            self.vault,
            fresh_index=fresh_index,
            fresh_keys=fresh_keys,
            dry_run=dry_run,
            source_ok=source_ok,
        )

    # ── Legacy passthrough (backward-compat for commands/sync.py) ──

    def run_sync(self, verbose: bool = False, json_output: bool = False) -> PFResult:
        """Alias for run(). Returns PFResult (not int|dict)."""
        return self.run(verbose=verbose, json_output=json_output)

    def _check_sqlite_config_and_header(
        self, paths: dict[str, Path], *, all_collections: bool = False
    ) -> tuple[bool, Path | None, str, list[str] | None]:
        """Lightweight Zotero SQLite config, header, and scope-syntax check (ZERO DB backup)."""
        from paperforge.adapters.zotero_sqlite import (
            ZoteroScopeInvalidError,
            ZoteroScopeRequiredError,
        )
        from paperforge.config import load_config

        snap = load_config(self.vault)
        mode = str(snap.values["zotero_source_mode"].value or "sqlite")
        if mode != "sqlite":
            return (False, None, "per_collection", None)

        raw_zdir_cfg = str(snap.values["zotero_data_dir"].value or "").strip()
        zdir = paths.get("zotero_dir")
        db_file = (zdir / "zotero.sqlite") if zdir else None

        if raw_zdir_cfg:
            if not zdir or not db_file or not db_file.is_file():
                raise FileNotFoundError(
                    f"Configured Zotero database not found: {db_file or raw_zdir_cfg}"
                )
        elif not zdir or not db_file or not db_file.is_file():
            return (False, None, "per_collection", None)

        with open(db_file, "rb") as fh:
            hdr = fh.read(16)
        if hdr != b"SQLite format 3\x00":
            raise ValueError(f"Invalid or corrupt Zotero SQLite database header: {db_file}")

        domain_mode = str(snap.values["domain_mode"].value or "per_collection")
        if all_collections:
            return (True, zdir, domain_mode, ["*"])

        raw_sel = snap.values["zotero_selected_collections"].value
        if raw_sel is None:
            raise ZoteroScopeRequiredError(
                "Zotero sync scope is null/unset. Select folders or explicitly authorize full library ['*'] / --all-collections."
            )
        selected: list[str] | None = None
        if isinstance(raw_sel, list):
            selected = [str(x).strip() for x in raw_sel if str(x).strip()]
        else:
            raw_str = str(raw_sel).strip()
            if not raw_str or raw_str.lower() in ("null", "none"):
                raise ZoteroScopeRequiredError(
                    "Zotero sync scope is not configured. Select folders or explicitly authorize ['*'] / --all-collections."
                )
            if raw_str.startswith("["):
                import json as _json

                try:
                    parsed = _json.loads(raw_str)
                except ValueError as exc:
                    raise ZoteroScopeInvalidError(f"Malformed zotero_selected_collections JSON: {exc}") from exc
                if not isinstance(parsed, list):
                    raise ZoteroScopeInvalidError("zotero_selected_collections must be a JSON array")
                selected = [str(x).strip() for x in parsed if str(x).strip()]
            else:
                selected = [s.strip() for s in raw_str.split(",") if s.strip()]

        if not selected:
            raise ZoteroScopeRequiredError(
                "Zotero sync scope is empty []. Select at least one collection or explicitly authorize ['*'] / --all-collections."
            )
        return (True, zdir, domain_mode, selected)

    def _validate_sqlite_selected_collections(
        self,
        zdir: Path,
        selected: list[str],
        *,
        _snapshot: tuple[Any, Any] | None = None,
    ) -> None:
        """Verify selected collection tokens exist in Zotero (reusing *_snapshot* when provided)."""
        from paperforge.adapters.zotero_sqlite import (
            ZoteroScopeInvalidError,
            list_zotero_collections,
        )

        listed = list_zotero_collections(zdir, _snapshot=_snapshot)
        if not listed.get("found"):
            raise RuntimeError(f"Failed to probe Zotero collections in {zdir}: {listed.get('error', 'unknown')}")
        valid_tokens: set[str] = set()
        for col in listed.get("collections", []):
            if col.get("key"):
                valid_tokens.add(str(col["key"]).strip())
            if col.get("name"):
                valid_tokens.add(str(col["name"]).strip())
            if col.get("path"):
                valid_tokens.add(str(col["path"]).strip())
        invalid = [tok for tok in selected if tok not in valid_tokens]
        if invalid:
            raise ZoteroScopeInvalidError(
                f"Configured zotero_selected_collections key(s) not found or expired: {', '.join(invalid)}"
            )

    def _validate_sqlite_source_if_enabled(
        self, paths: dict[str, Path], *, all_collections: bool = False
    ) -> tuple[bool, Path | None, str, list[str] | None]:
        """Check Zotero SQLite configuration & readability; fail closed on DB or scope errors."""
        enabled, zdir, domain_mode, selected = self._check_sqlite_config_and_header(
            paths, all_collections=all_collections
        )
        if not enabled or zdir is None:
            return (False, None, "per_collection", None)
        if selected != ["*"]:
            self._validate_sqlite_selected_collections(zdir, selected or [])
        return (True, zdir, domain_mode, selected)

    def _check_fastpath_or_sqlite_preflight(
        self, *, all_collections: bool = False
    ) -> tuple[dict[str, Path] | None, PFResult | None]:
        import json as _json
        from paperforge.adapters.zotero_sqlite import ZoteroScopeInvalidError, ZoteroScopeRequiredError

        try:
            fastpath_paths = self.resolve_paths()
            # Lightweight config/header/scope-syntax check FIRST (ZERO SQLite backup).
            self._check_sqlite_config_and_header(fastpath_paths, all_collections=all_collections)
            fp_file = fastpath_paths["paperforge"] / "indexes" / ".sync-fastpath.json"
            idx_file = fastpath_paths["index"]
            if fp_file.exists() and idx_file.exists():
                cached = _json.loads(fp_file.read_text(encoding="utf-8"))
                watch_keys = (
                    [str(k) for k in cached.get("missing_storage_keys", []) if k]
                    if isinstance(cached.get("missing_storage_keys"), list)
                    else []
                )
                fastpath_digest = self._compute_sync_fastpath_digest(
                    fastpath_paths, missing_storage_keys=watch_keys
                )
                if cached.get("digest") == fastpath_digest and isinstance(cached.get("data"), dict):
                    from paperforge.worker import asset_index

                    idx_env = asset_index.read_index(self.vault)
                    stored_hash = idx_env.get("export_hash", "") if isinstance(idx_env, dict) else ""
                    if stored_hash and stored_hash == asset_index.compute_export_hash(fastpath_paths):
                        self._self_heal_stale_workspace_registry(fastpath_paths)
                        return fastpath_paths, PFResult(
                            ok=True, command="sync", version=__version__, data=cached["data"]
                        )
            return fastpath_paths, None
        except ZoteroScopeRequiredError as exc:
            return None, PFResult(
                ok=False,
                command="sync",
                version=__version__,
                error=PFError(
                    code=ErrorCode.ZOTERO_SCOPE_REQUIRED,
                    message=str(exc),
                    details={"phase": "sqlite_preflight", "exception_type": type(exc).__name__},
                ),
            )
        except ZoteroScopeInvalidError as exc:
            return None, PFResult(
                ok=False,
                command="sync",
                version=__version__,
                error=PFError(
                    code=ErrorCode.ZOTERO_SCOPE_INVALID,
                    message=str(exc),
                    details={"phase": "sqlite_preflight", "exception_type": type(exc).__name__},
                ),
            )
        except (FileNotFoundError, PermissionError, OSError, ValueError, RuntimeError) as exc:
            return None, PFResult(
                ok=False,
                command="sync",
                version=__version__,
                error=PFError(
                    code=ErrorCode.SYNC_FAILED,
                    message=f"Zotero SQLite source unreadable: {exc}",
                    details={"phase": "sqlite_preflight", "exception_type": type(exc).__name__},
                ),
            )
        except Exception:
            return None, None

    def _self_heal_stale_workspace_registry(self, fastpath_paths: dict[str, Path]) -> None:
        """Re-sync workspace_registry if any sampled row points to a missing/empty note file."""
        import sqlite3

        db_path = fastpath_paths["paperforge"] / "indexes" / "paperforge.db"
        if not db_path.is_file():
            return
        needs_resync = False
        try:
            conn = sqlite3.connect(str(db_path))
            try:
                rows = conn.execute(
                    "SELECT main_note_relpath FROM workspace_registry "
                    "WHERE main_note_relpath IS NOT NULL AND main_note_relpath != '' LIMIT 10"
                ).fetchall()
            finally:
                conn.close()
            for (rel,) in rows:
                rel_str = str(rel or "").replace("\\", "/").strip()
                if not rel_str:
                    continue
                target = self.vault / rel_str
                if not target.is_file() or target.stat().st_size == 0:
                    needs_resync = True
                    break
        except Exception:
            return
        if needs_resync:
            try:
                from paperforge.services.vault_engine import sync_workspace_registry

                sync_workspace_registry(self.vault, lit_root=fastpath_paths["literature"])
            except Exception as exc:
                logger.warning("workspace_registry self-heal skipped: %s", exc)

    def _safe_materialize_sqlite_phase0(
        self, fastpath_paths: dict[str, Path], *, all_collections: bool = False
    ) -> PFResult | None:
        from paperforge.adapters.zotero_sqlite import ZoteroScopeInvalidError, ZoteroScopeRequiredError

        try:
            self._materialize_sqlite_exports_if_enabled(fastpath_paths, all_collections=all_collections)
            return None
        except ZoteroScopeRequiredError as exc:
            return PFResult(
                ok=False,
                command="sync",
                version=__version__,
                error=PFError(
                    code=ErrorCode.ZOTERO_SCOPE_REQUIRED,
                    message=str(exc),
                    details={"phase": "sqlite_materialization", "exception_type": type(exc).__name__},
                ),
            )
        except ZoteroScopeInvalidError as exc:
            return PFResult(
                ok=False,
                command="sync",
                version=__version__,
                error=PFError(
                    code=ErrorCode.ZOTERO_SCOPE_INVALID,
                    message=str(exc),
                    details={"phase": "sqlite_materialization", "exception_type": type(exc).__name__},
                ),
            )
        except Exception as exc:
            return PFResult(
                ok=False,
                command="sync",
                version=__version__,
                error=PFError(
                    code=ErrorCode.SYNC_FAILED,
                    message=f"Zotero SQLite materialization failed: {exc}",
                    details={"phase": "sqlite_materialization", "exception_type": type(exc).__name__},
                ),
            )
