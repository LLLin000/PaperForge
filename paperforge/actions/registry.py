"""Action registry (#163 / T2, #145 §4.2).

A frozen table of data plus plain callables.  Invariants are validated at
import/test time; no descriptor, handler binding, or emitted wire value
contains a command string or argv.
"""

from __future__ import annotations

from collections.abc import Mapping

from paperforge.actions.types import (
    ActionContext,
    ActionIntent,
    ActionRequest,
    ActionSpec,
    PreflightResult,
    require_action_id,
)
from paperforge.core.result import PFResult

# ── domain imports (local, inside handlers — avoids import cycles) ─────────


def _memory_build_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    """memory.build availability: canonical config + library index present;
    papers scope additionally validates keys against the canonical index
    (unknown key = invalid scope, exit 2)."""
    from paperforge.worker.asset_index import read_index

    if not ctx.config:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="action.config_missing",
            availability_reason="Canonical configuration is missing — run `paperforge config init`",
        )
    index = read_index(ctx.vault)
    if index is None:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="action.library_index_missing",
            availability_reason="formal-library.json is missing — run `paperforge sync --rebuild-index`",
        )
    if request.scope.kind == "papers":
        items = index.get("items") if isinstance(index, dict) else index
        canonical_keys = {e["zotero_key"] for e in items or [] if e.get("zotero_key")}
        unknown = sorted(set(request.scope.keys) - canonical_keys)
        if unknown:
            from paperforge.actions.runner import ActionError
            from paperforge.core.errors import ErrorCode

            raise ActionError(
                ErrorCode.ACTION_SCOPE_INVALID.value,
                f"unknown paper keys: {unknown}",
                exit_code=2,
            )
    per_key: tuple = ()
    if request.scope.kind == "papers":
        from paperforge.actions.preflight_projection import project_applicability

        per_key = tuple(project_applicability(ctx.vault, "memory.build", list(request.scope.keys)))
    return PreflightResult(
        availability="available",
        availability_reason_code="action.available",
        availability_reason="Memory substrate can be built",
        per_key=per_key,
        preservation_facts=("Existing paperforge.db remains readable during the build",),
        replacement_facts=(
            "paperforge.db is replaced after the build",
            "Existing vector rows may be invalidated; embedding must be rebuilt separately",
        ),
    )


def _memory_build_handler(ctx: ActionContext, request: ActionRequest) -> PFResult:
    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError, PFResult

    keys = None if request.scope.kind == "all" else list(request.scope.keys)
    from paperforge.memory.builder import build_for_keys

    try:
        counts = build_for_keys(ctx.vault, keys)
        if counts.get("global_rebuild_required"):
            # #164 corrective: a scoped request must never initialize the
            # global substrate — the schema needs a full memory.build(all).
            return PFResult(
                ok=False,
                command="action run",
                version=PF_VERSION,
                error=PFError(
                    code=ErrorCode.ACTION_UNAVAILABLE,
                    message="memory schema requires a full rebuild — "
                    "run `paperforge action run memory.build` (all scope) first",
                ),
            )
    except FileNotFoundError as exc:
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.PATH_NOT_FOUND, message=str(exc)),
        )
    # #167 P0-3: handlers never hardcode follow-ups — reconcile is the
    # SINGLE producer.  The follow-up chain derives the next layer via
    # post-publish reconcile(successful_keys).  T7 O1: per-key outcomes
    # flow from the builder; successful_keys drives the reconcile scope.
    return PFResult(
        ok=True,
        command="action run",
        version=PF_VERSION,
        data=counts,
        successful_keys=counts.get("successful_keys"),
    )


def _library_prune_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    """library.prune availability: canonical config + residual papers
    actually exist (the unified residual report — Zotero is the authority).
    Destructive (deletes workspace/OCR/vector/full-text records), so it is
    confirmation-required and never automatic."""
    if not ctx.config:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="action.config_missing",
            availability_reason="Canonical configuration is missing — run `paperforge config init`",
        )
    try:
        from paperforge.lineage import _detect_residuals

        residuals = _detect_residuals(ctx.vault)
        residual_keys = [str(key) for key in residuals.get("keys", [])]
        if request.scope.kind == "papers":
            selected = set(request.scope.keys)
            residual_keys = [key for key in residual_keys if key in selected]
        if not residual_keys:
            reason_code = (
                "library.no_selected_orphans"
                if request.scope.kind == "papers"
                else "library.no_orphans"
            )
            reason = (
                "None of the selected papers are current residuals"
                if request.scope.kind == "papers"
                else "No residual papers found"
            )
            return PreflightResult(
                availability="unavailable",
                availability_reason_code=reason_code,
                availability_reason=reason,
            )
    except Exception:  # noqa: BLE001
        pass
    return PreflightResult(
        availability="available",
        availability_reason_code="action.available",
        availability_reason="Residual papers can be removed",
        preservation_facts=("Residual workspace/OCR/vector/full-text records will be deleted",),
        replacement_facts=(),
    )


def _library_prune_handler(ctx: ActionContext, request: ActionRequest) -> PFResult:
    """library.prune: delete current residual artifacts within the request scope.

    Candidates come from unified residual detection (Zotero exports = authority),
    never from a workspace scan. The prune re-verifies each selected key against
    the current residual report before deleting anything.
    """

    from pathlib import Path

    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError, PFResult
    from paperforge.lineage import _detect_residuals
    from paperforge.worker.prune import prune_orphan_papers

    try:
        residuals = _detect_residuals(ctx.vault)
        residual_keys = [str(key) for key in residuals.get("keys", [])]
        if request.scope.kind == "papers":
            selected = set(request.scope.keys)
            residual_keys = [key for key in residual_keys if key in selected]
        if not residual_keys:
            if request.scope.kind == "papers":
                return PFResult(
                    ok=False,
                    command="action run",
                    version=PF_VERSION,
                    error=PFError(
                        code=ErrorCode.ACTION_UNAVAILABLE,
                        message="None of the selected papers are current residuals",
                    ),
                )
            return PFResult(
                ok=True,
                command="action run",
                version=PF_VERSION,
                data={"deleted": [], "count": 0, "counts": {}, "carriers": {}},
            )
        # Safety: candidates are the CURRENT residual report keys. A key that
        # stopped being residual between probe and run is never touched.
        try:
            from paperforge.lineage import _workspace_dir_for_key

            candidates = [
                {
                    "key": key,
                    "domain": "",
                    "workspace_dir": _workspace_dir_for_key(ctx.vault, key) or Path(),
                }
                for key in residual_keys
            ]
        except Exception:  # noqa: BLE001 — path resolution is best-effort
            candidates = [
                {"key": key, "domain": "", "workspace_dir": Path()}
                for key in residual_keys
            ]
        result_data = prune_orphan_papers(
            ctx.vault,
            _candidates=candidates,
            dry_run=False,
        )
    except Exception as exc:  # noqa: BLE001 — structured error boundary
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(exc)),
        )
    deleted = result_data.get("deleted", [])
    counts = result_data.get("counts", {})
    failed_keys = result_data.get("failed_keys", [])
    carriers = result_data.get("carriers", {})
    failed = counts.get("failed", 0)
    return PFResult(
        ok=failed == 0,
        command="action run",
        version=PF_VERSION,
        data={
            "deleted": deleted,
            "count": len(deleted),
            "counts": counts,
            "failed_keys": failed_keys,
            "carriers": carriers,
        },
        error=(
            PFError(
                code=ErrorCode.PARTIAL_FAILURE,
                message=f"Prune completed with {failed} carrier failure(s)",
            )
            if failed
            else None
        ),
    )


def _ocr_rebuild_derived_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    """ocr.rebuild_derived availability: canonical config + OCR root — a
    LOCAL derived-layer rebuild (no remote API), so it is automatic."""
    if not ctx.config:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="action.config_missing",
            availability_reason="Canonical configuration is missing — run `paperforge config init`",
        )
    per_key: tuple = ()
    if request.scope.kind == "papers":
        from paperforge.actions.preflight_projection import project_applicability

        per_key = tuple(
            project_applicability(ctx.vault, "ocr.rebuild_derived", list(request.scope.keys))
        )
    return PreflightResult(
        availability="available",
        availability_reason_code="action.available",
        availability_reason="Derived artifacts can be rebuilt locally",
        per_key=per_key,
        preservation_facts=("Raw OCR blocks stay untouched",),
        replacement_facts=("Derived artifacts are regenerated from raw blocks",),
    )


def _resolve_rebuild_workers(key_count: int) -> int:
    """Return bounded worker count for local derived OCR rebuild."""
    import os

    raw = os.environ.get("PAPERFORGE_REBUILD_WORKERS", "").strip()
    if raw:
        try:
            return min(8, max(0, int(raw)))
        except ValueError:
            pass
    if key_count <= 2:
        return 0
    return min(4, max(1, (os.cpu_count() or 2) // 2))


def _ocr_rebuild_derived_handler(ctx: ActionContext, request: ActionRequest) -> PFResult:
    """#168/T7 P0-1: local derived-layer rebuild with stream hooks (resumable & stale-first)."""
    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError, PFResult
    from paperforge.worker.ocr_rebuild import run_derived_rebuild_for_keys

    # Unified candidate selection (maintenance.rebuild_required) for
    # BOTH scopes: in-library + source-verified + rebuildable + real
    # defect.  Yellow quality warnings are reported, never rebuilt as
    # must-fix; any source_issue blocks the rebuild; historical dirs
    # are not library papers.
    from paperforge.worker.ocr_maintenance import (
        collect_maintenance_rows,
        is_quality_warning_row,
        rebuild_required,
    )

    selected_keys_scope = (
        None if request.scope.kind == "all" else list(request.scope.keys)
    )
    lineage_incomplete: set[str] = set()
    try:
        if selected_keys_scope is None:
            from paperforge.lineage import probe_lineage

            lin = probe_lineage(ctx.vault)
        else:
            from paperforge.lineage import observe_lineage_papers

            lin = observe_lineage_papers(ctx.vault, selected_keys_scope)
        papers = lin.get("papers", {}) if isinstance(lin, dict) else {}
        lineage_incomplete = {
            str(k)
            for k, s in papers.items()
            if isinstance(s, dict) and str(s.get("ocr", "")) == "incomplete"
        }
    except Exception:  # noqa: BLE001 — lineage probe is advisory fallback
        lineage_incomplete = set()

    if selected_keys_scope is None:
        rows = collect_maintenance_rows(ctx.vault, include_drift=False)
    else:
        rows = collect_maintenance_rows(
            ctx.vault, include_drift=False, keys=set(selected_keys_scope)
        )
    def _is_blocked(r) -> bool:
        # Auto scope: any source defect + upgrade isolation blocks.
        # Explicit (Rust-dispatched) scope: only conflict/isolation
        # block here — other issues re-verify in the worker (unknown
        # rebuilds offline, conflict refuses).
        if getattr(r, "upgrade_isolated", False):
            return True
        _iss = str(getattr(r, "source_issue", "") or "")
        if selected_keys_scope is None:
            return bool(_iss)
        return _iss == "source_conflict"

    blocked_keys = [r.key for r in rows if _is_blocked(r)]
    keys = [
        r.key
        for r in rows
        if rebuild_required(
            r,
            lineage_incomplete=r.key in lineage_incomplete,
            explicit=selected_keys_scope is not None,
        )
    ]
    from paperforge.worker.ocr_maintenance import is_hard_degraded_row

    quality_keys = [
        r.key
        for r in rows
        if r.key not in blocked_keys
        and r.key not in keys
        and (
            is_quality_warning_row(r)
            or (getattr(r, "quality_checked", False) and is_hard_degraded_row(r))
        )
    ]
    rebuildable = [
        r
        for r in rows
        if getattr(r, "can_rebuild", False)
        and getattr(r, "in_library", True)
        and not str(getattr(r, "source_issue", "") or "")
    ]
    already_current = max(0, len(rebuildable) - len(keys))
    if selected_keys_scope is not None:
        # Selected keys partition disjointly: candidates | blocked |
        # quality | already-current (incl. keys with no row at all).
        already_current = max(
            0,
            len(set(selected_keys_scope))
            - len(keys)
            - len(blocked_keys)
            - len(quality_keys),
        )
    if not keys:
        _data = {
            "rebuilt": [],
            "failed": [],
            "skipped": [],
            "already_current": already_current,
            "blocked": blocked_keys,
            "quality_warnings": quality_keys,
            "resumable": True,
        }
        if blocked_keys and selected_keys_scope is not None:
            return PFResult(
                ok=False,
                command="action run",
                version=PF_VERSION,
                error=PFError(
                    code=ErrorCode.OCR_UPLOAD_FAILED,
                    message=(
                        "OCR rebuild did not run: the requested papers are "
                        "blocked by local source defects (no PDF, missing "
                        "PDF, source conflict or unverifiable source)"
                    ),
                    details={"blocked_keys": blocked_keys},
                ),
                data={**_data, "did_not_run": True},
                successful_keys=None,
            )
        return PFResult(
            ok=True,
            command="action run",
            version=PF_VERSION,
            data=_data,
            successful_keys=None,
        )
    # Papers-scope excluded keys still settle visibly in the stream.
    if selected_keys_scope is not None and ctx.execution_hooks is not None:
        _h = ctx.execution_hooks
        if _h.progress is not None or _h.item_result is not None:
            _total = len(selected_keys_scope)
            _cur = 0
            for _k in blocked_keys:
                _cur += 1
                if _h.progress is not None:
                    _h.progress(_cur, _total, _k)
                if _h.item_result is not None:
                    _h.item_result(_k, "blocked")
            for _k in quality_keys:
                _cur += 1
                if _h.progress is not None:
                    _h.progress(_cur, _total, _k)
                if _h.item_result is not None:
                    _h.item_result(_k, "quality_warning")

    hooks = ctx.execution_hooks
    if hooks is not None and hooks.phase is not None:
        hooks.phase("render")
    current = 0

    def _on_progress(key: str, result: dict) -> None:
        nonlocal current
        current += 1
        if hooks is not None and hooks.progress is not None:
            hooks.progress(current, len(keys), key)
        if hooks is not None and hooks.item_result is not None:
            hooks.item_result(key, str(result.get("status", "unknown")))

    try:
        result = run_derived_rebuild_for_keys(
            ctx.vault,
            keys,
            parallel=_resolve_rebuild_workers(len(keys)),
            on_progress=_on_progress if hooks is not None else None,
            stop_check=hooks.is_stopped if hooks is not None else None,
        )
    except Exception as exc:  # noqa: BLE001 — structured boundary
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(exc)),
        )
    failed = result.get("failed_keys", [])
    skipped = result.get("skipped", [])
    success = result.get("success_keys", [])
    cancelled = (
        bool(skipped)
        and hooks is not None
        and hooks.is_stopped is not None
        and hooks.is_stopped()
    )
    data = {
        "rebuilt": success,
        "failed": failed,
        "skipped": [s.get("key") for s in skipped],
        "already_current": already_current,
        "blocked": blocked_keys,
        "quality_warnings": quality_keys,
        "resumable": True,
    }
    if cancelled:
        data["exit_code"] = 130
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.ACTION_CANCELLED, message="OCR rebuild cancelled"),
            data=data,
            successful_keys=success or None,
        )
    if blocked_keys:
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.PARTIAL_FAILURE,
                message=(
                    f"OCR rebuild incomplete: {len(blocked_keys)} paper(s) "
                    "blocked by local source defects were not rebuilt"
                ),
                details={"blocked_keys": blocked_keys},
            ),
            data=data,
            successful_keys=success or None,
        )
    return PFResult(
        ok=not failed and not skipped,
        command="action run",
        version=PF_VERSION,
        data=data,
        successful_keys=success or None,
    )


def _ocr_run_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    """ocr.run availability: OCR credential available (C1 seam) + per-key
    applicability projected from observation truth (M2-B)."""
    if request.scope.kind == "papers":
        from paperforge.actions.runner import ActionError
        from paperforge.core.errors import ErrorCode
        from paperforge.worker.asset_index import read_index

        index = read_index(ctx.vault)
        items = index.get("items", []) if isinstance(index, dict) else index or []
        canonical_keys = {item["zotero_key"] for item in items if item.get("zotero_key")}
        unknown = sorted(set(request.scope.keys) - canonical_keys)
        if unknown:
            raise ActionError(
                ErrorCode.ACTION_SCOPE_INVALID.value,
                f"unknown paper keys: {unknown}; no papers processed",
                exit_code=2,
            )
    from paperforge.credentials import CredentialKey
    from paperforge.credentials import status as credential_status

    cred = credential_status(CredentialKey("ocr"))
    if cred.state == "missing":
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="credential.missing",
            availability_reason="OCR credential is not configured — run `paperforge auth set ocr --stdin`",
        )
    if cred.state != "available":
        return PreflightResult(
            availability="unavailable",
            availability_reason_code=f"credential.{cred.state}",
            availability_reason="OCR credential unavailable — run `paperforge auth status ocr`",
        )
    per_key: tuple = ()
    if request.scope.kind == "papers":
        from paperforge.actions.preflight_projection import project_applicability

        per_key = tuple(project_applicability(ctx.vault, "ocr.run", list(request.scope.keys)))
    return PreflightResult(
        availability="available",
        availability_reason_code="action.available",
        availability_reason="OCR can run",
        per_key=per_key,
        preservation_facts=("Existing OCR output remains available until replacement",),
        replacement_facts=("OCR provider calls may incur remote cost",),
    )


def _ocr_run_universe(vault) -> list[str] | None:
    """Canonical key universe for ocr.run(scope=all).

    None means the formal library index does not exist yet — the caller
    must fail closed with a sync-first message instead of guessing the
    universe from sync-input exports (Main ruling: never bypass the
    source gate on an unobservable library)."""
    try:
        from paperforge.worker.asset_index import get_index_path, read_index

        if not get_index_path(vault).exists():
            return None
        index = read_index(vault)
    except Exception:  # noqa: BLE001 — unobservable index == missing index
        return None
    items = index.get("items", []) if isinstance(index, dict) else (index or [])
    return sorted({str(i["zotero_key"]) for i in items if i.get("zotero_key")})


def _ocr_run_sync_required_result(ctx, request) -> PFResult:
    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError, PFResult

    return PFResult(
        ok=False,
        command="action run",
        version=PF_VERSION,
        error=PFError(
            code=ErrorCode.ACTION_UNAVAILABLE,
            message=(
                "OCR cannot run before the library is synced: the canonical "
                "paper index (formal-library) is missing — run sync first, "
                "then re-run OCR. Nothing was uploaded."
            ),
            details={"reason_code": "ocr.index_missing_sync_required"},
        ),
        data={
            "exit_code": 1,
            "did_not_run": True,
            "reason_code": "ocr.index_missing_sync_required",
        },
    )


def _redo_selected(ctx: ActionContext, request: ActionRequest) -> PFResult:
    """An explicit, confirmed replacement; never inferred from incomplete local files."""
    from paperforge import __version__
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError
    from paperforge.worker.ocr import recover_redo_orphans, redo_papers_for_keys

    keys = list(dict.fromkeys(request.scope.keys))
    hooks = ctx.execution_hooks
    completed = 0

    def progress(key: str) -> None:
        nonlocal completed
        completed += 1
        if hooks and hooks.progress:
            hooks.progress(completed, len(keys), key)

    recover_redo_orphans(ctx.vault)
    result = redo_papers_for_keys(ctx.vault, keys, progress_callback=progress,
                                  stop_check=hooks.is_stopped if hooks else None)
    done = result["success_keys"]
    error = None
    if result["pending_keys"]:
        error = PFError(code=ErrorCode.ACTION_CANCELLED, message="OCR replacement stopped")
    elif result["failed_keys"] or set(done) != set(keys):
        error = PFError(code=ErrorCode.OCR_UPLOAD_FAILED, message="OCR replacement did not finish for every paper")
    if hooks and hooks.item_result:
        for key in done:
            hooks.item_result(key, "done")
        for key in result["failed_keys"]:
            hooks.item_result(key, "failed")
    return PFResult(ok=error is None, command="action run", version=__version__, data=result,
                    error=error, successful_keys=done)


def _ocr_run_handler(ctx: ActionContext, request: ActionRequest) -> PFResult:
    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError, PFResult
    from paperforge.worker.ocr import run_ocr, set_stream_diagnostics

    if request.redo:
        return _redo_selected(ctx, request)
    keys = None if request.scope.kind == "all" else list(request.scope.keys)
    # Execution-layer preflight enforcement (both scopes): local source
    # defects never reach upload.  Remote-resume papers stay eligible
    # (polling an accepted job uploads nothing); source_conflict is
    # excluded even for resume.  CloudExecution's worker gate is the
    # second belt — this partition keeps excluded papers visible in
    # settlement instead of silently dropped by run_ocr.
    from paperforge.actions.preflight_projection import partition_ocr_run_keys

    if keys is not None:
        universe = list(keys)
        # Papers scope without a canonical index: fail closed with the
        # sync-first message (preflight normally raises earlier; direct
        # handler dispatch must not bypass it).
        try:
            from paperforge.worker.asset_index import get_index_path

            _index_exists = get_index_path(ctx.vault).exists()
        except Exception:  # noqa: BLE001
            _index_exists = False
        if not _index_exists:
            return _ocr_run_sync_required_result(ctx, request)
    else:
        universe = _ocr_run_universe(ctx.vault)
        if universe is None:
            return _ocr_run_sync_required_result(ctx, request)
        if not universe:
            from paperforge import __version__ as _V
            from paperforge.core.errors import ErrorCode as _EC
            from paperforge.core.result import PFError as _PFE, PFResult as _PFR

            return _PFR(
                ok=False,
                command="action run",
                version=_V,
                error=_PFE(
                    code=_EC.ACTION_UNAVAILABLE,
                    message=(
                        "OCR cannot run: the canonical paper index is empty "
                        "— run sync first, then re-run OCR. Nothing was uploaded."
                    ),
                    details={"reason_code": "ocr.index_empty_sync_required"},
                ),
                data={"exit_code": 1, "did_not_run": True,
                      "reason_code": "ocr.index_empty_sync_required"},
            )
    eligible_keys: list[str] = universe
    excluded_outcomes: dict[str, str] = {}
    excluded_reasons: dict[str, str] = {}
    if universe:
        try:
            eligible_keys, excluded = partition_ocr_run_keys(ctx.vault, universe)
        except Exception:  # noqa: BLE001 — partition failure must not upload blind
            eligible_keys, excluded = [], {
                k: ("blocked", "ocr.source_unknown") for k in universe
            }
        for k, (outcome, rc_) in excluded.items():
            excluded_outcomes[k] = outcome
            excluded_reasons[k] = rc_
    keys = eligible_keys if universe else keys
    sink: dict = {}
    hooks = ctx.execution_hooks
    if hooks is not None and hooks.phase is not None:
        hooks.phase("ocr")
    progress_keys: list[str] = []

    def _progress(key: str) -> None:
        progress_keys.append(key)
        if hooks is not None and hooks.progress is not None:
            hooks.progress(
                len(progress_keys),
                len(keys) if keys is not None else None,
                key,
            )

    # #137 stream contract: stdout is machine-only while this action streams;
    # human diagnostics route to stderr (worker.ocr.set_stream_diagnostics).
    set_stream_diagnostics(True)
    try:
        # Nothing eligible: do not call the worker at all (its
        # empty-selected-keys rc=2 would read as a generic failure) —
        # settle excluded keys below as did_not_run.
        rc = 0 if (universe and not eligible_keys) else run_ocr(
            ctx.vault,
            selected_keys=set(keys) if keys is not None else None,
            stop_check=hooks.is_stopped if hooks is not None else None,
            progress_callback=_progress if hooks is not None else None,
            phase_callback=(
                (lambda key, phase: hooks.item_phase(key, phase))
                if hooks is not None and hooks.item_phase is not None
                else None
            ),
            result_sink=sink,
        )
    except Exception as exc:  # noqa: BLE001 — structured boundary
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(exc)),
        )
    finally:
        set_stream_diagnostics(False)
    per_key = sink.get("per_key", {})
    # Excluded papers never reach the worker: settle them here (with
    # progress/item_result so stream consumers see every key) instead
    # of silently dropping them.  no_pdf keeps its legacy "nopdf"
    # status; every other source defect settles as blocked.
    for k, outcome in excluded_outcomes.items():
        if excluded_reasons.get(k) == "ocr.no_pdf":
            _status = "nopdf"
        elif outcome == "blocked":
            _status = "blocked"
        else:
            _status = "noop"
        per_key.setdefault(k, _status)
        if k not in progress_keys:
            # Progress hook now; item_result is emitted by the shared
            # emission loop below from per_key (single emission point).
            _progress(k)
    if hooks is not None and hooks.item_result is not None:
        emitted_item_keys: set[str] = set()
        for key in progress_keys:
            if key in emitted_item_keys:
                continue
            emitted_item_keys.add(key)
            hooks.item_result(key, str(per_key.get(key, "unknown")))
        for key, status in per_key.items():
            if key in emitted_item_keys:
                continue
            if str(status) in ("error", "fatal_error", "blocked", "nopdf"):
                emitted_item_keys.add(key)
                hooks.item_result(key, str(status))
    # M2-D: standardized settlement — outcome vocabulary + summary +
    # successful_keys derived from per_key (single truth).
    from paperforge.core.settlement import settlement_payload

    outcomes = {
        k: (
            "succeeded"
            if s in ("done", "done_degraded")
            else "pending"
            if s in ("queued", "running", "pending")
            else "blocked"
            if s in ("blocked", "nopdf")
            else "failed"
        )
        for k, s in per_key.items()
    }
    settlement = settlement_payload(
        outcomes,
        reason_codes={**excluded_reasons, **{
            k: str(sink.get("reason_codes", {}).get(k, ""))
            for k in outcomes if sink.get("reason_codes", {}).get(k)
        }},
    )
    successful = settlement["successful_keys"]
    # Nothing actually ran (all excluded / empty eligible): never report
    # completed-but-unexecuted as success.
    if rc == 0 and universe and not eligible_keys:
        blocked_keys = sorted(excluded_outcomes)
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.OCR_UPLOAD_FAILED,
                message=(
                    "OCR did not run: every requested paper is blocked by a "
                    "local source defect (no PDF, missing PDF, source conflict "
                    "or unverifiable source) — nothing was uploaded"
                ),
                details={
                    "blocked_keys": blocked_keys,
                    "reason_codes": excluded_reasons,
                },
            ),
            data={
                "exit_code": rc,
                **settlement,
                "blocked_keys": blocked_keys,
                "reason_codes": excluded_reasons,
                "did_not_run": True,
            },
            successful_keys=successful,
        )
    if rc == 0:
        return PFResult(
            ok=True,
            command="action run",
            version=PF_VERSION,
            data={"exit_code": rc, **settlement},
            successful_keys=successful,
        )
    if rc == 130:
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.ACTION_CANCELLED,
                message="OCR watcher stopped; submitted provider jobs continue remotely",
            ),
            data={"exit_code": rc, **settlement},
            successful_keys=successful,
        )
    # rc == 1: blocked/failed/pending/busy are distinct terminals.  Explicit
    # HTTP 401/403 upload denials, missing PDF, and missing token are blocked;
    # only genuinely pending work keeps the poll-timeout instruction.
    # Resuming a blocked batch would spend quota on a job the provider refused.
    summary = settlement.get("summary", {}) if isinstance(settlement, dict) else {}
    blocked_count = int(summary.get("blocked", 0) or 0)
    failed_count = int(summary.get("failed", 0) or 0)
    pending_count = int(summary.get("pending", 0) or 0)
    failed_keys = list(sink.get("failed_keys", []) or [])
    blocked_keys = sorted(
        str(key)
        for key, outcome in (outcomes or {}).items()
        if outcome == "blocked"
    )
    unconfirmed = list(sink.get("unconfirmed_keys", []) or [])
    rate_limited = list(sink.get("rate_limited_keys", []) or [])
    if unconfirmed:
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.OCR_UPLOAD_FAILED,
                message=(
                    f"OCR 上传结果未确认（{', '.join(unconfirmed[:3])}）：请按论文和提交时间检查服务商任务列表（如有），"
                    "然后联系 PaperForge 支持对账；未找到任务不代表上传失败。远端状态不明时，请勿重新提交或删除本地记录。 "
                    "OCR submission unconfirmed; the provider may have accepted it. Check its task list if available, "
                    "then contact PaperForge support. An absent match does not prove failure; do not resubmit or delete the local record."
                ),
                details={"failed_keys": unconfirmed},
            ),
            data={"exit_code": rc, **settlement, "pending_keys": sink.get("pending_keys", []),
                  "failed_keys": failed_keys, "blocked_keys": blocked_keys},
            successful_keys=successful,
        )
    result_unavailable = list(sink.get("result_unavailable_keys", []) or [])
    if result_unavailable:
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.OCR_RESULT_INVALID,
                message=(
                    f"Remote OCR finished but its result could not be retrieved for {', '.join(result_unavailable[:3])}; "
                    "check the provider before retrying. The original job identity is preserved."
                ),
                details={"failed_keys": result_unavailable},
            ),
            data={"exit_code": rc, **settlement, "pending_keys": sink.get("pending_keys", []),
                  "failed_keys": failed_keys, "blocked_keys": blocked_keys},
            successful_keys=successful,
        )
    if rate_limited and not pending_count:
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.OCR_RESULT_INVALID,
                message="OCR provider rate limit or quota rejected the upload; check quota before retrying",
                details={"failed_keys": rate_limited},
            ),
            data={"exit_code": rc, **settlement, "pending_keys": sink.get("pending_keys", []),
                  "failed_keys": failed_keys, "blocked_keys": blocked_keys},
            successful_keys=successful,
        )
    if blocked_count and not pending_count:
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.OCR_UPLOAD_FAILED,
                message=(
                    "OCR is blocked and needs credentials or source files before retry — "
                    "check the failed keys, fix auth/PDF access, then re-run; "
                    "nothing was re-uploaded by this result"
                ),
                details={"blocked_keys": blocked_keys, "failed_keys": failed_keys},
            ),
            data={
                "exit_code": rc,
                **settlement,
                "pending_keys": sink.get("pending_keys", []),
                "failed_keys": failed_keys,
                "blocked_keys": blocked_keys,
            },
            successful_keys=successful,
        )
    if failed_count and not pending_count:
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.OCR_RESULT_INVALID,
                message="OCR failed for some papers — fix the failed keys before re-running",
                details={"failed_keys": failed_keys},
            ),
            data={
                "exit_code": rc,
                **settlement,
                "pending_keys": sink.get("pending_keys", []),
                "failed_keys": failed_keys,
            },
            successful_keys=successful,
        )
    return PFResult(
        ok=False,
        command="action run",
        version=PF_VERSION,
        error=PFError(
            code=ErrorCode.OCR_POLL_TIMEOUT,
            message=(
                f"OCR has pending jobs and quota-rejected papers ({', '.join(rate_limited[:3])}); check status and quota before retrying"
                if rate_limited else
                f"OCR has pending jobs and failed or blocked papers ({', '.join(failed_keys[:3])}); check status and fix failures before retrying"
                if failed_count or blocked_count else
                "OCR: some items still processing on the server — re-run to continue polling without new uploads"
            ),
        ),
        data={
            "exit_code": rc,
            **settlement,
            "pending_keys": sink.get("pending_keys", []),
            "failed_keys": failed_keys,
        },
        successful_keys=successful,
    )


def _embed_build_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    """embed.build availability: credential available and builder not
    mid-flight (global substrate operation, #159)."""
    from paperforge.credentials import CredentialKey
    from paperforge.credentials import status as credential_status

    cred = credential_status(CredentialKey("embedding"))
    if cred.state == "missing":
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="credential.missing",
            availability_reason="Embedding credential is not configured — run `paperforge auth set embedding --stdin`",
        )
    if cred.state != "available":
        return PreflightResult(
            availability="unavailable",
            availability_reason_code=f"credential.{cred.state}",
            availability_reason="Embedding credential unavailable — run `paperforge auth status embedding`",
        )
    return PreflightResult(
        availability="available",
        availability_reason_code="action.available",
        availability_reason="Vector substrate can be built",
        preservation_facts=("Existing vector rows remain available until replacement commit",),
        replacement_facts=("Embedding provider calls may incur remote cost",),
    )


def _embed_build_handler(ctx: ActionContext, request: ActionRequest) -> PFResult:
    """embed.build: the GLOBAL substrate operation — always all-scope, full
    rebuild over the canonical library."""
    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError, PFResult
    from paperforge.services.embedding import run_embedding_build
    from paperforge.worker.asset_index import read_index

    envelope = read_index(ctx.vault)
    items = envelope.get("items") if isinstance(envelope, dict) else (envelope or [])
    hooks = ctx.execution_hooks
    if hooks is not None and hooks.phase is not None:
        hooks.phase("embedding")
        # #334: the build's first phase is the prepare step (substrate assessment,
        # candidate recovery, the vec0 extension import). Naming it here means a stall
        # inside that import reads as "still preparing" instead of silence after
        # "embedding" — the stall itself stays uninterruptible, but it is no longer
        # indistinguishable from a dead child.
        hooks.phase("preparing")

    def _on_progress(current: int, total: int, key: str) -> None:
        if hooks is not None and hooks.progress is not None:
            hooks.progress(current, total, key)

    def _on_item_result(key: str, status: str) -> None:
        if hooks is not None:
            if hooks.paper_settled is not None:
                hooks.paper_settled(key, status, None)
            if hooks.item_result is not None:
                hooks.item_result(key, status)

    sink: dict = {}
    try:
        rc = run_embedding_build(
            ctx.vault,
            items,
            keys=None,
            force=True,
            resume=False,
            json=True,
            stop_check=hooks.is_stopped if hooks else None,
            on_progress=_on_progress if hooks else None,
            on_item_result=_on_item_result if hooks else None,
            emit_events=False,
            result_sink=sink,
        )
    except Exception as exc:  # noqa: BLE001
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(exc)),
        )
    result = sink.get("result")
    if result is not None and isinstance(result, PFResult):
        result.command = "action run"
        return result
    if rc == 130 or (hooks is not None and hooks.is_stopped is not None and hooks.is_stopped()):
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.ACTION_CANCELLED, message="Embed build cancelled"),
            data={"exit_code": 130},
        )
    return PFResult(
        ok=rc == 0,
        command="action run",
        version=PF_VERSION,
        data={"exit_code": rc},
        error=PFError(code=ErrorCode.INTERNAL_ERROR, message="embed run produced no PFResult") if rc else None,
    )


def _embed_resume_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    """embed.resume availability: canonical embedding credential available
    (#173/C1) and the vector builder is not mid-flight."""
    from paperforge.credentials import CredentialKey
    from paperforge.credentials import status as credential_status

    cred = credential_status(CredentialKey("embedding"))
    if cred.state == "missing":
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="credential.missing",
            availability_reason="Embedding credential is not configured — run `paperforge auth set embedding --stdin`",
        )
    if cred.state != "available":
        return PreflightResult(
            availability="unavailable",
            availability_reason_code=f"credential.{cred.state}",
            availability_reason="Embedding credential unavailable — run `paperforge auth status embedding`",
        )
    try:
        from paperforge.embedding.build_state import read_vector_build_state

        state = read_vector_build_state(ctx.vault)
        if state.get("status") == "running":
            return PreflightResult(
                availability="busy",
                availability_reason_code="vector.build_in_progress",
                availability_reason="A vector build is already running",
            )
    except Exception:
        pass
    # #166 P0-1 (substrate ≠ availability): a GLOBAL substrate defect (model
    # changed / layout incompatible / legacy identity) makes a papers-scoped
    # resume fail-fast in run_build — surface it here as unavailable so the
    # runner never attempts it.  The global embed.build intent is what
    # reconciles it.
    if request.scope.kind == "papers":
        from paperforge.embedding.substrate import assess_vector_substrate

        substrate = assess_vector_substrate(ctx.vault)
        if not substrate.compatible and substrate.db_exists:
            return PreflightResult(
                availability="unavailable",
                availability_reason_code="vector.substrate_incompatible",
                availability_reason=(
                    "Vector substrate requires a global rebuild — run "
                    "`paperforge action run embed.build` first"
                ),
            )
    per_key: tuple = ()
    if request.scope.kind == "papers":
        from paperforge.actions.preflight_projection import project_applicability

        per_key = tuple(project_applicability(ctx.vault, "embed.resume", list(request.scope.keys)))
    return PreflightResult(
        availability="available",
        availability_reason_code="action.available",
        availability_reason="Vector embedding can resume",
        per_key=per_key,
        preservation_facts=("Existing vector rows remain available until replacement commit",),
        replacement_facts=("Embedding provider calls may incur remote cost",),
    )


def _embed_resume_handler(ctx: ActionContext, request: ActionRequest) -> PFResult:
    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError, PFResult
    from paperforge.services.embedding import run_embedding_build
    from paperforge.worker.asset_index import read_index

    envelope = read_index(ctx.vault)
    items = envelope.get("items") if isinstance(envelope, dict) else (envelope or [])
    keys = list(request.scope.keys) if request.scope.kind == "papers" else None
    hooks = ctx.execution_hooks
    if hooks is not None and hooks.phase is not None:
        hooks.phase("embedding")
        # #334: the build's first phase is the prepare step (substrate assessment,
        # candidate recovery, the vec0 extension import). Naming it here means a stall
        # inside that import reads as "still preparing" instead of silence after
        # "embedding" — the stall itself stays uninterruptible, but it is no longer
        # indistinguishable from a dead child.
        hooks.phase("preparing")

    def _on_progress(current: int, total: int, key: str) -> None:
        if hooks is not None and hooks.progress is not None:
            hooks.progress(current, total, key)

    def _on_item_result(key: str, status: str) -> None:
        if hooks is not None:
            if hooks.paper_settled is not None:
                hooks.paper_settled(key, status, None)
            if hooks.item_result is not None:
                hooks.item_result(key, status)

    sink: dict = {}
    try:
        rc = run_embedding_build(
            ctx.vault,
            items,
            keys=keys,
            force=False,
            resume=True,
            json=True,
            stop_check=hooks.is_stopped if hooks else None,
            on_progress=_on_progress if hooks else None,
            on_item_result=_on_item_result if hooks else None,
            emit_events=False,
            result_sink=sink,
        )
    except Exception as exc:  # noqa: BLE001 — structured error boundary
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(exc)),
        )
    result = sink.get("result")
    if result is not None and isinstance(result, PFResult):
        result.command = "action run"
        return result
    if rc == 130 or (hooks is not None and hooks.is_stopped is not None and hooks.is_stopped()):
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.ACTION_CANCELLED, message="Embed resume cancelled"),
            data={"exit_code": 130},
        )
    return PFResult(
        ok=rc == 0,
        command="action run",
        version=PF_VERSION,
        data={"exit_code": rc},
        error=PFError(code=ErrorCode.INTERNAL_ERROR, message="embed run produced no PFResult") if rc else None,
    )

# ── the registry ───────────────────────────────────────────────────────────

def _foundation_update_handler(ctx: ActionContext, request: ActionRequest) -> PFResult:
    """foundation.update (#174): refresh the installed distribution via the
    pure lifecycle service (no prompts, no stdout, fresh-child verified,
    pointer published with the OBSERVED version).  Zero arbitrary args."""
    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError
    from paperforge.worker.update import perform_update

    result = perform_update(ctx.vault)
    if result.get("cancelled"):
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            data={"cancelled": True},
            error=PFError(
                code=ErrorCode.ACTION_CANCELLED,
                message="update cancelled",
            ),
        )
    return PFResult(
        ok=result["ok"],
        command="action run",
        version=PF_VERSION,
        data={k: v for k, v in result.items() if k != "ok"},
        error=(
            PFError(
                code=ErrorCode.INTERNAL_ERROR,
                message=result.get("error", "update failed"),
            )
            if not result["ok"]
            else None
        ),
    )


def _foundation_update_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    # #174: update is a POST-bootstrap lifecycle operation — no published
    # pointer means the runtime was never set up, so install/setup is the
    # correct next action, not update (symmetric with foundation.repair).
    from paperforge.runtime_pointer import read_pointer

    if read_pointer() is None:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="pointer.missing",
            availability_reason="No runtime pointer published — run bootstrap install + paperforge setup",
        )
    return PreflightResult(
        availability="available",
        availability_reason_code="ok",
        availability_reason="Update is available on demand",
    )


def _foundation_repair_handler(ctx: ActionContext, request: ActionRequest) -> PFResult:
    """foundation.repair (#174): runtime LIFECYCLE repair — re-ensure deps
    and re-publish the pointer after fresh-child verification.  Distinct
    from the literature/OCR repair; zero arbitrary args."""
    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError
    from paperforge.worker.runtime_repair import perform_runtime_repair

    result = perform_runtime_repair()
    if result.get("cancelled"):
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            data={"cancelled": True},
            error=PFError(
                code=ErrorCode.ACTION_CANCELLED,
                message="runtime repair cancelled",
            ),
        )
    return PFResult(
        ok=result["ok"],
        command="action run",
        version=PF_VERSION,
        data={k: v for k, v in result.items() if k != "ok"},
        error=(
            PFError(
                code=ErrorCode.INTERNAL_ERROR,
                message=result.get("error", "runtime repair failed"),
            )
            if not result["ok"]
            else None
        ),
    )


def _foundation_repair_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    from paperforge.runtime_pointer import read_pointer

    if read_pointer() is None:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="pointer.missing",
            availability_reason="No runtime pointer published — run bootstrap install + paperforge setup",
        )
    return PreflightResult(
        availability="available",
        availability_reason_code="ok",
        availability_reason="Runtime repair can verify and re-publish the pointer",
    )


def validate_registry(registry: Mapping[str, ActionSpec] | None = None) -> list[str]:
    """Registry invariant audit; empty list = valid."""
    problems: list[str] = []
    table = registry if registry is not None else ACTION_REGISTRY
    seen: set[str] = set()
    for action_id, spec in table.items():
        if action_id in seen:
            problems.append(f"duplicate action id: {action_id}")
        seen.add(action_id)
        if spec.action_id != action_id:
            problems.append(f"{action_id}: spec.action_id mismatch")
        try:
            require_action_id(action_id)
        except ValueError as exc:
            problems.append(str(exc))
        if not callable(spec.handler):
            problems.append(f"{action_id}: handler is not callable")
        if not callable(spec.preflight):
            problems.append(f"{action_id}: preflight is not callable")
        unknown_kinds = [k for k in spec.scope_kinds if k not in ("all", "papers")]
        if unknown_kinds:
            problems.append(f"{action_id}: unknown scope kinds {unknown_kinds}")
        if spec.cost == "remote_possible" and spec.confirmation != "required":
            problems.append(f"{action_id}: remote_possible requires confirmation")
        if spec.cost == "remote_possible" and spec.automatic:
            problems.append(f"{action_id}: remote_possible cannot be automatic")
        if spec.impact == "destructive" and spec.confirmation != "required":
            problems.append(f"{action_id}: destructive requires confirmation")
        if spec.impact == "destructive" and spec.automatic:
            problems.append(f"{action_id}: destructive cannot be automatic")
        if spec.automatic and (spec.cost != "local" or spec.impact == "destructive"):
            problems.append(f"{action_id}: automatic actions are local and non-destructive")
        if spec.confirmation not in ("none", "required"):
            problems.append(f"{action_id}: invalid confirmation policy")
        if spec.execution_mode not in ("result", "stream"):
            problems.append(f"{action_id}: invalid execution_mode {spec.execution_mode!r}")
    return problems


def _index_run_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    """Unified incremental index.run preflight (OCR -> Memory -> Embedding)."""
    from paperforge.core import timing
    from paperforge.services.index_pipeline import plan_index_run
    from paperforge.worker.asset_index import read_index

    if not ctx.config:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="action.config_missing",
            availability_reason="Canonical configuration is missing — run `paperforge config init`",
        )
    if read_index(ctx.vault) is None:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="action.library_index_missing",
            availability_reason="formal-library.json is missing — run `paperforge sync --rebuild-index`",
        )
    keys = None if request.scope.kind == "all" else list(request.scope.keys)
    try:
        with timing.phase("index.preflight"):
            plan = plan_index_run(ctx.vault, keys=keys)
    except ValueError as exc:
        from paperforge.actions.runner import ActionError
        from paperforge.core.errors import ErrorCode

        raise ActionError(
            ErrorCode.ACTION_SCOPE_INVALID.value,
            str(exc),
            exit_code=2,
        ) from exc

    if plan["needs_ocr_keys"] and not plan["ocr_configured"]:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="credential.missing",
            availability_reason="OCR credential is not configured — configure OCR service first",
        )

    per_key: tuple = ()
    if request.scope.kind == "papers":
        from paperforge.actions.preflight_projection import project_applicability

        per_key = tuple(project_applicability(ctx.vault, "ocr.run", list(request.scope.keys)))

    return PreflightResult(
        availability="available",
        availability_reason_code="action.available",
        availability_reason=(
            f"Ready to index {plan['total_selected']} paper(s) "
            f"(new OCR: {len(plan['needs_ocr_keys'])}, ~{plan['needs_ocr_pages']} page(s); "
            f"target: {plan['target_label']})"
        ),
        per_key=per_key,
        preservation_facts=(
            "Untouched papers keep existing vectors intact (incremental upsert)",
            f"{len(plan['skip_ocr_keys'])} already-OCR paper(s) skip remote OCR",
        ),
        replacement_facts=(
            str(plan["upload_disclosure"]),
            (
                "Embedding is not configured; papers settle as indexed_text_only (已 OCR)"
                if plan["degraded_to_ocr_only"]
                else f"Incremental embeddings will promote papers to {plan['target_status']}"
            ),
        ),
    )


def index_run_describe_preflight(ctx: ActionContext, request: ActionRequest) -> PreflightResult:
    """Metadata-only index.run availability for `action describe`.

    Deliberately skips ``plan_index_run`` (a whole-library scan): describing the
    action must not cost a full-library plan. Scope validation and the locked
    plan re-check still run at submission time via ``_index_run_preflight``.
    """
    from paperforge.worker.asset_index import read_index

    if not ctx.config:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="action.config_missing",
            availability_reason="Canonical configuration is missing — run `paperforge config init`",
        )
    if read_index(ctx.vault) is None:
        return PreflightResult(
            availability="unavailable",
            availability_reason_code="action.library_index_missing",
            availability_reason="formal-library.json is missing — run `paperforge sync --rebuild-index`",
        )
    return PreflightResult(
        availability="available",
        availability_reason_code="action.available",
        availability_reason="Index action available; per-scope plan is computed at confirmation",
    )


def _index_run_handler(ctx: ActionContext, request: ActionRequest) -> PFResult:
    from paperforge import __version__ as PF_VERSION
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError, PFResult
    from paperforge.services.index_pipeline import run_index_pipeline

    keys = None if request.scope.kind == "all" else list(request.scope.keys)
    try:
        outcome = run_index_pipeline(
            ctx.vault,
            keys=keys,
            hooks=ctx.execution_hooks,
            expected_plan_token=getattr(request, "plan_token", None),
            require_plan_token_for_remote=True,
        )
    except ValueError as exc:
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.ACTION_SCOPE_INVALID, message=str(exc)),
        )
    except Exception as exc:  # noqa: BLE001 — structured action boundary
        return PFResult(
            ok=False,
            command="action run",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(exc)),
        )

    ok = bool(outcome.get("ok"))
    err = None
    if not ok:
        err_code_str = str(outcome.get("error_code") or "")
        code_map = {
            "credential.missing": ErrorCode.CREDENTIAL_MISSING,
            "action.cancelled": ErrorCode.ACTION_CANCELLED,
            "action.busy": ErrorCode.ACTION_BUSY,
            "action.confirmation_required": ErrorCode.ACTION_CONFIRMATION_REQUIRED,
            "precondition.failed": ErrorCode.PRECONDITION_FAILED,
        }
        err_code = code_map.get(err_code_str, ErrorCode.PARTIAL_FAILURE)
        err = PFError(
            code=err_code,
            message=str(outcome.get("message") or "Incremental index run failed for some papers"),
            details={
                "failed_keys": outcome.get("failed_keys", []),
                "outcomes_by_key": outcome.get("outcomes_by_key", {}),
            },
        )
    return PFResult(
        ok=ok,
        command="action run",
        version=PF_VERSION,
        data=outcome,
        successful_keys=outcome.get("successful_keys", []),
        error=err,
    )


_SPECS: tuple[ActionSpec, ...] = (
    ActionSpec(
        action_id="foundation.update",
        label_code="action.foundation.update",
        description_code="action.foundation.update.description",
        handler=_foundation_update_handler,
        preflight=_foundation_update_preflight,
        scope_kinds=("all",),
        cost="remote_possible",
        impact="mutating",
        confirmation="required",
        automatic=False,
        interruptible=True,
        execution_mode="stream",
    ),
    ActionSpec(
        action_id="foundation.repair",
        label_code="action.foundation.repair",
        description_code="action.foundation.repair.description",
        handler=_foundation_repair_handler,
        preflight=_foundation_repair_preflight,
        scope_kinds=("all",),
        cost="remote_possible",
        impact="mutating",
        confirmation="required",
        automatic=False,
        interruptible=True,
        execution_mode="result",
    ),
    ActionSpec(
        # The memory builder also invalidates vector rows when OCR-derived
        # units change. Vector ownership stays with the embed layer, so this
        # action is destructive and must never run as an automatic follow-up.
        action_id="memory.build",
        label_code="action.memory.build",
        description_code="action.memory.build.description",
        handler=_memory_build_handler,
        preflight=_memory_build_preflight,
        scope_kinds=("all", "papers"),
        cost="local",
        impact="destructive",
        confirmation="required",
        automatic=False,
        interruptible=True,
        execution_mode="result",
    ),
    ActionSpec(
        # #135: full-text (paperforge.db papers/FTS) index realignment —
        # the DB's own "prune": rebuilds the papers table from the canonical
        # library and may invalidate vectors through the shared memory builder.
        # Keep it explicit and confirmation-required; it is not safe to run
        # automatically while the embed layer owns vector state.
        action_id="memory.rebuild",
        label_code="action.memory.rebuild",
        description_code="action.memory.rebuild.description",
        handler=_memory_build_handler,
        preflight=_memory_build_preflight,
        scope_kinds=("all",),
        cost="local",
        impact="destructive",
        confirmation="required",
        automatic=False,
        interruptible=True,
        execution_mode="result",
    ),
    ActionSpec(
        action_id="library.prune",
        label_code="action.library.prune",
        description_code="action.library.prune.description",
        handler=_library_prune_handler,
        preflight=_library_prune_preflight,
        scope_kinds=("all", "papers"),
        cost="local",
        impact="destructive",
        confirmation="required",
        automatic=False,
        interruptible=True,
        execution_mode="result",
    ),
    ActionSpec(
        action_id="embed.resume",
        label_code="action.embed.resume",
        description_code="action.embed.resume.description",
        handler=_embed_resume_handler,
        preflight=_embed_resume_preflight,
        scope_kinds=("all", "papers"),
        cost="remote_possible",
        impact="mutating",
        confirmation="required",
        automatic=False,
        interruptible=True,
        execution_mode="stream",
    ),
    ActionSpec(
        action_id="embed.build",
        label_code="action.embed.build",
        description_code="action.embed.build.description",
        handler=_embed_build_handler,
        preflight=_embed_build_preflight,
        scope_kinds=("all",),
        cost="remote_possible",
        impact="mutating",
        confirmation="required",
        automatic=False,
        interruptible=True,
        execution_mode="stream",
    ),
    ActionSpec(
        action_id="ocr.run",
        label_code="action.ocr.run",
        description_code="action.ocr.run.description",
        handler=_ocr_run_handler,
        preflight=_ocr_run_preflight,
        scope_kinds=("all", "papers"),
        cost="remote_possible",
        impact="mutating",
        confirmation="required",
        automatic=False,
        interruptible=True,
        execution_mode="stream",
    ),
    ActionSpec(
        action_id="ocr.rebuild_derived",
        label_code="action.ocr.rebuild_derived",
        description_code="action.ocr.rebuild_derived.description",
        handler=_ocr_rebuild_derived_handler,
        preflight=_ocr_rebuild_derived_preflight,
        scope_kinds=("all", "papers"),
        cost="local",
        impact="mutating",
        confirmation="none",
        automatic=True,
        interruptible=True,
        execution_mode="stream",
    ),
    ActionSpec(
        action_id="index.run",
        label_code="action.index.run",
        description_code="action.index.run.description",
        handler=_index_run_handler,
        preflight=_index_run_preflight,
        scope_kinds=("all", "papers"),
        cost="remote_possible",
        impact="mutating",
        confirmation="required",
        automatic=False,
        interruptible=True,
        execution_mode="stream",
    ),
)


#: Action ids a capability envelope may advertise that the ACTION PIPELINE does
#: not execute. The plugin routes these by `verb` (settings.ts) or through a
#: dedicated flow, and `paperforge action run <id>` must keep rejecting them —
#: which is exactly why they are not in ACTION_REGISTRY (#223).
#:
#: Keeping them in one declared table is the point: before this, probe emitted
#: seventeen ids that no registry knew about and only the plugin's dispatcher
#: did (or did not) handle, so a new one could reach a user as a dead button.
NON_REGISTRY_ACTIONS: Mapping[str, str] = {
    "foundation.setup": "setup journey (verb 'setup')",
    "foundation.update_python": "manual Python-install guidance (verb 'update')",
    "installation.probe": "installation re-probe after detection failure (verb 'probe')",
    "help.probe": "help re-probe after detection failure (verb 'probe')",
    "help.restore": "help/skill redeploy flow (verb 'setup')",
    "library.setup": "setup journey from the Library module (verb 'setup')",
    "library.configure": "setup guide at the module config step (verb 'set_config')",
    "library.probe": "re-probe (verb 'probe')",
    "library.sync": "client.sync() (verb 'sync'), not a pipeline action",
    "memory.probe": "re-probe (verb 'probe')",
    "memory.restore_backup": "client.memoryRestoreBackup (verb 'restore_backup')",
    "memory.upgrade_backend": "client.embedMigrate (verb 'rebuild_index')",
    "memory.install_vector_deps": "external runtime repair guidance (verb 'install') — paperforge runtime repair",
    "ocr.probe": "re-probe (verb 'probe')",
    "ocr.enable": "setup guide at the module config step (verb 'set_config')",
    "ocr.configure": "setup guide at the module config step (verb 'set_config')",
    "ocr.diagnose": "diagnostics report (verb 'investigate')",
    "ocr.report_issue": "issue-draft flow (verb 'investigate')",
    "ocr.setup": "setup journey (verb 'setup')",
}


class UnknownActionId(ValueError):
    """An envelope advertised an action id nothing can execute."""


def classify_action_id(action_id: str) -> str:
    """'registry' | 'non_registry' — and fail loudly on anything else.

    This is the single place that answers "can this id be executed, and by
    whom"; a probe that advertises an unclassified id would otherwise reach a
    user as a control that does nothing.
    """
    if action_id in ACTION_REGISTRY:
        return "registry"
    if action_id in NON_REGISTRY_ACTIONS:
        return "non_registry"
    raise UnknownActionId(
        f"action id {action_id!r} is neither registered nor a declared "
        "non-registry action; add it to ACTION_REGISTRY (it runs through the "
        "action pipeline) or to NON_REGISTRY_ACTIONS with its dispatch owner"
    )


def validate_action_vocabulary() -> list[str]:
    """Invariants over the two tables; empty list = valid."""
    problems: list[str] = []
    overlap = sorted(set(ACTION_REGISTRY) & set(NON_REGISTRY_ACTIONS))
    if overlap:
        problems.append(f"ids in both tables: {overlap}")
    for action_id, owner in NON_REGISTRY_ACTIONS.items():
        if not owner.strip():
            problems.append(f"{action_id}: non-registry entry needs a dispatch owner")
    for action_id in ACTION_REGISTRY:
        if action_id in NON_REGISTRY_ACTIONS:
            problems.append(f"{action_id}: registered actions cannot be non-registry")
    return problems


class RegistryError(RuntimeError):
    """Raised at import time when the frozen table violates an invariant."""


def _build_registry(specs: tuple[ActionSpec, ...]) -> dict[str, ActionSpec]:
    """Build the lookup dict from the literal tuple — duplicate ids are
    detectable here (a literal dict would silently overwrite) and invariant
    violations fail loudly instead of being recorded for later."""
    table: dict[str, ActionSpec] = {}
    for spec in specs:
        if spec.action_id in table:
            raise RegistryError(f"duplicate action id: {spec.action_id}")
        problems = validate_registry({spec.action_id: spec})
        if problems:
            raise RegistryError(f"invalid action {spec.action_id}: {'; '.join(problems)}")
        table[spec.action_id] = spec
    return table



ACTION_REGISTRY: Mapping[str, ActionSpec] = _build_registry(_SPECS)
_VOCABULARY_PROBLEMS = validate_action_vocabulary()
if _VOCABULARY_PROBLEMS:
    raise RegistryError(
        "invalid action vocabulary: " + "; ".join(_VOCABULARY_PROBLEMS)
    )



def emit_next_action(intent: ActionIntent) -> object:
    """#145 §5.2: registry hydration of an emission-time intent into the
    next_actions v1 wire model.  Unknown action ids fail closed.  The wire
    carries no dedupe_key; policy fields come from the registry, never from
    the producer."""
    from paperforge.core.next_actions import NextAction, NextActionScope

    spec = ACTION_REGISTRY[intent.action_id]  # KeyError = unknown action
    scope: NextActionScope
    if intent.scope.kind == "papers":
        scope = NextActionScope(kind="papers", keys=tuple(intent.scope.keys))
    else:
        scope = NextActionScope(kind="all")
    return NextAction(
        action_id=intent.action_id,
        scope=scope,
        automatic=spec.automatic,
        cost=spec.cost,
        impact=spec.impact,
        confirmation=spec.confirmation,
        reason=intent.trigger_reason,
    )




