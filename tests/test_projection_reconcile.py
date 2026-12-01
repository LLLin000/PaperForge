from __future__ import annotations

from pathlib import Path

from paperforge.memory import reconcile as rc


def _patch(monkeypatch, tmp_path: Path, index_items, rows, meta=None):
    import paperforge.worker.asset_index as ai

    monkeypatch.setattr(ai, "read_index", lambda vault: {"items": index_items})
    monkeypatch.setattr(rc, "_db_rows", lambda vault: rows)
    monkeypatch.setattr(rc, "_meta_status", lambda root, key: (meta or {}).get(key))
    monkeypatch.setattr(
        "paperforge.worker._utils.pipeline_paths", lambda vault: {"paperforge": tmp_path / "pf"}
    )


def test_dry_run_classifies_stale_missing_and_behind_meta(tmp_path: Path, monkeypatch) -> None:
    items = [
        {"zotero_key": "A", "ocr_status": "done", "lifecycle": "fulltext_ready"},
        {"zotero_key": "B", "ocr_status": "done", "lifecycle": "fulltext_ready"},
        {"zotero_key": "C", "ocr_status": "pending", "lifecycle": "pdf_ready"},
        {"zotero_key": "D", "ocr_status": "done", "lifecycle": "fulltext_ready"},
    ]
    rows = {
        "A": ("done", "fulltext_ready"),  # in sync
        "B": ("pending", "pdf_ready"),  # projection lags the index
        "C": ("pending", "pdf_ready"),  # index itself behind meta.json
    }  # D has no row
    _patch(monkeypatch, tmp_path, items, rows, meta={"C": "done"})
    r = rc.reconcile_projection(tmp_path, dry_run=True)
    assert r["checked"] == 4
    assert [s["key"] for s in r["projection_stale"]] == ["B"]
    assert r["projection_missing"] == ["D"]
    assert r["index_behind_meta"] == [{"key": "C", "meta": "done", "index": "pending"}]
    assert r["healed"] == []


def test_apply_heals_rows_and_clears_marker(tmp_path: Path, monkeypatch) -> None:
    items = [{"zotero_key": "B", "ocr_status": "done", "lifecycle": "fulltext_ready"}]
    _patch(monkeypatch, tmp_path, items, {"B": ("pending", "pdf_ready")})
    calls: list[str] = []
    monkeypatch.setattr("paperforge.memory.refresh.refresh_paper", lambda vault, entry: calls.append(entry["zotero_key"]) or True)
    monkeypatch.setattr("paperforge.services.state_signal.bump_state_seq", lambda *a, **k: None)
    paths = {"paperforge": tmp_path / "pf"}
    rc.mark_projection_stale(paths, "B", "writer lock timeout")
    assert "B" in rc._read_marker(rc._marker_path(paths))
    r = rc.reconcile_projection(tmp_path, dry_run=False)
    assert r["healed"] == ["B"] and calls == ["B"]
    assert rc._read_marker(rc._marker_path(paths)) == {}


def test_heal_after_publish_is_scoped_and_noop_when_clean(tmp_path: Path, monkeypatch) -> None:
    items = [
        {"zotero_key": "A", "ocr_status": "done", "lifecycle": "fulltext_ready"},
        {"zotero_key": "B", "ocr_status": "done", "lifecycle": "fulltext_ready"},
    ]
    rows = {"A": ("pending", "pdf_ready"), "B": ("pending", "pdf_ready")}
    _patch(monkeypatch, tmp_path, items, rows)
    healed: list[str] = []
    monkeypatch.setattr(
        "paperforge.memory.refresh.refresh_paper", lambda vault, entry: healed.append(entry["zotero_key"]) or True
    )
    monkeypatch.setattr("paperforge.services.state_signal.bump_state_seq", lambda *a, **k: None)
    # Only the touched key is healed; B (outside the run scope) is left alone.
    r = rc.heal_after_publish(tmp_path, ["A"])
    assert healed == ["A"] and r["healed"] == ["A"]
    # Nothing touched and nothing marked -> no work at all.
    healed.clear()
    assert rc.heal_after_publish(tmp_path, [])["checked"] == 0 and healed == []


def test_marker_roundtrip(tmp_path: Path) -> None:
    paths = {"paperforge": tmp_path}
    rc.mark_projection_stale(paths, "X", "boom")
    rc.mark_projection_stale(paths, "Y", "boom2")
    assert set(rc._read_marker(rc._marker_path(paths))) == {"X", "Y"}
    rc.clear_projection_stale(paths, "X")
    assert set(rc._read_marker(rc._marker_path(paths))) == {"Y"}
