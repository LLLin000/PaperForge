from __future__ import annotations

import json
from pathlib import Path

from paperforge.actions.chain import _auto_inline
from paperforge.actions.registry import ACTION_REGISTRY, _ocr_rebuild_derived_handler
from paperforge.actions.types import ActionContext, ActionRequest, AllScope, PapersScope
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
            self.in_library = True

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

    # A historical directory and a missing attachment are not eligible, even
    # if an old maintenance action still says run_ocr.
    for key, status in (("LOST", "nopdf"), ("WAIT", "pending"), ("OLD", "pending")):
        row = _Row(key, stale=False, can_rebuild=False)
        row.status = status
        row.display_action = "run_ocr"
        row.in_library = key != "OLD"
        rows.append(row)
    env = probe_ocr(vault, lineage={"papers": {}})
    assert env["ocr_counts"] == {
        "total_rows": 4, "with_pdf": 3, "no_pdf": 1, "pdf_missing": 0,
        "parsed": 2, "completed": 2,
        "pending": 1, "failed": 0, "blocked": 0, "source_conflict": 0,
        "quality_warning": 0, "in_flight": 0, "needs_re_ocr": 0,
        "local_rebuildable": 1,
    }
    assert env["ocr_summary"]["completed"] == 2
    assert env["ocr_summary"]["total"] == 4
    assert "1 of 3" in env["reason"]["text"]
    rows[-2].status = "failed"
    counts = probe_ocr(vault, lineage={"papers": {}})["ocr_counts"]
    assert counts["pending"] == 0
    assert counts["failed"] == 1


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


class _StubRow:
    def __init__(self, key: str, **kw) -> None:
        self.key = key
        self.status = kw.get("status", "done")
        self.health = kw.get("health", "green")
        self.display_action = kw.get("display_action", "none")
        self.degraded_reasons = kw.get("degraded_reasons", [])
        self.derived_stale = kw.get("derived_stale", False)
        self.can_rebuild = kw.get("can_rebuild", True)
        self.in_library = kw.get("in_library", True)
        self.source_issue = kw.get("source_issue", "")


def test_rebuild_papers_yellow_explicit_trusted(tmp_path: Path, monkeypatch) -> None:
    """Explicit (Rust-dispatched) keys are trusted even when yellow:
    a rule hit / version staleness can legitimately be yellow.
    (Auto scope=all still treats yellow-only as quality warning —
    see test_w1_fixes... below.)"""
    ctx = ActionContext(vault=tmp_path, config={"schema_version": 2}, paths={})
    rows = [_StubRow("K_YEL", health="yellow", display_action="rebuild_result")]
    monkeypatch.setattr(
        "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
        lambda v, include_drift=False, keys=None: rows,
    )
    called: list[str] = []
    monkeypatch.setattr(
        "paperforge.worker.ocr_rebuild.run_derived_rebuild_for_keys",
        lambda v, ks, **kw: called.extend(ks) or {"success_keys": list(ks), "failed_keys": [], "skipped": []},
    )
    req = ActionRequest(action_id="ocr.rebuild_derived", scope=PapersScope(("K_YEL",)))
    res = _ocr_rebuild_derived_handler(ctx, req)
    assert res.ok is True
    assert called == ["K_YEL"]
    assert res.data["rebuilt"] == ["K_YEL"]


def test_rebuild_papers_red_salvage_current_explicit(tmp_path: Path, monkeypatch) -> None:
    """Real isolation case: healthy-file red papers (salvage=current)
    dispatched by Rust as local_rebuild MUST rebuild — salvage=current
    proves files exist, not rule/quality currency."""
    ctx = ActionContext(vault=tmp_path, config={"schema_version": 2}, paths={})
    row = _StubRow("K_RED", health="red", status="done_degraded", display_action="rebuild_result")
    row.salvage_action = "current"
    row.has_raw = True
    monkeypatch.setattr(
        "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
        lambda v, include_drift=False, keys=None: [row],
    )
    called: list[str] = []
    monkeypatch.setattr(
        "paperforge.worker.ocr_rebuild.run_derived_rebuild_for_keys",
        lambda v, ks, **kw: called.extend(ks) or {"success_keys": list(ks), "failed_keys": [], "skipped": []},
    )
    req = ActionRequest(action_id="ocr.rebuild_derived", scope=PapersScope(("K_RED",)))
    res = _ocr_rebuild_derived_handler(ctx, req)
    assert res.ok is True
    assert called == ["K_RED"]
    assert res.data["already_current"] == 0


def test_rebuild_papers_source_conflict_did_not_run(tmp_path: Path, monkeypatch) -> None:
    ctx = ActionContext(vault=tmp_path, config={"schema_version": 2}, paths={})
    rows = [_StubRow("K_CONF", status="done_degraded", source_issue="source_conflict")]
    monkeypatch.setattr(
        "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
        lambda v, include_drift=False, keys=None: rows,
    )
    called: list[str] = []
    monkeypatch.setattr(
        "paperforge.worker.ocr_rebuild.run_derived_rebuild_for_keys",
        lambda v, ks, **kw: called.extend(ks) or {"success_keys": [], "failed_keys": [], "skipped": []},
    )
    req = ActionRequest(action_id="ocr.rebuild_derived", scope=PapersScope(("K_CONF",)))
    res = _ocr_rebuild_derived_handler(ctx, req)
    assert res.ok is False
    assert called == []
    assert res.data["did_not_run"] is True
    assert res.data["blocked"] == ["K_CONF"]


def test_ocr_run_all_without_index_requires_sync(tmp_path: Path, monkeypatch) -> None:
    from paperforge.actions.registry import _ocr_run_handler

    vault = tmp_path / "vault"
    vault.mkdir()
    called: list = []
    monkeypatch.setattr(
        "paperforge.worker.ocr.run_ocr",
        lambda *a, **kw: called.append(a) or 0,
    )
    ctx = ActionContext(vault=vault, config={}, paths={})
    res = _ocr_run_handler(ctx, ActionRequest(action_id="ocr.run", scope=AllScope()))
    assert res.ok is False
    assert called == []
    assert res.data["did_not_run"] is True
    assert "sync" in (res.error.message if res.error else "")


def test_follow_auto_inline_respects_local_vs_destructive_and_remote_gates() -> None:
    reb_inline, reb_reason = _auto_inline(ACTION_REGISTRY["ocr.rebuild_derived"])
    mem_inline, mem_reason = _auto_inline(ACTION_REGISTRY["memory.build"])
    emb_inline, emb_reason = _auto_inline(ACTION_REGISTRY["embed.resume"])
    assert reb_inline is True and reb_reason == ""
    assert mem_inline is False and mem_reason == "chain.destructive"
    assert emb_inline is False and emb_reason == "chain.remote_spend"


def test_w1_fixes_noop_yellow_empty_reasons_and_onnx_convergence(
    tmp_path: Path, monkeypatch
) -> None:
    from paperforge.ocr_diagnostics import ocr_doctor
    from paperforge.services.index_pipeline import inspect_ocr_asset_facts
    from paperforge.worker.ocr_rebuild import _apply_post_rebuild_version_flags

    vault = tmp_path / "vault"
    ocr_root = vault / ".paperforge" / "ocr"
    pdir = ocr_root / "K_YEL"
    (pdir / "canonical").mkdir(parents=True)
    (pdir / "structure").mkdir(parents=True)
    (pdir / "index").mkdir(parents=True)
    (pdir / "canonical" / "blocks.raw.jsonl").write_text('{"text":"ok"}\n', encoding="utf-8")
    (pdir / "structure" / "blocks.structured.jsonl").write_text('{"text":"ok"}\n', encoding="utf-8")
    (pdir / "index" / "structure-tree.json").write_text('{"nodes":[]}', encoding="utf-8")
    (pdir / "fulltext.md").write_text("# Ok\n", encoding="utf-8")
    (pdir / "meta.json").write_text(
        json.dumps({"ocr_status": "done", "ocr_pipeline_version": "2.0.0"}),
        encoding="utf-8",
    )

    # 1. index_pipeline aligns derived_version_stale while keeping healthy paper usable=True
    facts = inspect_ocr_asset_facts(ocr_root, "K_YEL", verify_pdf_fingerprint=False)
    assert facts["usable"] is True
    assert facts["derived_version_stale"] is True
    assert facts["can_upgrade_derived"] is True

    # 2. Empty-reason yellow health with derived_stale=False is NOT re-rebuilt on No-op
    ctx = ActionContext(vault=vault, config={"schema_version": 2}, paths={})

    class _YellowRow:
        key = "K_YEL"
        status = "done"
        display_action = "rebuild_result"
        degraded_reasons: list[str] = []
        derived_stale = False
        can_rebuild = True

    monkeypatch.setattr(
        "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
        lambda v, include_drift=False: [_YellowRow()],
    )
    res_noop = _ocr_rebuild_derived_handler(
        ctx, ActionRequest(action_id="ocr.rebuild_derived", scope=AllScope())
    )
    assert res_noop.ok is True
    assert res_noop.data["rebuilt"] == []
    assert res_noop.data["already_current"] == 1

    # 3. ONNX degradation convergence: arbiter_degraded_only prevents infinite re-prompt loop
    expected = expected_derived_payload()
    geom_id = {**expected, "arbiter_backend": "numpy_geom"}
    rebuilt_meta = _apply_post_rebuild_version_flags({}, arbiter_identity=geom_id)
    assert is_derived_asset_stale(rebuilt_meta, expected_derived=expected) is False

    # 4. PAPERFORGE_OFFLINE=1 skips remote requests.post cleanly
    monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "tok")
    monkeypatch.setenv("PAPERFORGE_OFFLINE", "1")
    doc = ocr_doctor(config=None, live=False)
    assert doc["passed"] is True


def test_fc01_runtime_degraded_only_keeps_assets_usable_in_index_pipeline(tmp_path: Path) -> None:
    """FC-01: persistent ONNX numpy_geom fallback must not mark valid assets unusable."""
    from paperforge.services.index_pipeline import inspect_ocr_asset_facts
    from paperforge.worker.ocr_versions import expected_derived_payload

    expected = expected_derived_payload()
    cur_sig = f"{expected.get('arbiter_bundle_version', '')}:{expected.get('arbiter_backend', '')}"
    pdir = tmp_path / ".paperforge" / "ocr" / "P_DEG"
    (pdir / "json").mkdir(parents=True, exist_ok=True)
    (pdir / "structure").mkdir(parents=True, exist_ok=True)
    (pdir / "index").mkdir(parents=True, exist_ok=True)
    (pdir / "json" / "result.json").write_text('{"pages": []}', encoding="utf-8")
    (pdir / "structure" / "blocks.structured.jsonl").write_text(
        json.dumps({"page": 1, "block_id": 1, "role": "body", "text": "ok"}) + "\n",
        encoding="utf-8",
    )
    (pdir / "index" / "structure-tree.json").write_text('{"nodes": []}', encoding="utf-8")
    (pdir / "fulltext.md").write_text("# Title\n\nBody\n", encoding="utf-8")

    degraded_meta = {
        "ocr_status": "done",
        "ocr_pipeline_version": expected["ocr_pipeline_version"],
        "derived_version": {**expected, "arbiter_backend": "numpy_geom"},
        "derived_stale": True,
        "arbiter_degraded_only": True,
        "arbiter_degraded_runtime_sig": cur_sig,
    }
    (pdir / "meta.json").write_text(json.dumps(degraded_meta), encoding="utf-8")

    ocr_root = tmp_path / ".paperforge" / "ocr"
    facts = inspect_ocr_asset_facts(ocr_root, "P_DEG", verify_pdf_fingerprint=False)
    assert facts["usable"] is True
    assert facts["derived_asset"] == "valid"
    assert facts["runtime_degraded"] is True
    assert facts["derived_version_stale"] is False
    assert facts["can_upgrade_derived"] is False

    # Non-degraded derived_stale=True must still be flagged unusable/stale
    stale_meta = {
        "ocr_status": "done",
        "ocr_pipeline_version": expected["ocr_pipeline_version"],
        "derived_version": expected,
        "derived_stale": True,
    }
    (pdir / "meta.json").write_text(json.dumps(stale_meta), encoding="utf-8")
    stale_facts = inspect_ocr_asset_facts(ocr_root, "P_DEG", verify_pdf_fingerprint=False)
    assert stale_facts["usable"] is False
    assert stale_facts["derived_asset"] == "stale"
    assert stale_facts["runtime_degraded"] is False
