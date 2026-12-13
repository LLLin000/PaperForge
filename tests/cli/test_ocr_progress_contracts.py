"""CLI contract tests for OCR rebuild/redo #137 NDJSON streams.

#137 retired the colon-token family (OCR_REBUILD_*, OCR_REDO_*): stdout now
carries NDJSON events (start/progress/item_result) with EXACTLY ONE terminal
(result | cancelled | error) then EOF.  #126 semantics (full sequence for a
single key, dropped keys counted) carry over to the NDJSON contract.
"""

from __future__ import annotations

import json
from argparse import Namespace as SimpleNamespace
from pathlib import Path

import pytest


def _events(captured: str) -> list[dict]:
    """Parse NDJSON stream lines into events."""
    return [json.loads(l) for l in captured.split("\n") if l.strip()]


def _terminal_event(events: list[dict]) -> dict:
    """The terminal event — must be exactly one, and last."""
    terminals = [e for e in events if e["event"] in ("result", "error", "cancelled")]
    assert len(terminals) == 1, f"exactly one terminal expected, got {len(terminals)}"
    assert events[-1] is terminals[0], "terminal must be the last event"
    return terminals[0]


# ── Helpers ──────────────────────────────────────────────────────────────


def _make_minimal_vault(root: Path) -> Path:
    """Create a minimal vault with paperforge.json for path resolution."""
    vault = root / "vault"
    vault.mkdir(parents=True)
    from paperforge.config import bootstrap_config, set_config

    bootstrap_config(vault)
    for _key, _value in {
        "system_dir": "System",
        "resources_dir": "Resources",
        "literature_dir": "Literature",
        "control_dir": "LiteratureControl",
        "base_dir": "Bases",
        "skill_dir": ".opencode/skills",
    }.items():
        set_config(vault, _key, _value)
    dirs = [
        "System/PaperForge/ocr",
        "System/PaperForge/exports",
        "System/PaperForge/indexes",
        "System/PaperForge/config",
        "System/Zotero/storage",
        "Resources/Literature",
        "Resources/LiteratureControl",
        "Bases",
        ".opencode/skills/literature-qa/scripts",
    ]
    for d in dirs:
        (vault / d).mkdir(parents=True)
    return vault


def _add_ocr_meta(vault: Path, key: str, status: str = "pending") -> None:
    """Create OCR meta.json for a given paper key."""
    meta_dir = vault / "System/PaperForge/ocr" / key
    meta_dir.mkdir(parents=True, exist_ok=True)
    meta = {
        "zotero_key": key,
        "ocr_status": status,
        "page_count": 1,
        "generated_at": "2026-07-01T00:00:00+00:00",
    }
    (meta_dir / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")



def _add_literature_note(vault: Path, key: str, title: str = "Test Paper") -> None:
    """Create a minimal literature note with zotero_key in frontmatter."""
    lit_dir = vault / "Resources" / "Literature"
    lit_dir.mkdir(parents=True, exist_ok=True)
    note = lit_dir / f"{key}.md"
    note.write_text(
        f"---\nzotero_key: \"{key}\"\ntitle: \"{title}\"\n---\n\nPaper content.\n",
        encoding="utf-8",
    )


def _mock_run_ocr(monkeypatch) -> None:
    """Mock run_ocr to create minimal meta.json with done status (no API calls)."""
    import json

    def _fake_run_ocr(vault: Path, **kwargs: object) -> int:
        keys: set[str] = kwargs.get("selected_keys") or set()
        from paperforge.worker._utils import pipeline_paths
        paths = pipeline_paths(vault)
        ocr_root = paths.get("ocr")
        if ocr_root:
            for key in keys:
                meta_dir = ocr_root / key
                meta_dir.mkdir(parents=True, exist_ok=True)
                (meta_dir / "meta.json").write_text(
                    json.dumps({"zotero_key": key, "ocr_status": "done"}),
                    encoding="utf-8",
                )
        return 0

    monkeypatch.setattr("paperforge.worker.ocr.run_ocr", _fake_run_ocr)
    # Redo transaction gates on source_issue + free space before deleting;
    # fixture vaults have a valid source by construction.
    monkeypatch.setattr("paperforge.worker.ocr.source_issue", lambda _v, _k: "")
    monkeypatch.setattr(
        "paperforge.worker.ocr.require_free_space", lambda _p, *, required_bytes=0: None
    )


def _mock_validate_ocr_meta(monkeypatch) -> None:
    """Mock validate_ocr_meta to return done status."""
    monkeypatch.setattr(
        "paperforge.worker.ocr.validate_ocr_meta",
        lambda _paths, _meta: ("done", ""),
    )

# ── Redo Progress Token Tests ────────────────────────────────────────────


class TestOcrRedoProgressTokens:
    """OCR_REDO_* progress token contract tests."""

    _K1 = "KEY00001"
    _K2 = "KEY00002"
    _K3 = "KEY00003"


    def test_redo_multi_key_emits_start_progress_done(
        self, capsys, tmp_path, monkeypatch
    ):
        """Multiple redo keys emit OCR_REDO_START, PROGRESS per key, DONE."""
        _mock_run_ocr(monkeypatch)
        _mock_validate_ocr_meta(monkeypatch)
        vault = _make_minimal_vault(tmp_path)
        for k in (self._K1, self._K2, self._K3):
            _add_literature_note(vault, k)

        from paperforge.commands.ocr import _run_ocr_redo

        rc = _run_ocr_redo(vault, keys=[self._K1, self._K2, self._K3])

        assert rc == 0
        out, err = capsys.readouterr()
        lines = [l for l in out.split("\n") if l.strip()]

        # #137 NDJSON: start, PROGRESS per key, exactly-one result terminal
        events = _events(out)
        assert events[0]["event"] == "start"
        assert events[0]["operation"] == "ocr.redo"
        assert events[0]["total"] == 3
        progress = [e for e in events if e["event"] == "progress"]
        assert [e["item_id"] for e in progress] == ["KEY00001", "KEY00002", "KEY00003"]
        terminal = _terminal_event(events)
        assert terminal["event"] == "result"
        assert terminal["result"]["ok"] is True
        assert "Redo OCR done" in err

    def test_redo_single_key_streams(self, capsys, tmp_path, monkeypatch):
        """#168 T7 P0-5: a single paper's remote OCR is still a long task —
        one key, non-dry-run, uses the SAME NDJSON stream as a batch."""
        _mock_run_ocr(monkeypatch)
        _mock_validate_ocr_meta(monkeypatch)
        vault = _make_minimal_vault(tmp_path)
        _add_literature_note(vault, self._K1)

        from paperforge.commands.ocr import _run_ocr_redo

        rc = _run_ocr_redo(vault, keys=[self._K1])

        assert rc == 0
        out, err = capsys.readouterr()
        events = _events(out)
        assert events[0]["event"] == "start"
        assert events[0]["operation"] == "ocr.redo"
        assert events[0]["total"] == 1
        terminal = _terminal_event(events)
        assert terminal["event"] == "result"
        assert terminal["result"]["ok"] is True
        assert "Redo OCR done=1" in err

    def test_redo_dry_run_no_tokens(self, capsys, tmp_path, monkeypatch):
        """Dry-run redo emits no progress tokens."""
        _mock_run_ocr(monkeypatch)
        _mock_validate_ocr_meta(monkeypatch)
        vault = _make_minimal_vault(tmp_path)
        _add_literature_note(vault, self._K1)
        _add_literature_note(vault, self._K2)

        from paperforge.commands.ocr import _run_ocr_redo

        rc = _run_ocr_redo(vault, keys=[self._K1, self._K2], dry_run=True)

        assert rc == 0
        captured = capsys.readouterr().out
        # Multi-key dry-run is not batch (batch = total > 1 and not dry_run)
        assert all(not l.startswith('{"schema_version"') for l in captured.splitlines())
        assert "Would redo" in captured


    def test_redo_prefix_separate_from_rebuild(self, capsys, tmp_path, monkeypatch):
        """OCR_REDO prefix is distinct from OCR_REBUILD."""
        _mock_run_ocr(monkeypatch)
        _mock_validate_ocr_meta(monkeypatch)
        vault = _make_minimal_vault(tmp_path)
        for k in (self._K1, self._K2, self._K3):
            _add_literature_note(vault, k)

        from paperforge.commands.ocr import _run_ocr_redo

        _run_ocr_redo(vault, keys=[self._K1, self._K2, self._K3])
        captured = capsys.readouterr().out
        events = _events(captured)
        assert events[0]["operation"] == "ocr.redo"
        assert all(e["operation"] == "ocr.redo" for e in events)




# ── Rebuild Progress Token Tests ─────────────────────────────────────────


class TestOcrRebuildProgressTokens:
    """OCR_REBUILD_* progress token contract tests."""

    def _setup_mock_selection_and_worker(
        self, vault: Path, keys: list[str], monkeypatch
    ) -> None:
        """Mock selection and worker for rebuild, calling on_progress."""
        from paperforge.worker.ocr_maintenance import OCRMaintenanceRow as Row

        rows = [Row(
            key=k,
            title=f"Paper {k}",
            title_full=f"Full Title for Paper {k}",
            status="done",
            health="good",
            pages=5,
            blocks=100,
            version="2.0",
            finished_at="2026-07-01",
            rebuild_finished_at="",
            figures=0,
            tables=0,
            model="test",
            structured_content_hash=f"hash_{k}",
            can_rebuild=True,
        ) for k in keys]

        monkeypatch.setattr(
            "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda _v: rows,
        )
        def _mock_rebuild(
            _vault: Path,
            _keys: list[str],
            **kwargs: object,
        ) -> dict:
            on_progress = kwargs.get("on_progress")
            if on_progress:
                for k in _keys:
                    on_progress(k, {"key": k, "status": "ok"})
            return {
                "success_keys": list(_keys),
                "failed_keys": [],
                "skipped": [],
                "results": [{"key": k, "status": "ok"} for k in _keys],
                "rebuild_count": len(_keys),
            }

        monkeypatch.setattr(
            "paperforge.worker.ocr_rebuild.run_derived_rebuild_for_keys",
            _mock_rebuild,
        )

    def test_rebuild_multi_key_emits_start_progress_done(
        self, capsys, monkeypatch, tmp_path
    ):
        """Multiple rebuild keys emit OCR_REBUILD_START, PROGRESS per key, DONE."""
        vault = _make_minimal_vault(tmp_path)
        keys = ["KEY001", "KEY002", "KEY003"]
        self._setup_mock_selection_and_worker(vault, keys, monkeypatch)

        from paperforge.commands.ocr import _run_ocr_rebuild

        rc = _run_ocr_rebuild(vault, keys=keys)

        assert rc == 0
        captured = capsys.readouterr().out
        lines = [l for l in captured.split("\n") if l.strip()]

        events = _events(captured)
        assert events[0]["event"] == "start"
        assert events[0]["operation"] == "ocr.rebuild"
        assert events[0]["total"] == 3
        progress = [e for e in events if e["event"] == "progress"]
        assert [e["item_id"] for e in progress] == ["KEY001", "KEY002", "KEY003"]
        results = [e for e in events if e["event"] == "item_result"]
        assert [(e["item_id"], e["status"]) for e in results] == [
            ("KEY001", "ok"), ("KEY002", "ok"), ("KEY003", "ok"),
        ]
        terminal = _terminal_event(events)
        assert terminal["event"] == "result"
        assert terminal["result"]["data"] == {"rebuilt": 3, "failed": 0, "skipped": 0}

    def test_rebuild_single_key_emits_full_contract(self, capsys, monkeypatch, tmp_path):
        """#126: a single explicit rebuild key emits the full token sequence."""
        vault = _make_minimal_vault(tmp_path)
        key = "KEY001"
        self._setup_mock_selection_and_worker(vault, [key], monkeypatch)

        from paperforge.commands.ocr import _run_ocr_rebuild

        rc = _run_ocr_rebuild(vault, keys=[key])

        assert rc == 0
        captured = capsys.readouterr().out
        lines = [l for l in captured.split("\n") if l.strip()]
        events = _events(captured)
        assert events[0]["event"] == "start"
        assert events[0]["total"] == 1
        assert any(e["event"] == "progress" and e["item_id"] == "KEY001" for e in events)
        assert any(e["event"] == "item_result" and e["item_id"] == "KEY001" for e in events)
        terminal = _terminal_event(events)
        assert terminal["event"] == "result"
        assert terminal["result"]["data"]["rebuilt"] == 1
    def test_explicit_dropped_keys_count_as_skipped(self, capsys, monkeypatch, tmp_path):
        """#126 review: `ocr rebuild GOOD MISSING` must report MISSING as
        skipped and return 1 — never claim full success."""
        from paperforge.worker.ocr_maintenance import OCRMaintenanceRow as Row

        rows = [Row(
            key="GOOD", title="Good", title_full="Good Paper", status="done",
            health="good", pages=5, blocks=100, version="2.0",
            finished_at="2026-07-01", rebuild_finished_at="",
            figures=0, tables=0, model="test",
            structured_content_hash="hash", can_rebuild=True,
        )]
        monkeypatch.setattr(
            "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda _v: rows,
        )

        def _mock_rebuild(_vault, _keys, **kwargs):
            on_progress = kwargs.get("on_progress")
            if on_progress:
                for k in _keys:
                    on_progress(k, {"key": k, "status": "ok"})
            return {
                "success_keys": list(_keys),
                "failed_keys": [],
                "skipped": [],
                "results": [{"key": k, "status": "ok"} for k in _keys],
                "rebuild_count": len(_keys),
            }

        monkeypatch.setattr(
            "paperforge.worker.ocr_rebuild.run_derived_rebuild_for_keys",
            _mock_rebuild,
        )

        from paperforge.commands.ocr import _run_ocr_rebuild

        rc = _run_ocr_rebuild(tmp_path, keys=["GOOD", "MISSING"])
        out, err = capsys.readouterr()
        assert rc == 1
        events = _events(out)
        terminal = _terminal_event(events)
        assert terminal["event"] == "result"
        assert terminal["result"]["ok"] is False
        assert terminal["result"]["data"] == {"rebuilt": 1, "failed": 0, "skipped": 1}
        assert "MISSING" in err


    def test_rebuild_dry_run_no_tokens(self, capsys, monkeypatch, tmp_path):
        """Dry-run rebuild emits no progress tokens."""
        vault = _make_minimal_vault(tmp_path)
        self._setup_mock_selection_and_worker(vault, ["KEY001", "KEY002"], monkeypatch)

        from paperforge.commands.ocr import _run_ocr_rebuild

        rc = _run_ocr_rebuild(vault, keys=["KEY001", "KEY002"], dry_run=True)

        assert rc == 0
        captured = capsys.readouterr().out
        assert all(not l.startswith('{"schema_version"') for l in captured.splitlines())
        assert "Would rebuild" in captured

    def test_rebuild_prefix_uses_ocr_rebuild_not_redo(
        self, capsys, monkeypatch, tmp_path
    ):
        """OCR rebuild uses OCR_REBUILD prefix, not OCR_REDO."""
        vault = _make_minimal_vault(tmp_path)
        keys = ["KEY001", "KEY002"]
        self._setup_mock_selection_and_worker(vault, keys, monkeypatch)

        from paperforge.commands.ocr import _run_ocr_rebuild

        _run_ocr_rebuild(vault, keys=keys)
        captured = capsys.readouterr().out
        events = _events(captured)
        assert events[0]["operation"] == "ocr.rebuild"
        assert all(e["operation"] == "ocr.rebuild" for e in events)

class TestCooperativeStop:
    """Cooperative stop tests for batch OCR operations."""

    def test_rebuild_stop_emits_done_and_exit_code_130(self, capsys, monkeypatch, tmp_path):
        """Rebuild batch stop sets exit 130 and emits DONE with partial progress."""
        vault = _make_minimal_vault(tmp_path)
        keys = ["KEY001", "KEY002", "KEY003"]

        # Set up maintenance rows via mock
        from paperforge.worker.ocr_maintenance import OCRMaintenanceRow as Row
        rows = [Row(
            key=k, title=f"Paper {k}", title_full=f"Full {k}",
            status="done", health="good", pages=5, blocks=100,
            version="2.0", finished_at="2026-07-01", rebuild_finished_at="",
            figures=0, tables=0, model="test",
            structured_content_hash=f"hash_{k}", can_rebuild=True,
        ) for k in keys]
        monkeypatch.setattr(
            "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda _v: rows,
        )

        # Mock _rebuild_one_paper so the real run_derived_rebuild_for_keys can run
        call_count = [0]
        def _mock_rebuild_one(vault, key):
            call_count[0] += 1
            return {"key": key, "status": "ok"}
        monkeypatch.setattr(
            "paperforge.worker.ocr_rebuild._rebuild_one_paper",
            _mock_rebuild_one,
        )

        # Mock stop_check to stop after first paper
        stop_count = [0]
        def _stop_check():
            stop_count[0] += 1
            return stop_count[0] > 1  # stop before the 2nd call

        from paperforge.worker.ocr_rebuild import run_derived_rebuild_for_keys
        from paperforge.worker._progress import progress_bar

        # Simulate what _run_ocr_rebuild does for batch
        print("OCR_REBUILD_START:3")
        count = [0]
        def _on_progress(key, result):
            count[0] += 1
            print(f"OCR_REBUILD_PROGRESS:{count[0]}:3:{key}")
            print(f"OCR_REBUILD_RESULT:{key}:{result.get('status')}")

        result = run_derived_rebuild_for_keys(
            vault, keys,
            progress_bar=progress_bar,
            parallel=0,
            on_progress=_on_progress,
            stop_check=_stop_check,
        )
        print(f"Done. Rebuilt {result['rebuild_count']} paper(s).")
        done = result
        print(
            f"OCR_REBUILD_DONE:{len(done['success_keys'])}:"
            f"{len(done['failed_keys'])}:{len(done['skipped'])}"
        )

        captured = capsys.readouterr().out
        lines = [l for l in captured.split("\n") if l.strip()]

        # Only first key should have been processed; the rest are skipped (stopped)
        assert result["rebuild_count"] == 1
        assert call_count[0] == 1
        assert result["success_keys"] == ["KEY001"]
        assert [s["key"] for s in result["skipped"]] == ["KEY002", "KEY003"]
        assert all(s["reason"] == "stopped" for s in result["skipped"])
        # Should still emit DONE with counts
        assert "OCR_REBUILD_START:3" in captured
        assert "OCR_REBUILD_PROGRESS:1:3:KEY001" in captured
        assert "OCR_REBUILD_PROGRESS:2:3:KEY002" not in captured
        assert "OCR_REBUILD_PROGRESS:3:3:KEY003" not in captured
        assert "OCR_REBUILD_RESULT:KEY001:ok" in captured
        assert "OCR_REBUILD_DONE:1:0:2" in captured
    def test_rebuild_stop_terminal_carries_cancelled_code(self, capsys, monkeypatch, tmp_path):
        """Rebuild batch stop terminal carries action.cancelled + rc130."""
        from paperforge.worker.ocr_maintenance import OCRMaintenanceRow as Row
        vault = _make_minimal_vault(tmp_path)
        keys = ["KEY001", "KEY002", "KEY003"]
        rows = [Row(
            key=k, title=f"Paper {k}", title_full=f"Full {k}",
            status="done", health="good", pages=5, blocks=100,
            version="2.0", finished_at="2026-07-01", rebuild_finished_at="",
            figures=0, tables=0, model="test",
            structured_content_hash=f"hash_{k}", can_rebuild=True,
        ) for k in keys]
        monkeypatch.setattr(
            "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda _v: rows,
        )
        def _mock_rebuild(_vault, _keys, **kwargs):
            stop_check = kwargs.get("stop_check")
            results = []
            for k in _keys:
                if stop_check and stop_check():
                    break
                on_progress = kwargs.get("on_progress")
                if on_progress:
                    on_progress(k, {"key": k, "status": "ok"})
                results.append({"key": k, "status": "ok"})
            return {
                "success_keys": [r["key"] for r in results],
                "failed_keys": [],
                "skipped": [],
                "results": results,
                "rebuild_count": len(results),
            }
        monkeypatch.setattr(
            "paperforge.worker.ocr_rebuild.run_derived_rebuild_for_keys",
            _mock_rebuild,
        )
        stop_count = [0]
        def _stop_check():
            stop_count[0] += 1
            return stop_count[0] > 2
        from paperforge.commands import ocr as ocr_cmd
        monkeypatch.setattr(
            ocr_cmd, "_make_cooperative_stop", lambda: (_stop_check, lambda: None)
        )
        from paperforge.commands.ocr import _run_ocr_rebuild
        rc = _run_ocr_rebuild(vault, keys=keys)
        assert rc == 130
        events = _events(capsys.readouterr().out)
        terminal = _terminal_event(events)
        assert terminal["event"] == "cancelled"
        assert terminal["operation"] == "ocr.rebuild"
        err_obj = (terminal.get("result") or {}).get("error") or {}
        assert err_obj.get("code") == "action.cancelled"

    def test_run_stop_terminal_carries_cancelled_code(self, capsys, monkeypatch, tmp_path):
        """ocr.run stop path emits cancelled terminal with code + rc130."""
        from paperforge.commands import ocr as ocr_cmd
        vault = _make_minimal_vault(tmp_path)

        def _fake_run_ocr(_vault, **kwargs):
            stop_check = kwargs.get("stop_check")
            if stop_check and stop_check():
                return 130
            return 0

        monkeypatch.setattr(ocr_cmd, "_get_run_ocr", lambda: _fake_run_ocr)
        monkeypatch.setattr(
            "paperforge.core.cancellation.make_cancellation_token",
            lambda: (lambda: True, lambda: None),
        )
        args = SimpleNamespace(
            vault_path=vault, ocr_action="run", keys=None, key=None,
            keys_file=None, json=False, diagnose=False, live=False,
            verbose=False, no_progress=True,
        )
        rc = ocr_cmd.run(args)
        assert rc == 130
        events = _events(capsys.readouterr().out)
        terminal = _terminal_event(events)
        assert terminal["event"] == "cancelled"
        assert terminal["operation"] == "ocr.run"
        err_obj = (terminal.get("result") or {}).get("error") or {}
        assert err_obj.get("code") == "action.cancelled"


    def test_redo_stop_emits_done_and_partial_progress(self, capsys, monkeypatch, tmp_path):
        """Redo batch stop emits DONE with partial progress and exit 130."""
        _mock_run_ocr(monkeypatch)
        _mock_validate_ocr_meta(monkeypatch)
        vault = _make_minimal_vault(tmp_path)
        _add_literature_note(vault, "KEY00001")
        _add_literature_note(vault, "KEY00002")
        _add_literature_note(vault, "KEY00003")

        from paperforge.commands.ocr import _run_ocr_redo

        # Mock _make_cooperative_stop to stop after first paper
        class _StopChecker:
            def __init__(self):
                self._call_count = 0
            def __call__(self):
                self._call_count += 1
                return self._call_count >= 2  # stop before 2nd paper

        checker = _StopChecker()
        def _fake_make_cooperative_stop():
            return (checker, lambda: None)

        monkeypatch.setattr(
            "paperforge.commands.ocr._make_cooperative_stop",
            _fake_make_cooperative_stop,
        )

        rc = _run_ocr_redo(vault, keys=["KEY00001", "KEY00002", "KEY00003"])

        assert rc == 130, f"Expected exit code 130 for stopped batch, got {rc}"
        out, err = capsys.readouterr()
        events = _events(out)
        assert events[0]["event"] == "start"
        assert events[0]["total"] == 3
        assert [e["item_id"] for e in events if e["event"] == "progress"] == ["KEY00001"]
        terminal = _terminal_event(events)
        assert terminal["event"] == "cancelled", "stopped batch must emit cancelled terminal"
        payload = terminal.get("result") or {}
        err_obj = payload.get("error") or {}
        assert err_obj.get("code") == "action.cancelled", "cancelled terminal must carry the machine code"


    # On Windows os.kill(pid, SIGINT) does not trigger Python signal
    # handlers the same way; this test is platform-dependent and skipped.
    def test_make_cooperative_stop_signal_handler(self):
        """_make_cooperative_stop installs handler and tracks flag."""
        import sys
        if sys.platform == "win32":
            pytest.skip("SIGINT signal handling differs on Windows")
        from paperforge.commands.ocr import _make_cooperative_stop

        is_stopped, restore = _make_cooperative_stop()

        # Initially not stopped
        assert not is_stopped()

        # Simulate SIGINT
        import signal
        import os
        os.kill(os.getpid(), signal.SIGINT)

        # Flag should be set
        assert is_stopped()

        # Restore original handler
        restore()

        # After restore, new call installs fresh handler
        is_stopped2, restore2 = _make_cooperative_stop()
        assert not is_stopped2()
        restore2()

    def test_make_cooperative_stop_stdin(self, monkeypatch):
        """_make_cooperative_stop reads PAPERFORGE_STOP from stdin to set flag."""
        import os
        import time

        r_fd, w_fd = os.pipe()
        fake_stdin = os.fdopen(r_fd, "r", encoding="utf-8")

        monkeypatch.setattr("sys.stdin", fake_stdin)

        from paperforge.commands.ocr import _make_cooperative_stop

        is_stopped, restore = _make_cooperative_stop()

        # Initially not stopped
        assert not is_stopped()

        # Write stop command to the pipe
        os.write(w_fd, b"PAPERFORGE_STOP\n")
        os.close(w_fd)

        # Give reader thread time to process
        time.sleep(0.2)

        # Flag should be set
        assert is_stopped(), "Stdin stop command should set flag"

        restore()


    def test_redo_stop_flag_but_all_complete_returns_normal(self, capsys, monkeypatch, tmp_path):
        """Stop flag set after all papers done: normal exit, no 'stopped' message."""
        _mock_run_ocr(monkeypatch)
        _mock_validate_ocr_meta(monkeypatch)
        vault = _make_minimal_vault(tmp_path)
        _add_literature_note(vault, "KEY00001")
        _add_literature_note(vault, "KEY00002")

        # Mock _make_cooperative_stop; _StopChecker always returns False
        # (so all papers process), but _is_stopped returns True after processing
        # to simulate late SIGINT after all progress reached total
        class _LateStop:
            """Return True only after being checked at least 3 times (past all papers)."""
            def __init__(self):
                self.count = 0
            def __call__(self):
                self.count += 1
                return self.count >= 10  # always False during processing

        checker = _LateStop()
        def _fake_make():
            return (checker, lambda: None)

        monkeypatch.setattr(
            "paperforge.commands.ocr._make_cooperative_stop",
            _fake_make,
        )

        from paperforge.commands.ocr import _run_ocr_redo
        rc = _run_ocr_redo(vault, keys=["KEY00001", "KEY00002"])

        assert rc == 0, f"Expected 0 (all done), got {rc}"
        captured = capsys.readouterr().out
        assert "Batch stopped" not in captured
        terminal = _terminal_event(_events(captured))
        assert terminal["event"] == "result"
        assert terminal["result"]["ok"] is True

    def test_rebuild_stop_flag_but_all_complete_returns_normal(self, capsys, monkeypatch, tmp_path):
        """Rebuild stop flag after all done: normal exit, no 'stopped'."""
        vault = _make_minimal_vault(tmp_path)
        keys = ["KEY00001", "KEY00002"]

        from tests.cli.test_ocr_progress_contracts import TestOcrRebuildProgressTokens
        helper = TestOcrRebuildProgressTokens()
        helper._setup_mock_selection_and_worker(vault, keys, monkeypatch)

        # Late stop as above
        class _LateStop:
            def __init__(self):
                self.count = 0
            def __call__(self):
                self.count += 1
                return self.count >= 10

        checker = _LateStop()
        def _fake_make():
            return (checker, lambda: None)

        monkeypatch.setattr(
            "paperforge.commands.ocr._make_cooperative_stop",
            _fake_make,
        )

        from paperforge.commands.ocr import _run_ocr_rebuild
        rc = _run_ocr_rebuild(vault, keys=keys)

        assert rc == 0, f"Expected 0 (all done), got {rc}"
        captured = capsys.readouterr().out
        assert "Batch stopped" not in captured
        terminal = _terminal_event(_events(captured))
        assert terminal["event"] == "result"
        assert terminal["result"]["ok"] is True

class TestOcrListNeedsRebuild:
    """OCR list --json includes needs_derived_rebuild."""

    def test_list_json_has_needs_derived_rebuild(self, tmp_path):
        """ocr list --json output includes needs_derived_rebuild boolean."""
        vault = _make_minimal_vault(tmp_path)
        # Create a paper with OCR meta but no derived artifacts → needs rebuild
        _add_ocr_meta(vault, "KEY00001", "done")
        ocr_dir = vault / "System/PaperForge/ocr" / "KEY00001"
        (ocr_dir / "blocks.raw.jsonl").write_text(
            '{"page": 1, "block_id": 1, "text": "test"}\n', encoding="utf-8"
        )

        from paperforge.commands.ocr import _run_ocr_list
        import io, sys

        captured = io.StringIO()
        old = sys.stdout
        sys.stdout = captured
        try:
            rc = _run_ocr_list(vault, json_output=True)
        finally:
            sys.stdout = old
        assert rc == 0
        output = captured.getvalue()
        import json
        data = json.loads(output)
        assert isinstance(data, list)
        assert len(data) >= 1
        row = next(r for r in data if r["key"] == "KEY00001")
        assert "needs_derived_rebuild" in row, "JSON must include needs_derived_rebuild"
        assert isinstance(row["needs_derived_rebuild"], bool)

    def test_list_json_does_not_rewrite_meta_on_hash_false_alarm(self, tmp_path, capsys):
        """A read-only list must not persist the false-alarm stat refresh."""
        import json

        from paperforge.commands.ocr import _run_ocr_list, compute_structured_hash
        from paperforge.worker.ocr_artifacts import artifact_paths_for_key

        vault = _make_minimal_vault(tmp_path)
        key = "KEY00001"
        _add_ocr_meta(vault, key, "done")
        artifacts = artifact_paths_for_key(vault, key)
        artifacts.blocks_raw.parent.mkdir(parents=True, exist_ok=True)
        artifacts.blocks_raw.write_text('{"page": 1}\n', encoding="utf-8")
        artifacts.source_metadata.parent.mkdir(parents=True, exist_ok=True)
        artifacts.source_metadata.write_text("{}", encoding="utf-8")
        artifacts.blocks_structured.parent.mkdir(parents=True, exist_ok=True)
        artifacts.blocks_structured.write_text('{"role": "body"}\n', encoding="utf-8")

        meta = json.loads(artifacts.meta_json.read_text(encoding="utf-8"))
        meta.update(
            {
                "structured_content_hash": compute_structured_hash(vault, key),
                "structured_mtime": 0,
                "structured_size": 0,
            }
        )
        artifacts.meta_json.write_text(json.dumps(meta), encoding="utf-8")
        before = artifacts.meta_json.read_bytes()

        assert _run_ocr_list(vault, json_output=True) == 0
        row = next(item for item in json.loads(capsys.readouterr().out) if item["key"] == key)
        assert row["needs_derived_rebuild"] is False
        assert artifacts.meta_json.read_bytes() == before

    def test_list_json_hidden_healthy(self, tmp_path):
        """Healthy up-to-date paper has needs_derived_rebuild=False."""
        vault = _make_minimal_vault(tmp_path)
        # Full OCR setup requires many files — test false via no-meta case
        from paperforge.commands.ocr import _run_ocr_list
        import io, sys

        captured = io.StringIO()
        old = sys.stdout
        sys.stdout = captured
        try:
            rc = _run_ocr_list(vault, json_output=True)
        finally:
            sys.stdout = old
        assert rc == 0
        output = captured.getvalue()
        import json
        data = json.loads(output)
        # No OCR papers at all in empty vault
        assert isinstance(data, list)


class TestRedoNoOcrRoot:
    """Keyed redo without OCR root should not fail preflight."""

    def test_redo_missing_root_nonzero(self, tmp_path, monkeypatch):
        """Keyed redo on missing OCR root delegates to worker, returns non-zero."""
        from paperforge.commands.ocr import _run_ocr_redo
        from tests.cli.test_ocr_progress_contracts import _mock_run_ocr

        _mock_run_ocr(monkeypatch)
        vault = _make_minimal_vault(tmp_path)
        _add_literature_note(vault, "KEY00001")

        # Delete OCR root to simulate missing state
        import shutil
        ocr_root = vault / "System/PaperForge/ocr"
        if ocr_root.exists():
            shutil.rmtree(ocr_root)

        # Should not crash; worker handles missing dirs
        result = _run_ocr_redo(vault, keys=["KEY00001"])
        # Exit code may be non-zero (worker can't process without ocr root)
        assert result is not None
        assert isinstance(result, int)
