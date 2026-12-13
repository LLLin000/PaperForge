"""OCR maintenance row model — single source of truth for the maintenance tab.

Every row is assembled here. The plugin/CLI only consume this model.
"""

from __future__ import annotations

import datetime
import hashlib
from dataclasses import dataclass, field
from pathlib import Path

from paperforge.core.io import read_json
from paperforge.worker.ocr_fulltext_state import get_fulltext_drift_state


@dataclass
class OCRMaintenanceRow:
    key: str
    title: str
    title_full: str
    status: str
    health: str
    version: str
    finished_at: str
    rebuild_finished_at: str
    pages: int
    blocks: int
    figures: int
    tables: int
    model: str
    degraded_reasons: list[str] = field(default_factory=list)
    error_summary: str = ""
    error_stage: str = ""
    can_redo: bool = False
    can_rebuild: bool = False
    recommended_action: str = ""
    display_action: str = "none"
    display_label: str = "已完成"
    display_label_key: str = ""
    display_reason: str = ""
    display_reason_key: str = ""
    visible_in_maintenance: bool = False
    structured_content_hash: str = ""
    display_severity: str = "normal"
    fulltext_drift_state: str = "UNKNOWN"
    fulltext_drift_reason: str = ""
    # Vault-relative POSIX path of the paper's canonical fulltext.md, or ""
    # when it does not exist. The OCR workspace Preview opens exactly this.
    fulltext_path: str = ""
    show_in_base: bool = True
    pipeline_version: str = ""
    has_meta: bool = False
    meta_unreadable: bool = False
    derived_stale: bool = False
    in_library: bool = True
    # SourceIdentity verdict: "" | no_pdf | pdf_missing | source_conflict
    # | source_unknown.  Stamped by collect_maintenance_rows; stub rows
    # without the attribute are treated as "" (source-ok) via getattr.
    source_issue: str = ""
    # Rust ocr_catalog facts (SQLite, read-only): salvage action
    # (current|rebuild_derived_local|backfill_from_result_json|
    # re_ocr_needed), quality_checked (red already rebuilt+rechecked
    # this version -> quality_warning, not another rebuild), and the
    # upgrade-failure isolation quarantine.
    salvage_action: str = ""
    quality_checked: bool = False
    upgrade_isolated: bool = False
    has_raw: bool = False
    has_result_json: bool = False

    def __post_init__(self) -> None:
        df = self.compute_display_fields(
            status=self.status, health_overall=self.health,
            version=self.version, can_redo=self.can_redo,
            can_rebuild=self.can_rebuild, error_stage=self.error_stage,
            error_summary=self.error_summary,
            degraded_reasons=self.degraded_reasons,
        )
        for k, v in df.items():
            setattr(self, k, v)

    @staticmethod
    def compute_display_fields(
        status: str,
        health_overall: str,
        version: str,
        can_redo: bool,
        can_rebuild: bool,
        error_stage: str = "",
        error_summary: str = "",
        degraded_reasons: list[str] | None = None,
        submission_state: str = "",
        has_job_id: bool = False,
        source_issue: str = "",
        upgrade_isolated: bool = False,
    ) -> dict:
        """Map raw OCR state to display fields for the maintenance tab."""
        # Hard degradation (must-fix candidate) vs yellow quality warning:
        # a yellow overall with no hard reasons and a done status is a
        # usable result carrying a warning — never a rebuild mandate.
        is_hard_degraded = (
            status == "done_degraded"
            or health_overall == "red"
            or bool(degraded_reasons)
        )
        is_degraded = is_hard_degraded
        is_quality_warning = (
            not is_hard_degraded and health_overall == "yellow" and status == "done"
        )

        if submission_state == "submitting" and not has_job_id and status not in ("done", "done_degraded"):
            return dict(
                display_action="retry_ocr",
                display_label="重新提交",
                display_label_key="ocr_action_resubmit",
                display_reason="上次上传中断，远端任务未确认",
                display_reason_key="submitting_unconfirmed",
                display_group="action_needed",
                display_severity="warning",
                visible_in_maintenance=True,
                show_in_base=True,
            )

        # Source defects outrank every repair action: no rebuild/retry
        # may consume a conflicting or unverifiable source.
        if source_issue in ("source_conflict", "source_unknown"):
            return dict(display_action="review_source", display_label="来源需核查",
                        display_label_key="",
                        display_reason="源文件证据冲突或无法验证，请核查 Zotero 附件后重新同步",
                        display_reason_key="source_issue",
                        display_group="action_needed", display_severity="actionable",
                        visible_in_maintenance=True, show_in_base=True)
        if source_issue == "pdf_missing":
            return dict(display_action="add_pdf", display_label="补充 PDF",
                        display_label_key="",
                        display_reason="Zotero 已记录 PDF 附件，但文件缺失，请重新下载或同步",
                        display_reason_key="pdf_missing",
                        display_group="external_action", display_severity="external",
                        visible_in_maintenance=True, show_in_base=True)
        if source_issue == "no_pdf":
            return dict(display_action="add_pdf", display_label="补充 PDF",
                        display_label_key="",
                        display_reason="请去 Zotero 添加 PDF 文件",
                        display_reason_key="",
                        display_group="external_action", display_severity="external",
                        visible_in_maintenance=False, show_in_base=True)
        if upgrade_isolated:
            return dict(display_action="review_source", display_label="隔离待查",
                        display_label_key="",
                        display_reason="升级多次失败已隔离，自动处理停止；请检查原因后恢复",
                        display_reason_key="upgrade_isolated",
                        display_group="action_needed", display_severity="actionable",
                        visible_in_maintenance=True, show_in_base=True)

        if status in ("pending",):
            return dict(display_action="none", display_label="等待处理", display_label_key="",
                        display_reason="", display_reason_key="",
                        display_group="hidden", display_severity="normal",
                        visible_in_maintenance=False, show_in_base=True)
        if status in ("running", "queued", "processing"):
            return dict(display_action="none", display_label="处理中", display_label_key="",
                        display_reason="", display_reason_key="",
                        display_group="hidden", display_severity="normal",
                        visible_in_maintenance=False, show_in_base=True)
        if status in ("failed", "error", "fatal_error", "done_incomplete", "retryable_error") and can_redo:
            return dict(display_action="retry_ocr", display_label="重试 OCR",
                        display_label_key="maintenance_action_retry_ocr",
                        display_reason="上次处理未完成，可以重新尝试",
                        display_reason_key="maintenance_reason_retry",
                        display_group="retry", display_severity="actionable",
                        visible_in_maintenance=True, show_in_base=True)
        if version == "v1" and can_redo:
            return dict(display_action="upgrade_legacy", display_label="升级旧结果",
                        display_label_key="maintenance_action_upgrade_legacy",
                        display_reason="旧版本结果仍然可用，升级后可获得更好的章节、图表和问答效果",
                        display_reason_key="maintenance_reason_legacy",
                        display_group="legacy_optional", display_severity="optional",
                        visible_in_maintenance=True, show_in_base=True)
        if is_quality_warning:
            return dict(display_action="none", display_label="已完成",
                        display_label_key="",
                        display_reason="质量告警（黄色），结果可用，无需重建",
                        display_reason_key="quality_warning",
                        display_group="hidden", display_severity="normal",
                        visible_in_maintenance=False, show_in_base=True)
        if is_degraded and can_rebuild:
            return dict(display_action="rebuild_result", display_label="重建结果",
                        display_label_key="",
                        display_reason="已有OCR数据，可重建获得更稳定的结果",
                        display_reason_key="",
                        display_group="rebuild", display_severity="actionable",
                        visible_in_maintenance=True, show_in_base=True)
        if is_degraded and not can_rebuild and can_redo:
            return dict(display_action="retry_ocr", display_label="重试 OCR",
                        display_label_key="",
                        display_reason="降级结果无法重建，可重新OCR",
                        display_reason_key="",
                        display_group="retry", display_severity="actionable",
                        visible_in_maintenance=True, show_in_base=True)
        if status == "nopdf":
            return dict(display_action="add_pdf", display_label="补充 PDF",
                        display_label_key="",
                        display_reason="请去 Zotero 添加 PDF 文件",
                        display_reason_key="",
                        display_group="external_action", display_severity="external",
                        visible_in_maintenance=False, show_in_base=True)
        if status == "blocked":
            if error_stage == "source":
                return dict(display_action="add_pdf", display_label="补充 PDF",
                            display_label_key="",
                            display_reason="未找到可用的源 PDF 文件，请检查 Zotero 附件或重新同步",
                            display_reason_key="",
                            display_group="external_action", display_severity="external",
                            visible_in_maintenance=True, show_in_base=True)
            return dict(display_action="configure_ocr", display_label="配置 OCR",
                        display_label_key="",
                        display_reason="请配置 PaddleOCR API Token",
                        display_reason_key="",
                        display_group="external_action", display_severity="external",
                        visible_in_maintenance=False, show_in_base=True)
        if status == "done" and not is_degraded:
            return dict(display_action="none", display_label="已完成", display_label_key="",
                        display_reason="", display_reason_key="",
                        display_group="hidden", display_severity="normal",
                        visible_in_maintenance=False, show_in_base=True)
        if not can_redo and not can_rebuild:
            return dict(display_action="none", display_label="已完成", display_label_key="",
                        display_reason="", display_reason_key="",
                        display_group="hidden", display_severity="normal",
                        visible_in_maintenance=False, show_in_base=False)
        return dict(display_action="none", display_label="已完成", display_label_key="",
                    display_reason="", display_reason_key="",
                    display_group="hidden", display_severity="normal",
                    visible_in_maintenance=False, show_in_base=True)

    def to_dict(self) -> dict:
        return {
            "key": _safe_str(self.key),
            "title": _safe_str(self.title),
            "title_full": _safe_str(self.title_full),
            "status": _safe_str(self.status),
            "health": _safe_str(self.health),
            "version": _safe_str(self.version),
            "finished_at": _safe_str(self.finished_at),
            "rebuild_finished_at": _safe_str(self.rebuild_finished_at),
            "pages": int(self.pages),
            "blocks": int(self.blocks),
            "figures": int(self.figures),
            "tables": int(self.tables),
            "model": _safe_str(self.model),
            "degraded_reasons": [_safe_str(r) for r in self.degraded_reasons],
            "error_summary": _safe_str(self.error_summary),
            "error_stage": _safe_str(self.error_stage),
            "can_redo": bool(self.can_redo),
            "can_rebuild": bool(self.can_rebuild),
            "recommended_action": _safe_str(self.recommended_action),
            "display_action": self.display_action,
            "display_label": self.display_label,
            "display_label_key": self.display_label_key,
            "display_reason": self.display_reason,
            "display_reason_key": self.display_reason_key,
            "display_group": self.display_group,
            "display_severity": self.display_severity,
            "visible_in_maintenance": self.visible_in_maintenance,
            "show_in_base": self.show_in_base,
            "fulltext_drift_state": self.fulltext_drift_state,
            "fulltext_drift_reason": self.fulltext_drift_reason,
            "fulltext_path": _safe_str(self.fulltext_path),
            "structured_content_hash": _safe_str(self.structured_content_hash),
            "derived_stale": bool(self.derived_stale),
            "source_issue": _safe_str(getattr(self, "source_issue", "")),
            "salvage_action": _safe_str(getattr(self, "salvage_action", "")),
            "quality_checked": bool(getattr(self, "quality_checked", False)),
            "upgrade_isolated": bool(getattr(self, "upgrade_isolated", False)),
            "has_raw": bool(getattr(self, "has_raw", False)),
            "has_result_json": bool(getattr(self, "has_result_json", False)),
        }


def _fmt_iso(iso_str: str | None) -> str:
    if not iso_str:
        return "-"
    try:
        dt = datetime.datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        if dt.tzinfo is not None:
            dt = dt.astimezone()
        return dt.strftime("%m-%d %H:%M")
    except (ValueError, TypeError):
        return "-"


def _safe_str(val) -> str:
    if val is None:
        return ""
    try:
        s = str(val)
        s.encode("utf-8", errors="replace")
        return s
    except Exception:
        return repr(val)


def _short_title(title, max_len: int = 40) -> str:
    t = _safe_str(title).strip()
    if not t:
        return "-"
    t = t.encode("utf-8", errors="replace").decode("utf-8", errors="replace")
    return t[:max_len] + ("..." if len(t) > max_len else "")


def _detect_version(meta: dict, has_structured: bool, has_raw: bool) -> str:
    if meta.get("raw_version") or meta.get("derived_version"):
        return "v2"
    if meta.get("is_backfilled"):
        return "backfill"
    if has_raw and has_structured:
        return "v2"
    if meta.get("ocr_status") == "done":
        return "v1"
    return "-"


def _error_summary(meta: dict) -> str:
    error_type = str(meta.get("error_type", "") or "")
    error_msg = str(meta.get("error", "") or "")
    last_error = str(meta.get("last_error", "") or "")
    msg = last_error or error_msg
    if error_type and msg:
        return f"{error_type}: {msg[:80]}"
    if msg:
        return msg[:80]
    return ""


def _error_stage(meta: dict) -> str:
    return str(meta.get("error_stage", "") or "")


def _can_rebuild(
    meta: dict, has_raw: bool, has_source_meta: bool, has_structured: bool = False,
    source_issue: str = "", has_result_json: bool = False,
) -> bool:
    if source_issue:
        return False
    status = str(meta.get("ocr_status", "") or "").lower()
    if status in ("running", "pending", "nopdf", "blocked"):
        return False
    if status == "failed":
        stage = _error_stage(meta)
        if stage in ("submit", "poll", "upload", "ocr_parse"):
            return False
    # Result-only papers (no raw/structured yet) rebuild via the
    # worker's backfill_from_result path — structured blocks are an
    # OUTPUT of that rebuild, not a precondition.
    if has_result_json:
        return True
    # Legacy OCR (no structured blocks, no derived_version) cannot be rebuilt
    if not has_structured and not meta.get("derived_version"):
        return False
    return has_raw and has_source_meta


def _can_redo(meta: dict) -> bool:
    status = str(meta.get("ocr_status", "") or "").lower()
    if status in ("running", "blocked", "nopdf"):
        return False
    return True


def is_hard_degraded_row(row) -> bool:
    """Hard (must-fix) degradation vs yellow quality warning.

    Yellow-only health with a done status and no hard reasons is a
    usable result — a warning, not a rebuild mandate."""
    if str(getattr(row, "status", "") or "").lower() == "done_degraded":
        return True
    if str(getattr(row, "health", "") or "").lower() == "red":
        return True
    return bool(getattr(row, "degraded_reasons", None))


def is_quality_warning_row(row) -> bool:
    return (
        str(getattr(row, "status", "") or "").lower() == "done"
        and str(getattr(row, "health", "") or "").lower() == "yellow"
        and not is_hard_degraded_row(row)
    )


def rebuild_required(row, *, lineage_incomplete: bool = False, explicit: bool = False) -> bool:
    """THE unified derived-rebuild candidate predicate (registry +
    probe share it).

    Auto (``explicit=False``, scope=all / probe counts): in-library,
    source-verified (any source_issue blocks), rebuildable, not
    upgrade-isolated, salvage != re_ocr_needed, and a real defect
    (derived stale / unreadable meta / done_incomplete / hard
    degradation / lineage incomplete).  Yellow quality warnings,
    quality_checked reds, and historical (non-library) directories
    are never candidates.

    Explicit (``explicit=True``, Rust-dispatched derived_only /
    backfill key lists): the Rust rule hit is trusted even when
    derived_stale is False or only result.json exists — but source
    conflict, upgrade isolation, terminal statuses, and
    already-current salvage still re-verify here; the worker
    re-checks the source again at execution."""
    if not getattr(row, "in_library", True):
        return False
    if getattr(row, "upgrade_isolated", False):
        return False
    salvage = str(getattr(row, "salvage_action", "") or "")
    if salvage == "re_ocr_needed":
        return False
    issue = str(getattr(row, "source_issue", "") or "")
    status = str(getattr(row, "status", "") or "").lower()
    hard = is_hard_degraded_row(row)
    # Red already rebuilt + rechecked this version: quality warning.
    already_checked = bool(getattr(row, "quality_checked", False)) and hard
    if already_checked and not getattr(row, "derived_stale", False) and not lineage_incomplete:
        return False

    if explicit:
        if issue == "source_conflict":
            return False
        if status in ("running", "queued", "processing", "blocked", "nopdf"):
            return False
        if status == "pending" and not getattr(row, "has_result_json", False):
            return False
        material = bool(
            getattr(row, "has_raw", False)
            or getattr(row, "has_result_json", False)
            or getattr(row, "can_rebuild", False)
        )
        if not material:
            return False
        # NOTE: salvage=="current" only proves files exist, not that
        # rules/versions/quality are current — a Rust rule hit
        # (incl. yellow health) is trusted here.  quality_checked
        # reds were excluded above; the worker re-verifies source.
        return True

    if not getattr(row, "can_rebuild", False):
        return False
    if issue:
        return False
    if getattr(row, "derived_stale", False) or getattr(row, "meta_unreadable", False):
        return True
    if status == "done_incomplete":
        return True
    if lineage_incomplete:
        return True
    return hard


def _recommended_action(meta: dict, has_raw: bool, has_source_meta: bool, source_issue: str = "") -> str:
    """T9 (#170): UI PROJECTION — per-paper maintenance label for the OCR
    Workspace.  The SINGLE producer of materialization-repair INTENTS is
    reconcile (#159); ``"rebuild"`` here projects the derived-stale facet
    (ocr.rebuild_derived), ``"redo"`` the raw/OCR defect (ocr.run).  Never
    emits an action wire."""
    if source_issue:
        return ""
    version = _detect_version(meta, has_raw, has_source_meta)
    status = str(meta.get("ocr_status", "") or "").lower()
    sub_state = str(meta.get("submission_state", "") or "").lower()
    has_job_id = bool(str(meta.get("ocr_job_id", "") or "").strip())

    if sub_state == "submitting" and not has_job_id and status not in ("done", "done_degraded"):
        return "redo"

    if status == "failed":
        stage = _error_stage(meta)
        if stage in ("submit", "poll", "upload", "ocr_parse"):
            return "redo"
        elif _can_rebuild(meta, has_raw, has_source_meta):
            return "rebuild"
        return "redo"

    if version == "v1":
        return "redo"

    if meta.get("derived_stale") and _can_rebuild(meta, has_raw, has_source_meta):
        return "rebuild"

    if status == "done_degraded" and _can_rebuild(meta, has_raw, has_source_meta):
        return "rebuild"

    return ""


def _source_issue_for(vault: Path, key: str, _fn=None) -> str:
    """Single-key verdict (compat seam); batch callers must use
    _source_issues_batch so the library loads once, not per key."""
    fn = _fn
    if fn is None:
        try:
            from paperforge.worker.ocr_source import source_issue as fn  # type: ignore
        except ImportError:
            return ""
    try:
        return str(fn(vault, key) or "")
    except Exception:  # noqa: BLE001
        return "source_unknown"


def _source_issues_batch(vault: Path, keys) -> dict[str, str] | None:
    """Batch verdicts via SourceIdentity (index/locks loaded ONCE).

    None = module absent (legacy vaults keep prior behaviour); other
    failures fail closed per key as source_unknown."""
    key_list = [str(k) for k in keys]
    if not key_list:
        return {}
    try:
        from paperforge.worker.ocr_source import source_issues
    except ImportError:
        return None
    try:
        result = source_issues(vault, key_list)
        return {
            k: (str(result.get(k) or "") if k in result else "source_unknown")
            for k in key_list
        }
    except Exception:  # noqa: BLE001
        return {k: "source_unknown" for k in key_list}


def catalog_facts(vault: Path, keys) -> dict[str, dict]:
    """Read-only ocr_catalog facts for *keys* (one query, chunked):
    salvage_action + plan_facts_json{source_issue,quality_checked,...}
    + upgrade-isolation columns.  Missing DB/table/rows -> {}."""
    import json as _json
    import sqlite3

    key_list = sorted({str(k) for k in keys})
    if not key_list:
        return {}
    try:
        from paperforge.config import paperforge_paths

        db_path = paperforge_paths(vault)["paperforge"] / "indexes" / "paperforge.db"
    except Exception:  # noqa: BLE001
        return {}
    if not db_path.exists():
        return {}
    try:
        sig = ""
        try:
            from paperforge.integrations.pfocr.engine import compute_target_upgrade_sig

            sig = compute_target_upgrade_sig()
        except Exception:  # noqa: BLE001
            sig = ""
        conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
        try:
            has_table = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ocr_catalog'"
            ).fetchone()
            if not has_table:
                return {}
            out: dict[str, dict] = {}
            for i in range(0, len(key_list), 500):
                chunk = key_list[i : i + 500]
                marks = ",".join("?" * len(chunk))
                rows = conn.execute(
                    f"SELECT zotero_key, salvage_action, plan_facts_json,"
                    f" upgrade_failed_sig, upgrade_error_class, upgrade_retry_count, ocr_status"
                    f" FROM ocr_catalog WHERE zotero_key IN ({marks})",
                    chunk,
                ).fetchall()
                for key, salvage, plan_raw, failed_sig, err_class, retries, ocr_status in rows:
                    plan: dict = {}
                    try:
                        parsed = _json.loads(plan_raw or "{}")
                        if isinstance(parsed, dict):
                            plan = parsed
                    except Exception:  # noqa: BLE001
                        plan = {}
                    isolated = bool(
                        sig
                        and failed_sig == sig
                        and (
                            int(retries or 0) >= 3
                            or str(err_class or "") in ("permanent", "user_drift", "cache_corrupt")
                        )
                    )
                    out[str(key)] = {
                        "salvage_action": str(salvage or ""),
                        "plan": plan,
                        "upgrade_isolated": isolated,
                        "ocr_status": str(ocr_status or ""),
                    }
            return out
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 — catalog is an accelerator, never a gate on reads
        return {}

# Internal alias (same-file callers/tests).
_catalog_facts = catalog_facts

_compute_display_fields = OCRMaintenanceRow.compute_display_fields


def compute_maintenance_manifest(vault: Path) -> dict[str, str]:
    """Return {key: sha256} for all OCR papers.
    Only reads meta.json + health/ocr_health.json.
    Does NOT read source_metadata, raw blocks, or formal-library index.
    """
    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.ocr_artifacts import artifact_paths_for_root
    import hashlib

    paths = pipeline_paths(vault)
    ocr_root = paths.get("ocr")
    if not ocr_root or not ocr_root.exists():
        return {}

    _paper_dirs = [p for p in sorted(ocr_root.iterdir()) if p.is_dir()]
    _all_keys = [p.name for p in _paper_dirs]
    # One batch + one catalog query for the whole manifest — never a
    # per-key library load.  Catalog plan_facts wins when present
    # (interactive read-only accelerator); batch fills the rest.
    _catalog = _catalog_facts(vault, _all_keys)
    _missing = [
        k for k in _all_keys
        if "source_issue" not in _catalog.get(k, {}).get("plan", {})
    ]
    _batch = _source_issues_batch(vault, _missing) or {}

    def _issue_for(key: str) -> str:
        plan = _catalog.get(key, {}).get("plan", {})
        if "source_issue" in plan:
            return str(plan.get("source_issue") or "")
        return str(_batch.get(key, "source_unknown" if _batch else ""))

    manifest = {}
    for paper_dir in _paper_dirs:
        key = paper_dir.name
        artifacts = artifact_paths_for_root(ocr_root, key)
        meta = read_json(artifacts.meta_json) if artifacts.meta_json.exists() else {}
        health = read_json(artifacts.paper_root / "health" / "ocr_health.json") if (artifacts.paper_root / "health" / "ocr_health.json").exists() else {}
        status = str(meta.get("ocr_status", "") or "").lower()
        health_overall = str(health.get("overall", "") or "")

        # Also compute can_redo, can_rebuild, version to include in hash
        has_raw = artifacts.blocks_raw.exists()
        has_source_meta = artifacts.source_metadata.exists()
        has_structured = artifacts.blocks_structured.exists()
        version = _detect_version(meta, has_structured, has_raw)
        can_redo = _can_redo(meta)
        _issue = _issue_for(key)
        _fact = _catalog.get(key, {})
        _isolated = bool(_fact.get("upgrade_isolated"))
        can_rebuild = _can_rebuild(
            meta, has_raw, has_source_meta, has_structured,
            source_issue=_issue,
            has_result_json=artifacts.result_json.exists(),
        )
        rec_action = _recommended_action(meta, has_raw, has_source_meta, source_issue=_issue)

        submission_state = str(meta.get("submission_state", "") or "").lower()
        has_job_id = bool(str(meta.get("ocr_job_id", "") or "").strip())

        # Compute display fields for hash
        df = OCRMaintenanceRow.compute_display_fields(
            status=status, health_overall=health_overall,
            version=version, can_redo=can_redo, can_rebuild=can_rebuild,
            error_stage=_error_stage(meta),
            error_summary=_error_summary(meta),
            degraded_reasons=health.get("degraded_reasons", []) or [],
            submission_state=submission_state,
            has_job_id=has_job_id,
            source_issue=_issue,
            upgrade_isolated=_isolated,
        )

        err_summary = _error_summary(meta)
        drift_state = get_fulltext_drift_state(artifacts.compat_fulltext, meta.get("machine_fulltext_hash"))
        if drift_state != "DRIFTED" and _restore_drift_override(meta):
            drift_state = "DRIFTED"
        err_summary_hash = hashlib.sha256(err_summary.encode("utf-8")).hexdigest() if err_summary else ""
        raw = "|".join([
            key, status, health_overall, version, rec_action,
            df["display_action"], df["display_group"], df["display_severity"],
            drift_state, meta.get("machine_fulltext_hash", ""),
            err_summary, err_summary_hash,
            str(can_redo), str(can_rebuild),
            _error_stage(meta),
            str(health.get("degraded_reasons", [])),
            submission_state,
            str(has_job_id),
            _issue,
            str(_fact.get("salvage_action", "")),
            str(_isolated),
            str(bool(_fact.get("plan", {}).get("quality_checked"))),
        ])
        manifest[key] = hashlib.sha256(raw.encode("utf-8")).hexdigest()

    return manifest


def collect_maintenance_rows(
    vault: Path,
    *,
    include_drift: bool = True,
    keys: set[str] | list[str] | tuple[str, ...] | None = None,
) -> list[OCRMaintenanceRow]:
    """Read canonical papers plus existing OCR evidence without creating artifacts."""
    from paperforge.pdf_resolver import resolve_pdf_path
    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.asset_index import read_index
    from paperforge.worker.ocr_artifacts import artifact_paths_for_root
    from paperforge.worker.ocr_versions import expected_derived_payload, is_derived_asset_stale

    expected_derived = expected_derived_payload()

    paths = pipeline_paths(vault)
    ocr_root = paths["ocr"]
    index = read_index(vault, readonly=True)
    items = index.get("items", []) if isinstance(index, dict) else (index or [])
    canonical = {item["zotero_key"]: item for item in items if item.get("zotero_key")}
    existing = {p.name for p in ocr_root.iterdir() if p.is_dir()} if ocr_root.is_dir() else set()
    vault_resolved = Path(vault).resolve()
    rows: list[OCRMaintenanceRow] = []

    target_keys = existing | canonical.keys()
    if keys is not None:
        target_keys = target_keys & set(keys)
    # One catalog query + one batch source load for ALL canonical
    # target keys (never per-key): catalog plan_facts source_issue
    # wins when present; the batch fills gaps.  Historical keys get
    # no verdict (excluded downstream by in_library).
    _catalog = _catalog_facts(vault, sorted(target_keys & canonical.keys()))
    _missing = [
        k for k in sorted(target_keys & canonical.keys())
        if "source_issue" not in _catalog.get(k, {}).get("plan", {})
    ]
    _batch = _source_issues_batch(vault, _missing) or {}

    def _issue_for(key: str) -> str:
        if key not in canonical:
            return ""
        plan = _catalog.get(key, {}).get("plan", {})
        if "source_issue" in plan:
            return str(plan.get("source_issue") or "")
        return str(_batch.get(key, "source_unknown" if _batch else ""))

    for key in sorted(target_keys):
        entry = canonical.get(key, {})
        artifacts = artifact_paths_for_root(ocr_root, key)
        meta_path = artifacts.meta_json
        health_path = artifacts.paper_root / "health" / "ocr_health.json"

        meta: dict = {}
        meta_exists = meta_path.exists()
        meta_unreadable = False
        if meta_exists:
            try:
                meta = read_json(meta_path)
            except Exception:  # noqa: BLE001 — restore-damaged meta is unreadable, not a crash
                meta = {}  # row renders with empty state; OCR recovery re-creates it
                meta_unreadable = True

        health: dict = {}
        if health_path.exists():
            try:
                health = read_json(health_path)
            except Exception:  # noqa: BLE001
                health = {}

        has_raw = artifacts.blocks_raw.exists()
        has_source_meta = artifacts.source_metadata.exists()
        has_structured = artifacts.blocks_structured.exists()

        status = str(meta.get("ocr_status", "") or "").lower()
        if not status:
            if entry:
                ready = resolve_pdf_path(
                    str(entry.get("pdf_path", "") or ""), bool(entry.get("has_pdf")), vault,
                    paths.get("zotero_dir"),
                )
                status = "pending" if ready else "nopdf"
            else:
                status = "pending"
        health_overall = str(health.get("overall", "") or "")
        version = _detect_version(meta, has_structured, has_raw)
        model = str(
            meta.get("raw_version", {}).get("ocr_model", "")
            or meta.get("ocr_provider", "")
            or ""
        )
        degraded_reasons = (
            health.get("degraded_reasons", [])
            or [meta.get("degraded_reason", "")]
            if meta.get("degraded_reason")
            else []
        )
        degraded_reasons = [r for r in degraded_reasons if r]

        rebuild_ts = meta.get("rebuild_finished_at") or meta.get("ocr_health_rebuild_time") or ""

        # Resolve title: meta.json -> source_metadata -> canonical index -> key
        title = meta.get("title")
        if not title and has_source_meta:
            try:
                sm = read_json(artifacts.source_metadata) if artifacts.source_metadata.exists() else {}
                title = sm.get("title", "")
            except Exception:  # noqa: BLE001 — restore-damaged source metadata
                title = ""
        if not title:
            title = entry.get("title") or key
        _issue = _issue_for(key)
        _fact = _catalog.get(key, {})
        _plan = _fact.get("plan", {}) if isinstance(_fact, dict) else {}
        _has_result = artifacts.result_json.exists()
        row = OCRMaintenanceRow(
            key=key,
            in_library=key in canonical,
            title=_short_title(title),
            title_full=_safe_str(title),
            status=status,
            health=health_overall or "-",
            version=version,
            finished_at=_fmt_iso(meta.get("ocr_finished_at")),
            rebuild_finished_at=_fmt_iso(rebuild_ts),
            pages=int(meta.get("page_count") or health.get("page_count") or 0),
            blocks=int(health.get("blocks_count") or 0),
            figures=int(health.get("figure_caption_count") or 0),
            tables=int(health.get("table_caption_count") or 0),
            model=model or "-",
            degraded_reasons=degraded_reasons,
            error_summary=_error_summary(meta),
            error_stage=_error_stage(meta),
            can_redo=_can_redo({**meta, "ocr_status": status}),
            can_rebuild=_can_rebuild(
                meta, has_raw, has_source_meta, has_structured,
                source_issue=_issue, has_result_json=_has_result,
            ),
            recommended_action=_recommended_action(meta, has_raw, has_source_meta, source_issue=_issue),
            structured_content_hash=meta.get("structured_content_hash", ""),
        )
        row_status = status
        df = _compute_display_fields(
            status=row_status, health_overall=health_overall,
            version=version, can_redo=row.can_redo, can_rebuild=row.can_rebuild,
            error_stage=meta.get("error_stage", ""),
            error_summary=_error_summary(meta),
            degraded_reasons=degraded_reasons,
            submission_state=str(meta.get("submission_state", "") or "").lower(),
            has_job_id=bool(str(meta.get("ocr_job_id", "") or "").strip()),
            source_issue=_issue,
            upgrade_isolated=bool(_fact.get("upgrade_isolated")),
        )
        row.source_issue = _issue
        row.salvage_action = str(_fact.get("salvage_action", "") or "")
        row.quality_checked = bool(_plan.get("quality_checked"))
        row.upgrade_isolated = bool(_fact.get("upgrade_isolated"))
        row.has_raw = has_raw
        row.has_result_json = _has_result
        row.display_action = df["display_action"]
        row.display_label = df["display_label"]
        row.display_label_key = df.get("display_label_key", "")
        row.display_reason = df["display_reason"]
        row.display_reason_key = df.get("display_reason_key", "")
        row.display_group = df["display_group"]
        row.display_severity = df["display_severity"]
        row.visible_in_maintenance = df["visible_in_maintenance"]
        row.pipeline_version = str(meta.get("ocr_pipeline_version") or "")
        row.has_meta = meta_exists
        row.meta_unreadable = meta_unreadable
        row.derived_stale = (
            is_derived_asset_stale(meta, expected_derived=expected_derived)
            if (meta_exists and not meta_unreadable)
            else meta_unreadable
        )
        if include_drift:
            drift_state = get_fulltext_drift_state(
                artifacts.compat_fulltext, meta.get("machine_fulltext_hash")
            )
            if drift_state != "DRIFTED" and _restore_drift_override(meta):
                drift_state = "DRIFTED"
            row.fulltext_drift_state = drift_state
            row.fulltext_drift_reason = {
                "MATCHED": "fulltext.md matches the latest machine write.",
                "DRIFTED": "fulltext.md has changed since the last machine write.",
                "UNKNOWN": "No machine baseline is available.",
            }[drift_state]
            if artifacts.compat_fulltext.is_file():
                try:
                    row.fulltext_path = artifacts.compat_fulltext.resolve().relative_to(
                        vault_resolved
                    ).as_posix()
                except ValueError:  # OCR root outside the vault: nothing to open
                    row.fulltext_path = ""
        rows.append(row)

    return rows


def _restore_drift_override(meta: dict) -> bool:
    """#129: a persisted display-restore of an older version overrides the
    hash comparison (which watches the root compat fulltext, not the
    restored render/fulltext.md). Returns True when the restored version
    predates the current structured state."""
    provenance = meta.get("restore_provenance") or {}
    version_created = provenance.get("version_created_at", "")
    finished = meta.get("ocr_finished_at", "")
    if not provenance.get("label") or not provenance.get("restored_at"):
        return False
    if not version_created or not finished:
        return False
    return version_created < finished
