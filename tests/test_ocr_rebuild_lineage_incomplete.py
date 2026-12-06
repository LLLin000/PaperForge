from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from paperforge.actions.registry import _ocr_rebuild_derived_handler
from paperforge.actions.types import ActionContext, ActionRequest, AllScope


def test_ocr_rebuild_derived_all_includes_lineage_incomplete_paper(tmp_path: Path) -> None:
    """Papers flagged as ocr='incomplete' by probe_lineage (e.g. publish_pending_stale)
    must be selected by ocr.rebuild_derived(scope='all') even when derived_stale=False."""
    ctx = ActionContext(vault=tmp_path, config=SimpleNamespace(), paths=SimpleNamespace())
    req = ActionRequest(action_id="ocr.rebuild_derived", scope=AllScope())

    fake_row = SimpleNamespace(
        key="WVB9LEFM",
        can_rebuild=True,
        derived_stale=False,
        status="done",
        display_action="none",
        degraded_reasons=[],
    )
    fake_lineage = {
        "papers": {
            "WVB9LEFM": {
                "ocr": "incomplete",
                "details": {"ocr": "publish_pending_stale"},
            }
        }
    }

    captured_keys: list[str] = []

    def _fake_rebuild(vault: Path, keys: list[str], **kwargs):
        captured_keys.extend(keys)
        return {"success_keys": list(keys), "failed_keys": [], "skipped": []}

    with (
        patch("paperforge.lineage.probe_lineage", return_value=fake_lineage),
        patch(
            "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            return_value=[fake_row],
        ),
        patch(
            "paperforge.worker.ocr_rebuild.run_derived_rebuild_for_keys",
            side_effect=_fake_rebuild,
        ),
    ):
        res = _ocr_rebuild_derived_handler(ctx, req)

    assert res.ok is True
    assert captured_keys == ["WVB9LEFM"]
    assert res.data["rebuilt"] == ["WVB9LEFM"]
