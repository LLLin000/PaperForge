"""Focused tests: fast-cutover journal throttling, OCR precompute reuse, PF_PROGRESS telemetry."""

from __future__ import annotations

import io
import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from paperforge.memory.db import get_memory_db_path
from paperforge.services.control_daemon import ControlDaemon, SupervisedJob
from paperforge.services.vault_engine import sync_ocr_catalog
from paperforge.services.vault_upgrade import execute_vault_upgrade, heal_vault_progressive
from tests.conftest import canonical_test_config


def _seed_workspace(vault: Path, key: str = "PFTE0001") -> Path:
    ws = vault / "Resources" / "Literature" / "Ortho" / f"{key} - Study"
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "paper-meta.json").write_text(json.dumps({"zotero_key": key, "title": "Study"}), encoding="utf-8")
    (ws / f"{key}.md").write_text(
        f'---\nzotero_key: "{key}"\ntitle: "Study"\n---\n\nBody\n', encoding="utf-8"
    )
    return ws


def test_fast_cutover_journal_flush_throttled(tmp_path: Path) -> None:
    canonical_test_config(tmp_path, system_dir="System")
    old_pf = tmp_path / "System" / "PaperForge"
    bulk = old_pf / "bulk"
    bulk.mkdir(parents=True)
    for i in range(130):
        (bulk / f"f{i:03d}.txt").write_text(f"payload {i}\n", encoding="utf-8")
    # Partial .paperforge exists so entries move per-file instead of one dir rename.
    (tmp_path / ".paperforge" / "bulk").mkdir(parents=True)
    _seed_workspace(tmp_path, "FAST0001")

    real_write = None
    import paperforge.services.vault_upgrade as vu

    real_write = vu.write_json_atomic
    journal_writes = 0

    def counting_write(path, data, **kwargs):  # noqa: ANN001, ANN202
        nonlocal journal_writes
        if Path(path).name == ".migration-journal.json":
            journal_writes += 1
        return real_write(path, data, **kwargs)

    with patch.object(vu, "write_json_atomic", counting_write):
        res = execute_vault_upgrade(tmp_path, dry_run=False, fast_cutover=True)
    assert res["applied"] is True

    journal = json.loads((tmp_path / ".paperforge" / ".migration-journal.json").read_text(encoding="utf-8"))
    assert journal["state"] == "completed"
    assert len(journal["moved_pairs"]) >= 120
    # Initial + every-50 + final, far fewer than one fsync per moved file.
    assert journal_writes < 20, journal_writes


def _fake_report(key: str, pipeline_version: str = "v1") -> dict:
    return {
        "zotero_key": key,
        "ocr_status": "done",
        "tier0_truth_intact": True,
        "tier0_sha256": f"sha-{key}",
        "has_blocks_raw": True,
        "has_blocks_structured": True,
        "has_fulltext": True,
        "pipeline_version": pipeline_version,
        "salvage_action": "current",
        "derived_defects": [],
        "ocr_engine_version": "eng-1",
        "stage_versions_json": "{}",
        "signal_flags": 0,
    }


def _ocr_rows(vault: Path) -> list[tuple]:
    conn = sqlite3.connect(get_memory_db_path(vault))
    try:
        return conn.execute(
            "SELECT zotero_key, ocr_status, tier0_truth_intact, result_json_sha256, has_blocks_raw,"
            " has_blocks_structured, has_fulltext, pipeline_version, salvage_action, derived_defects_json,"
            " ocr_engine_version, stage_versions_json, signal_flags FROM ocr_catalog ORDER BY zotero_key"
        ).fetchall()
    finally:
        conn.close()


def test_sync_ocr_catalog_reuses_precomputed_reports(tmp_path: Path) -> None:
    canonical_test_config(tmp_path, system_dir=".paperforge")
    ocr_root = tmp_path / ".paperforge" / "ocr"
    for key in ("AAA00001", "BBB00002"):
        (ocr_root / key).mkdir(parents=True)

    calls: list[str] = []

    def fake_assess(pdir, fast=True):  # noqa: ANN001, ANN202
        calls.append(Path(pdir).name)
        return _fake_report(Path(pdir).name, pipeline_version="from-assess")

    precomputed = {"AAA00001": _fake_report("AAA00001", pipeline_version="precomp")}
    with patch("paperforge.materialization.ocr.assess_ocr_bundle_atoms", fake_assess):
        res = sync_ocr_catalog(tmp_path, precomputed_reports=precomputed)
    assert calls == ["BBB00002"]  # unchanged AAA not re-assessed
    assert res["total"] == 2
    rows_pre = _ocr_rows(tmp_path)
    assert rows_pre[0][7] == "precomp"  # pipeline_version from precomputed report
    assert rows_pre[1][7] == "from-assess"

    # Identical DB rows when the same reports come from assessment instead.
    def fake_assess_all(pdir, fast=True):  # noqa: ANN001, ANN202
        key = Path(pdir).name
        return _fake_report(key, pipeline_version="precomp" if key == "AAA00001" else "from-assess")

    with patch("paperforge.materialization.ocr.assess_ocr_bundle_atoms", fake_assess_all):
        sync_ocr_catalog(tmp_path)
    assert _ocr_rows(tmp_path) == rows_pre


def test_heal_emits_pf_progress_phases_on_stderr_only(tmp_path: Path, capsys) -> None:  # noqa: ANN001
    canonical_test_config(tmp_path, system_dir=".paperforge")
    _seed_workspace(tmp_path, "PFTE0001")

    result = heal_vault_progressive(tmp_path)
    assert result["processed_workspaces"] == 1

    captured = capsys.readouterr()
    assert "PF_PROGRESS:" not in captured.out
    frames = []
    for line in captured.err.splitlines():
        if line.startswith("PF_PROGRESS:"):
            frames.append(json.loads(line[len("PF_PROGRESS:") :]))
    assert frames, "no PF_PROGRESS frames emitted"
    phases = {f["phase"] for f in frames}
    assert phases == {"scan_library", "backfill_ocr", "normalize_workspaces", "reconcile_index", "verify_vault"}
    assert all(f["total"] == 5 for f in frames)
    assert {f["current"] for f in frames} == {1, 2, 3, 4, 5}

def test_full_heal_verification_failure_keeps_pending_and_cli_fails(tmp_path: Path, monkeypatch, capsys) -> None:  # noqa: ANN001
    from paperforge.commands.upgrade import run as upgrade_cli_run
    from paperforge.services import vault_upgrade as vu
    from paperforge.services.vault_engine import read_vault_manifest, write_vault_manifest

    canonical_test_config(tmp_path, system_dir=".paperforge")
    _seed_workspace(tmp_path, "PFTE0002")
    write_vault_manifest(tmp_path, heal_pending=True)
    monkeypatch.setattr(
        vu,
        "verify_vault_upgrade",
        lambda *a, **k: {"ok": False, "checks": {}, "counts": {}, "failures": ["stale path remains"]},
    )
    rc = upgrade_cli_run(SimpleNamespace(vault_path=str(tmp_path), json=True, heal=True))
    payload = json.loads(capsys.readouterr().out)
    assert rc == 1
    assert payload["ok"] is False
    assert payload["error"]["details"]["failures"] == ["stale path remains"]
    manifest = read_vault_manifest(tmp_path)
    assert manifest is not None and manifest.get("heal_pending") is True

def test_scoped_heal_never_settles_but_verified_full_heal_does(tmp_path: Path, monkeypatch) -> None:  # noqa: ANN001
    from paperforge.services import vault_upgrade as vu
    from paperforge.services.vault_engine import read_vault_manifest, write_vault_manifest

    canonical_test_config(tmp_path, system_dir=".paperforge")
    _seed_workspace(tmp_path, "PFTE0003")
    monkeypatch.setattr(
        vu,
        "verify_vault_upgrade",
        lambda *a, **k: {"ok": True, "checks": {}, "counts": {}, "failures": []},
    )
    for kwargs in ({"limit": 1}, {"priority_key": "PFTE0003"}):
        write_vault_manifest(tmp_path, heal_pending=True)
        heal_vault_progressive(tmp_path, **kwargs)
        manifest = read_vault_manifest(tmp_path)
        assert manifest is not None and manifest.get("heal_pending") is True, kwargs
    write_vault_manifest(tmp_path, heal_pending=True)
    heal_vault_progressive(tmp_path)
    manifest = read_vault_manifest(tmp_path)
    assert manifest is not None and manifest.get("heal_pending") is False


def test_control_daemon_drain_parses_pf_progress(tmp_path: Path) -> None:
    pushes: list[dict] = []
    daemon = ControlDaemon(push_sink=pushes.append)
    job = SupervisedJob(job_id="j1", vault=str(tmp_path), kind="upgrade.heal", argv=["upgrade", "--heal"])
    lines = "\n".join(
        [
            'PF_PROGRESS:{"phase":"backfill_ocr","current":2,"total":5,"detail":"3/10"}',
            "some real stderr warning",
            'PF_PROGRESS:{"phase":"verify_vault","current":5,"total":5,"detail":""}',
            "",
        ]
    )
    proc = SimpleNamespace(stderr=io.StringIO(lines))
    daemon._drain_stderr(job, proc)  # type: ignore[arg-type]

    assert job.phase == "verify_vault"
    assert job.current == 5
    assert job.total == 5
    assert job.item_id == "3/10"  # empty detail does not clobber
    assert "some real stderr warning" in job.stderr_tail
    assert "PF_PROGRESS:" not in job.stderr_tail
    task_events = [p for p in pushes if p.get("event") == "task.updated"]
    assert task_events
    assert task_events[-1]["data"]["phase"] == "verify_vault"
    assert task_events[-1]["data"]["current"] == 5


def test_fast_summary_skips_cleanup_dir_walk_and_sets_provenance_signals(tmp_path: Path, monkeypatch) -> None:  # noqa: ANN001
    from paperforge.services import vault_upgrade as vu

    canonical_test_config(tmp_path, system_dir="System/PaperForge")
    (tmp_path / "System" / "PaperForge").mkdir(parents=True, exist_ok=True)
    corrupt = tmp_path / ".venv-corrupt" / "Lib" / "site-packages"
    corrupt.mkdir(parents=True, exist_ok=True)
    (corrupt / "a.py").write_text("x" * 100, encoding="utf-8")

    walk_calls = 0
    orig_bytes = vu._dir_or_file_bytes

    def counted_bytes(p: Path) -> int:
        nonlocal walk_calls
        walk_calls += 1
        return orig_bytes(p)

    monkeypatch.setattr(vu, "_dir_or_file_bytes", counted_bytes)

    fast_plan = vu.inspect_vault_upgrade(tmp_path, fast_summary=True)
    assert fast_plan["fast_summary"] is True
    assert walk_calls == 0
    assert fast_plan["provenance"]["confidence"] == "high"
    assert fast_plan["provenance"]["signals"]

    full_plan = vu.inspect_vault_upgrade(tmp_path, fast_summary=False)
    assert full_plan["fast_summary"] is False
    assert walk_calls >= 1
    assert any(c["id"] == "cleanup.venv_corrupt" and c["bytes"] >= 100 for c in full_plan["cleanup_candidates"])
