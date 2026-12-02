from __future__ import annotations

import json
from pathlib import Path

from paperforge.actions.chain import _auto_inline
from paperforge.actions.registry import ACTION_REGISTRY, _ocr_rebuild_derived_handler
from paperforge.actions.types import ActionContext, ActionRequest, AllScope
from paperforge.worker.ocr_versions import (
    OCR_PIPELINE_VERSION,
    expected_derived_payload,
    is_derived_asset_stale,
)


def test_is_derived_asset_stale_matrix() -> None:
    current = expected_derived_payload()
    assert is_derived_asset_stale(None) is True
    assert is_derived_asset_stale({}) is True
    assert (
        is_derived_asset_stale(
            {"ocr_pipeline_version": OCR_PIPELINE_VERSION, "derived_version": current}
        )
        is False
    )
    # Minimal synthetic test fixture without derived_version stays valid
    assert is_derived_asset_stale({"ocr_pipeline_version": OCR_PIPELINE_VERSION}) is False
    # Old pipeline version
    assert is_derived_asset_stale({"ocr_pipeline_version": "2.0.0"}) is True
    # Old structure_version inside derived_version (e.g. pre-reference-fix 2.0.0 / 2.1.0)
    old_struct = dict(current)
    old_struct["structure_version"] = "2.0.0"
    assert (
        is_derived_asset_stale(
            {"ocr_pipeline_version": OCR_PIPELINE_VERSION, "derived_version": old_struct}
        )
        is True
    )
    # Explicit derived_stale flag
    assert (
        is_derived_asset_stale(
            {
                "ocr_pipeline_version": OCR_PIPELINE_VERSION,
                "derived_version": current,
                "derived_stale": True,
            }
        )
        is True
    )


def test_probe_ocr_reports_asset_refresh_and_preserves_summary_shape(
    tmp_path: Path, monkeypatch
) -> None:
    vault = tmp_path / "vault"
    pf = vault / ".paperforge"
    (pf / "ocr" / "K_CUR").mkdir(parents=True)
    (pf / "ocr" / "K_OLD").mkdir(parents=True)
    (vault / "paperforge.json").write_text(
        json.dumps({"schema_version": 2, "system_dir": ".paperforge"}),
        encoding="utf-8",
    )

    class _Row:
        def __init__(self, key: str, *, stale: bool, can_rebuild: bool) -> None:
            self.key = key
            self.title = key
            self.status = "done"
            self.health = "green"
            self.display_action = "none"
            self.has_meta = True
            self.meta_unreadable = False
            self.pipeline_version = OCR_PIPELINE_VERSION
            self.derived_stale = stale
            self.can_rebuild = can_rebuild

    rows = [
        _Row("K_CUR", stale=False, can_rebuild=True),
        _Row("K_OLD", stale=True, can_rebuild=True),
    ]
    monkeypatch.setattr(
        "paperforge.probes.ocr._load_pf_config",
        lambda v: ({"schema_version": 2, "system_dir": ".paperforge"}, None),
    )
    monkeypatch.setattr(
        "paperforge.config.paperforge_paths",
        lambda v: {"paperforge": pf, "ocr": pf / "ocr"},
    )
    monkeypatch.setattr(
        "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
        lambda v, include_drift=False: rows,
    )
    monkeypatch.setattr(
        "paperforge.ocr_diagnostics.ocr_doctor",
        lambda config=None, live=False, cache_path=None: {"passed": True},
    )

    from paperforge.probes.ocr import probe_ocr

    env = probe_ocr(vault)
    assert env["pipeline_version_summary"] == {"total": 2, "on_current": 1, "stale": 1}
    assert env["asset_refresh"]["local_rebuildable"] == 1
    assert env["asset_refresh"]["total_stale"] == 1
    assert env["asset_refresh"]["total_papers"] == 2
    assert env["asset_refresh"]["zero_ocr_cost"] is True
    assert env["asset_refresh"]["resumable"] is True
    assert env["asset_refresh"]["vector_reuse_enabled"] is True


def test_ocr_rebuild_derived_all_scope_is_stale_first_and_resumable(
    tmp_path: Path, monkeypatch
) -> None:
    vault = tmp_path / "vault"
    vault.mkdir()
    ctx = ActionContext(vault=vault, config={"schema_version": 2}, paths={})

    class _Row:
        def __init__(self, key: str, *, stale: bool, can_rebuild: bool) -> None:
            self.key = key
            self.status = "done"
            self.display_action = "none"
            self.derived_stale = stale
            self.can_rebuild = can_rebuild

    rows = [
        _Row("K_DONE", stale=False, can_rebuild=True),
        _Row("K_STALE1", stale=True, can_rebuild=True),
        _Row("K_STALE2", stale=True, can_rebuild=True),
        _Row("K_NORAW", stale=True, can_rebuild=False),
    ]
    monkeypatch.setattr(
        "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
        lambda v, include_drift=False: rows,
    )
    called_keys: list[str] = []

    def _fake_rebuild(v, keys, **kwargs):
        called_keys.extend(keys)
        return {
            "success_keys": list(keys),
            "failed_keys": [],
            "skipped": [],
            "results": [{"key": k, "status": "ok"} for k in keys],
            "rebuild_count": len(keys),
        }

    monkeypatch.setattr("paperforge.worker.ocr_rebuild.run_derived_rebuild_for_keys", _fake_rebuild)

    req = ActionRequest(action_id="ocr.rebuild_derived", scope=AllScope())
    res = _ocr_rebuild_derived_handler(ctx, req)
    assert res.ok is True
    assert called_keys == ["K_STALE1", "K_STALE2"]
    assert res.data["already_current"] == 1
    assert res.data["resumable"] is True

    # Resume when nothing stale remains -> fast 0-work success
    for r in rows:
        r.derived_stale = False
    called_keys.clear()
    res2 = _ocr_rebuild_derived_handler(ctx, req)
    assert res2.ok is True
    assert called_keys == []
    assert res2.data["rebuilt"] == []
    assert res2.data["already_current"] == 3


def test_follow_auto_inline_respects_local_vs_destructive_and_remote_gates() -> None:
    reb_inline, reb_reason = _auto_inline(ACTION_REGISTRY["ocr.rebuild_derived"])
    mem_inline, mem_reason = _auto_inline(ACTION_REGISTRY["memory.build"])
    emb_inline, emb_reason = _auto_inline(ACTION_REGISTRY["embed.resume"])
    assert reb_inline is True and reb_reason == ""
    assert mem_inline is False and mem_reason == "chain.destructive"
    assert emb_inline is False and emb_reason == "chain.remote_spend"
