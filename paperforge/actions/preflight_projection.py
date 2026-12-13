"""M2-B (Control Plane Closure): per-paper applicability projection.

Applicability answers 'for THIS paper's current state, SHOULD this action
run?' and is strictly orthogonal to availability ('can the system run it
NOW').  It is projected from the OBSERVATION truth — probe lineage states
+ details (the materialization-judgment SSOT) — preflight NEVER
re-implements deficit tables by reading meta/raw/tree itself.
"""

from __future__ import annotations

from pathlib import Path

from paperforge.actions.types import Applicability, PaperPreflight


def source_issue_for(vault: Path | None, key: str) -> str:
    """SourceIdentity contract: '' or no_pdf/pdf_missing/source_conflict/
    source_unknown.  Module absent (peer not landed) -> '' (legacy
    behaviour); any other failure -> source_unknown (fail closed)."""
    if vault is None:
        return ""
    try:
        from paperforge.worker.ocr_source import source_issue
    except ImportError:
        return ""
    try:
        return str(source_issue(vault, key) or "")
    except Exception:  # noqa: BLE001 — unverifiable source must not upload
        return "source_unknown"


def source_issues_batch(vault: Path, keys: list[str]) -> dict[str, str]:
    """One-shot batch verdicts (library loaded once by SourceIdentity).

    Module absent -> all '' (legacy behaviour); batch failure ->
    source_unknown per key (fail closed).  Falls back to the singular
    API only when the plural one is unavailable (older impls/tests)."""
    if not keys:
        return {}
    try:
        from paperforge.worker.ocr_source import source_issues
    except ImportError:
        try:
            from paperforge.worker.ocr_source import source_issue as _single
        except ImportError:
            return {k: "" for k in keys}
        out: dict[str, str] = {}
        for k in keys:
            try:
                out[k] = str(_single(vault, k) or "")
            except Exception:  # noqa: BLE001
                out[k] = "source_unknown"
        return out
    try:
        result = source_issues(vault, keys)
        return {k: str(result.get(k) or "") if k in result else "source_unknown" for k in keys}
    except Exception:  # noqa: BLE001
        return {k: "source_unknown" for k in keys}


def is_remote_resume(state: dict[str, object]) -> bool:
    """A paper with a live remote job: continuation polling, not a new
    upload.  Preflight marks it blocked (no new dispatch) but execution
    must keep it so the remote result is still ingested."""
    details = state.get("details")
    details = details if isinstance(details, dict) else {}
    return (
        str(details.get("ocr") or "") == "queued"
        or str(state.get("ocr") or "") in ("queued", "running")
    )


def _canonical_intent(action_id: str, state: dict[str, object], key: str):
    """Return the reconcile frontier intent for a per-paper action.

    Reconcile owns the first-frontier decision.  Preflight only projects that
    decision into the availability/applicability wire contract.
    """
    if action_id not in {"ocr.run", "ocr.rebuild_derived", "memory.build", "embed.resume"}:
        return None
    from paperforge.reconcile import PaperObservation, _per_paper_intents

    raw_details = state.get("details")
    details = raw_details if isinstance(raw_details, dict) else {}
    paper = PaperObservation(
        key=key,
        ocr=str(state.get("ocr") or ""),
        retrieval=str(state.get("retrieval") or ""),
        vector=str(state.get("vector") or ""),
        identities={},
        details={str(k): (str(v) if v is not None else None) for k, v in details.items()},
    )
    return next(
        (intent for intent in _per_paper_intents(paper) if intent.action_id == action_id),
        None,
    )


_SOURCE_REASON = {
    "no_pdf": ("ocr.no_pdf", "No PDF attachment — not an OCR target"),
    "pdf_missing": ("ocr.pdf_missing", "PDF attachment is recorded but the file is missing"),
    "source_conflict": ("ocr.source_conflict", "Source evidence conflicts — refusing to use this source"),
    "source_unknown": ("ocr.source_unknown", "Source cannot be verified — refusing to use this source"),
}


def _rule(
    action_id: str,
    state: dict[str, object],
    *,
    key: str = "<paper>",
    vault: Path | None = None,
    issue: str | None = None,
) -> tuple[Applicability, str, str, str | None]:
    """Map one paper's observed state to the action applicability contract.

    The first-frontier ``needed`` decision is delegated to reconcile; this
    function only classifies states where that action is not the frontier.
    """
    ocr = str(state.get("ocr") or "")
    retrieval = str(state.get("retrieval") or "")
    vector = str(state.get("vector") or "")
    details = state.get("details")
    details = details if isinstance(details, dict) else {}
    ocr_detail = str(details.get("ocr") or "") or None
    vector_detail = str(details.get("vector") or "") or None

    # Source guard (SourceIdentity): a conflicting/unverifiable source
    # must never be uploaded or rebuilt from — it overrides the
    # reconcile frontier (e.g. provenance_pdf_changed -> ocr.run).
    # Remote resume is the one exception for non-conflict issues: the
    # job already ran against the then-current source and polling it
    # uploads nothing.  source_conflict always wins, even over resume.
    if issue is None:
        issue = ""
        if vault is not None and action_id in ("ocr.run", "ocr.rebuild_derived"):
            issue = source_issue_for(vault, key)
    if issue == "source_conflict":
        rc, reason = _SOURCE_REASON[issue]
        return "blocked", rc, reason, None
    if action_id == "ocr.run" and issue and is_remote_resume(state):
        return "blocked", "ocr.execution_in_flight", "OCR execution is already in flight", None
    if issue:
        rc, reason = _SOURCE_REASON.get(issue, ("ocr.source_unknown", "Source cannot be verified"))
        return ("not_applicable" if issue == "no_pdf" else "blocked"), rc, reason, None

    # Yellow quality warnings are not must-fix defects for either action.
    if ocr_detail == "quality_warning" and action_id in ("ocr.run", "ocr.rebuild_derived"):
        return "noop", "ocr.quality_warning", "OCR quality warning only — no rerun required", None

    intent = _canonical_intent(action_id, state, key)
    if intent is not None:
        return "needed", intent.trigger_reason_code, intent.trigger_reason, None

    if action_id == "ocr.run":
        if ocr_detail in ("no_pdf", "nopdf"):
            return "not_applicable", "ocr.no_pdf", "No PDF attachment — not an OCR target", None
        if ocr_detail in ("blocked", "raw_not_file", "raw_permission"):
            return "blocked", "ocr.blocked", "OCR blocked by source or filesystem state", None
        if ocr == "current":
            return "noop", "ocr.current", "OCR already current", None
        if ocr_detail and str(ocr_detail).startswith("blocks_"):
            return (
                "not_applicable",
                "lineage.ocr_blocks_defect",
                f"OCR requires derived rebuild ({ocr_detail})",
                "ocr.rebuild_derived",
            )
        if ocr in ("incomplete", "stale"):
            return (
                "not_applicable",
                "lineage.ocr_derived_defect",
                f"OCR requires derived rebuild ({ocr_detail or ocr})",
                "ocr.rebuild_derived",
            )
        if ocr_detail == "queued":
            return "blocked", "ocr.execution_in_flight", "OCR execution is already in flight", None
        return "noop", "ocr.noop", f"OCR is {ocr}", None

    if action_id == "ocr.rebuild_derived":
        if ocr == "current":
            return "noop", "ocr.current", "OCR already current", None
        if ocr_detail in (
            "blocked",
            "raw_not_file",
            "raw_permission",
            "blocks_not_file",
            "blocks_permission",
            "tree_not_file",
            "tree_permission",
            "role_index_not_file",
            "role_index_permission",
        ):
            return "blocked", "ocr.blocked", "OCR rebuild blocked by filesystem state", None
        if ocr in ("missing", "failed") or ocr_detail in (
            "provenance_key_mismatch",
            "provenance_pdf_changed",
            "provenance_raw_mismatch",
        ):
            return (
                "not_applicable",
                "lineage.ocr_raw_defect",
                f"OCR requires remote rerun ({ocr_detail or ocr})",
                "ocr.run",
            )
        return "noop", "ocr.noop", f"OCR is {ocr}", None

    if action_id == "memory.build":
        if retrieval == "current":
            return "noop", "retrieval.current", "Retrieval already current", None
        if ocr != "current":
            return "blocked", "lineage.ocr_prereq", f"OCR is {ocr} — retrieval cannot build", None
        return "blocked", "lineage.retrieval_unobservable", f"Retrieval is {retrieval}", None

    if action_id == "embed.resume":
        if vector == "current":
            return "noop", "vector.current", "Vectors already current", None
        if vector_detail == "vector_no_content":
            return (
                "not_applicable",
                "vector.no_content",
                "No indexable content — legal terminal, never embed",
                None,
            )
        if retrieval != "current":
            return (
                "blocked",
                "lineage.retrieval_prereq",
                f"Retrieval is {retrieval} — vectors need retrieval first",
                None,
            )
        return "blocked", "lineage.vector_unobservable", f"Vectors are {vector}", None

    if action_id == "embed.build":
        if vector_detail == "vector_no_content":
            return "not_applicable", "vector.no_content", "No indexable content — legal terminal", None
        if vector in ("stale", "missing"):
            return "needed", "lineage.vector_defect", f"Vectors are {vector}", None
        if vector == "current":
            return "noop", "vector.current", "Vectors already current", None
        return "noop", "vector.noop", f"Vectors are {vector}", None

    return "noop", "action.noop", "No per-key projection defined for this action", None


def project_applicability(vault: Path, action_id: str, keys: list[str]) -> list[PaperPreflight]:
    """Per-paper applicability for one action over explicit keys, projected
    from the scoped lineage read model (read-only; never mutates meta or the
    provider)."""
    from paperforge.lineage import observe_lineage_papers

    envelope = observe_lineage_papers(vault, keys)
    papers = envelope.get("papers", {})
    # One batch load for the whole projection (never per-key).
    _issues = (
        source_issues_batch(vault, list(keys))
        if action_id in ("ocr.run", "ocr.rebuild_derived")
        else {}
    )
    out: list[PaperPreflight] = []
    for key in keys:
        state = papers.get(key)
        if not state:
            out.append(
                PaperPreflight(
                    key=key,
                    applicability="not_applicable",
                    reason_code="paper.not_found",
                    reason="Paper not in canonical index",
                )
            )
            continue
        app, rc, reason, rec = _rule(
            action_id, state, key=key, vault=vault,
            issue=_issues.get(key, "") if _issues else None,
        )
        out.append(
            PaperPreflight(
                key=key,
                applicability=app,
                reason_code=rc,
                reason=reason,
                recommended_action_id=rec,
            )
        )
    return out


def partition_ocr_run_keys(
    vault: Path, keys: list[str]
) -> tuple[list[str], dict[str, tuple[str, str]]]:
    """Execution-layer enforcement of the per-paper ocr.run projection
    (ordinary ocr.run only — confirmed redo uses its own path).

    Returns (eligible_keys, excluded) where excluded maps
    key -> (settlement_outcome, reason_code).  Remote-resume papers
    (queued detail, job already accepted) stay eligible even though
    preflight marks them blocked for *new* dispatch — dropping them
    would abandon a paid remote job.  source_conflict excludes even
    resume papers.

    Paid re-upload guard: needs_re_ocr papers (catalog
    salvage=re_ocr_needed AND a terminal prior ocr_status — PDF
    present, prior OCR evidence, no usable raw truth) are blocked
    with ocr.needs_redo_confirmation.  Never-OCR'd papers with an
    empty dir (first parse, ocr_status pending/'') and remote-resume
    papers are NOT needs_re_ocr and stay eligible.

    Lineage-unobservable keys (no DB/index in this vault) fall back to
    the source guard alone: the worker still owns settled-state and
    submitting/unconfirmed handling for papers it is handed.
    """
    from paperforge.lineage import observe_lineage_papers

    try:
        envelope = observe_lineage_papers(vault, keys)
        papers = envelope.get("papers", {}) if isinstance(envelope, dict) else {}
    except Exception:  # noqa: BLE001 — fall back to source-only partition
        papers = {}
    # One batch load + one catalog query for the whole partition.
    _issues = source_issues_batch(vault, list(keys))
    _needs_reocr: set[str] = set()
    try:
        from paperforge.worker.ocr_maintenance import catalog_facts

        _PRIOR = {"done", "done_degraded", "failed", "error", "fatal_error", "done_incomplete"}
        for _k, _fact in catalog_facts(vault, list(keys)).items():
            if (
                str(_fact.get("salvage_action", "") or "") == "re_ocr_needed"
                and str(_fact.get("ocr_status", "") or "").lower() in _PRIOR
            ):
                _needs_reocr.add(str(_k))
    except Exception:  # noqa: BLE001 — catalog absent: no re-ocr signal
        _needs_reocr = set()
    eligible: list[str] = []
    excluded: dict[str, tuple[str, str]] = {}
    for key in keys:
        state = papers.get(key)
        issue = _issues.get(key, "")
        if issue == "source_conflict":
            excluded[key] = ("blocked", "ocr.source_conflict")
            continue
        if state and is_remote_resume(state):
            eligible.append(key)
            continue
        if issue:
            excluded[key] = (
                "blocked",
                _SOURCE_REASON.get(issue, ("ocr.source_unknown", ""))[0],
            )
            continue
        if key in _needs_reocr:
            excluded[key] = ("blocked", "ocr.needs_redo_confirmation")
            continue
        if not state:
            eligible.append(key)
            continue
        app, rc, _reason, _rec = _rule(
            "ocr.run", state, key=key, vault=vault, issue=issue
        )
        if app == "needed":
            eligible.append(key)
        elif app == "noop":
            excluded[key] = ("noop", rc)
        else:
            excluded[key] = ("blocked", rc)
    return eligible, excluded
