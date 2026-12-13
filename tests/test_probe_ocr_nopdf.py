from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace


def _make_vault(tmp_path: Path) -> Path:
    vault = tmp_path / "vault"
    vault.mkdir(parents=True, exist_ok=True)
    (vault / "paperforge.json").write_text(
        '{"schema_version": 2, "vault_config": {"system_dir": ".paperforge"}}',
        encoding="utf-8",
    )
    return vault


def test_probe_ocr_nopdf_without_pdf_missing_stays_ready(tmp_path: Path, monkeypatch) -> None:
    """Citation-only items (no_pdf) are normal library facts and must not trigger action_required."""
    from paperforge.probes import ocr as ocr_probe
    from paperforge.worker import ocr_maintenance

    vault = _make_vault(tmp_path)
    rows = [
        SimpleNamespace(
            zotero_key="OK1",
            status="done",
            source_issue="",
            health="green",
            in_library=True,
            can_rebuild=False,
            has_meta=True,
            pipeline_version="2.1.0",
            display_action="none",
        ),
        SimpleNamespace(
            zotero_key="NOPDF1",
            status="nopdf",
            source_issue="no_pdf",
            health="green",
            in_library=True,
            can_rebuild=False,
            has_meta=False,
            pipeline_version=None,
            display_action="none",
        ),
    ]

    monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "test-tok")
    monkeypatch.setattr(
        "paperforge.ocr_diagnostics.ocr_doctor",
        lambda **kwargs: {"passed": True},
    )
    monkeypatch.setattr(
        ocr_maintenance,
        "collect_maintenance_rows",
        lambda *a, **kw: rows,
    )
    monkeypatch.setattr(ocr_probe, "ocr_pipeline_version_summary", lambda v, r: (1, 0))

    lineage = {
        "papers": {
            "OK1": {"ocr": "current", "details": {}},
            "NOPDF1": {"ocr": "not_started", "details": {"ocr": "no_pdf"}},
        }
    }
    env = ocr_probe.probe_ocr(vault, lineage=lineage)
    assert env["user_state"] == "ready"
    assert env["capability_state"] == "ready"
    assert env["ocr_counts"]["no_pdf"] == 1
    assert any("no PDF attachment" in str(n.get("message", "")) for n in env.get("notices", []))


def test_probe_ocr_pdf_missing_requires_action(tmp_path: Path, monkeypatch) -> None:
    """Missing PDF files on disk are real broken links and must surface ocr.pdf_missing."""
    from paperforge.probes import ocr as ocr_probe
    from paperforge.worker import ocr_maintenance

    vault = _make_vault(tmp_path)
    rows = [
        SimpleNamespace(
            zotero_key="MISS1",
            status="pending",
            source_issue="pdf_missing",
            health="yellow",
            in_library=True,
            can_rebuild=False,
            has_meta=False,
            pipeline_version=None,
            display_action="none",
        ),
    ]

    monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "test-tok")
    monkeypatch.setattr(
        "paperforge.ocr_diagnostics.ocr_doctor",
        lambda **kwargs: {"passed": True},
    )
    monkeypatch.setattr(
        ocr_maintenance,
        "collect_maintenance_rows",
        lambda *a, **kw: rows,
    )
    monkeypatch.setattr(ocr_probe, "ocr_pipeline_version_summary", lambda v, r: (0, 0))

    lineage = {
        "papers": {
            "MISS1": {"ocr": "not_started", "details": {"ocr": "pdf_missing"}},
        }
    }
    env = ocr_probe.probe_ocr(vault, lineage=lineage)
    assert env["user_state"] == "action_required"
    assert env["reason"]["code"] == "ocr.pdf_missing"
    assert env["action"]["primary"]["action_id"] == "library.sync"
