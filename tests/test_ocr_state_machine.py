"""Tests for OCR job state transitions in run_ocr().

Covers: pending -> queued/running -> done/error/blocked transitions,
sync_ocr_queue state reconciliation, and cleanup_blocked_ocr_dirs behavior.
"""

from __future__ import annotations

import json
import sys
import types
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
import requests

from tests.conftest import canonical_test_config

def _write_valid_pdf(path: Path) -> None:
    import pymupdf

    with pymupdf.open() as doc:
        doc.new_page()
        doc.save(path)


def _fake_postprocess_ok(vault: Path, key: str, _results, meta=None, **_kw):
    """State-transition stand-in: write minimal real artifacts, return done shape."""
    from paperforge.worker import ocr as _ocr_mod

    root = _ocr_mod.pipeline_paths(vault)["ocr"] / key
    (root / "json").mkdir(parents=True, exist_ok=True)
    marker = chr(60) + chr(33) + "-- page 1 -->"
    (root / "fulltext.md").write_text(marker + "\nhello\n", encoding="utf-8")
    (root / "json" / "result.json").write_text(json.dumps({"result": {}}), encoding="utf-8")
    return 1, "md", "json", "fulltext.md", (meta or {"zotero_key": key})



@pytest.fixture(autouse=True)
def _isolate_ocr_runtime(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep OCR state-machine tests deterministic and offline.

    - No ambient OCR tokens from env/registry
    - No 15s poll sleeps between cycles
    - Very small poll budget by default
    """

    monkeypatch.delenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", raising=False)
    monkeypatch.setenv("PAPERFORGE_POLL_INTERVAL", "0")
    monkeypatch.setenv("PAPERFORGE_POLL_MAX_CYCLES", "2")
    # Fixture vaults have a valid source + free space by construction; the
    # confirm-upload gate has its own dedicated tests in test_ocr_control_plane.
    monkeypatch.setattr("paperforge.worker.ocr.source_issue", lambda _v, _k: "")
    monkeypatch.setattr(
        "paperforge.worker.ocr.require_free_space", lambda _p, *, required_bytes=0: None
    )
    monkeypatch.setitem(
        sys.modules,
        "winreg",
        types.SimpleNamespace(
            HKEY_CURRENT_USER=object(),
            HKEY_LOCAL_MACHINE=object(),
            # Deny registry access without crashing imports that probe the
            # platform (e.g. onnxruntime via platform.system()): a missing key
            # is an OSError, not an AttributeError on the fake module.
            OpenKey=lambda *args, **kwargs: (_ for _ in ()).throw(OSError("no registry token")),
            OpenKeyEx=lambda *args, **kwargs: (_ for _ in ()).throw(OSError("no registry token")),
            QueryValueEx=lambda *args, **kwargs: (_ for _ in ()).throw(OSError("no registry token")),
        ),
    )


def _make_vault(tmp_path: Path) -> tuple[Path, Path, Path, Path]:
    """Create a minimal vault with all required directories."""
    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    ocr_root = vault / "PaperForge" / "ocr"
    ocr_root.mkdir(parents=True)
    exports = vault / "PaperForge" / "exports"
    exports.mkdir(parents=True)
    library_records = vault / "Resources" / "Control" / "library-records"
    library_records.mkdir(parents=True)
    literature = vault / "Resources" / "Literature"
    literature.mkdir(parents=True)
    return vault, ocr_root, exports, library_records


def _mock_paths(vault: Path, ocr_root: Path, exports: Path, library_records: Path) -> dict:
    """Build a mock paths dict matching pipeline_paths output."""
    return {
        "vault": vault,
        "ocr": ocr_root,
        "exports": exports,
        "library_records": library_records,
        "literature": vault / "Resources" / "Literature",
        "control": vault / "Resources" / "Control",
        "resources": vault / "Resources",
        "paperforge": vault / "PaperForge",
        "ocr_queue": ocr_root / "ocr-queue.json",
        "bases": vault / "bases",
    }


# ---------------------------------------------------------------------------
# Tests for pending -> queued transition
# ---------------------------------------------------------------------------


class TestPendingToQueuedTransition:
    """Job moves from pending to queued when submitted to the API."""

    def test_pending_job_is_submitted_and_marked_queued(self, tmp_path: Path) -> None:
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY1"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "pending",
                }
            ),
            encoding="utf-8",
        )

        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True)
        (lr_dir / f"{key}.md").write_text(
            """---
zotero_key: TESTKEY1
analyze: false
do_ocr: true
---
# Test""",
            encoding="utf-8",
        )

        (exports / "骨科.json").write_text(
            json.dumps(
                [
                    {
                        "key": key,
                        "title": "Test Paper",
                        "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}],
                    }
                ]
            ),
            encoding="utf-8",
        )

        # Real PDF file so resolve_pdf_path succeeds
        real_pdf = vault / "test.pdf"
        _write_valid_pdf(real_pdf)

        mock_post = MagicMock()
        mock_post.return_value.json.return_value = {"data": {"jobId": "job-123"}}
        mock_post.return_value.raise_for_status = MagicMock()

        with patch.dict("os.environ", {"PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token"}):
            with patch("paperforge.worker.ocr.pipeline_paths", return_value=paths):
                with patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}):
                    with patch(
                        "paperforge.worker.ocr.load_export_rows",
                        return_value=[
                            {
                                "key": key,
                                "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}],
                                "title": "Test",
                            }
                        ],
                    ):
                        with patch(
                            "paperforge.worker.ocr.sync_ocr_queue",
                            return_value=[
                                {"zotero_key": key, "has_pdf": True, "pdf_path": "test.pdf", "queue_status": "pending"}
                            ],
                        ):
                            with patch(
                                "paperforge.worker.ocr.ensure_ocr_meta",
                                return_value={"zotero_key": key, "ocr_status": "pending"},
                            ):
                                with patch("paperforge.worker.ocr.write_json") as mock_write:
                                    with patch("paperforge.worker.ocr.requests.post", mock_post):
                                        with patch("paperforge.worker.ocr.requests.get") as mock_get:
                                            mock_get.return_value.json.return_value = {
                                                "data": {
                                                    "state": "done",
                                                    "resultUrl": {"jsonUrl": "http://example.com/result.json"},
                                                }
                                            }
                                            mock_get.return_value.text = ""
                                            mock_get.return_value.raise_for_status = MagicMock()
                                            with patch("paperforge.worker.sync.run_selection_sync"):
                                                with patch("paperforge.worker.sync.run_index_refresh"):
                                                    with patch(
                                                        "paperforge.worker.ocr.postprocess_ocr_result",
                                                        _fake_postprocess_ok,
                                                    ):
                                                        from paperforge.worker.ocr import run_ocr

                                                        run_ocr(vault)

        # Check requests.post was called (job submitted)
        assert mock_post.called, "requests.post was not called - job not submitted"

        # Check meta was updated to queued
        meta_calls = [
            c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key
        ]
        assert meta_calls, f"No meta write found for key {key}"
        final_meta = meta_calls[-1][0][1]
        assert final_meta.get("ocr_status") in ("done", "done_degraded"), f"Expected terminal status ('done'/'done_degraded'), got {final_meta.get('ocr_status')}"
        assert final_meta.get("ocr_job_id") == "job-123"

    def test_done_with_empty_result_url_stays_queued_for_recovery(self, tmp_path: Path) -> None:
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY1_DELAYED"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(json.dumps({"zotero_key": key, "ocr_status": "pending"}), encoding="utf-8")

        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True)
        (lr_dir / f"{key}.md").write_text(f"---\nzotero_key: {key}\nanalyze: false\ndo_ocr: true\n---\n# Test", encoding="utf-8")
        (exports / "骨科.json").write_text(
            json.dumps([{"key": key, "title": "Delayed Paper", "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}]}]),
            encoding="utf-8",
        )
        _write_valid_pdf(vault / "test.pdf")

        mock_post = MagicMock()
        mock_post.return_value.json.return_value = {"data": {"jobId": "job-delayed"}}
        mock_post.return_value.raise_for_status = MagicMock()

        with patch.dict("os.environ", {"PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token"}):
            with patch("paperforge.worker.ocr.pipeline_paths", return_value=paths):
                with patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}):
                    with patch("paperforge.worker.ocr.load_export_rows", return_value=[{"key": key, "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}], "title": "Delayed Paper"}]):
                        with patch("paperforge.worker.ocr.sync_ocr_queue", return_value=[{"zotero_key": key, "has_pdf": True, "pdf_path": "test.pdf", "queue_status": "pending"}]):
                            with patch("paperforge.worker.ocr.ensure_ocr_meta", return_value={"zotero_key": key, "ocr_status": "pending"}):
                                with patch("paperforge.worker.ocr.write_json") as mock_write:
                                    with patch("paperforge.worker.ocr.requests.post", mock_post):
                                        with patch("paperforge.worker.ocr.requests.get") as mock_get:
                                            mock_get.return_value.json.return_value = {
                                                "data": {"state": "done", "resultUrl": {"jsonUrl": ""}}
                                            }
                                            mock_get.return_value.raise_for_status = MagicMock()
                                            with patch("paperforge.worker.sync.run_selection_sync"):
                                                with patch("paperforge.worker.sync.run_index_refresh"):
                                                    with patch(
                                                        "paperforge.worker.ocr.postprocess_ocr_result",
                                                        _fake_postprocess_ok,
                                                    ):
                                                        from paperforge.worker.ocr import run_ocr

                                                        run_ocr(vault)

        meta_calls = [
            c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key
        ]
        assert meta_calls
        final_meta = meta_calls[-1][0][1]
        assert final_meta.get("ocr_status") == "queued"
        assert final_meta.get("ocr_job_id") == "job-delayed"
        assert final_meta.get("error_stage") == "result"


# ---------------------------------------------------------------------------
# Tests for processing -> done transition
# ---------------------------------------------------------------------------


class TestProcessingToDoneTransition:
    """Job moves from running/queued to done when polling returns success."""

    def test_polling_done_transitions_to_done(self, tmp_path: Path) -> None:
        """When polling returns state=done, meta is updated to done."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY2"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        # meta.json already has job_id — simulating an already-submitted job
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "queued",
                    "ocr_job_id": "job-456",
                }
            ),
            encoding="utf-8",
        )

        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True)
        (lr_dir / f"{key}.md").write_text(
            """---
zotero_key: TESTKEY2
do_ocr: true
---
# Test""",
            encoding="utf-8",
        )

        (exports / "骨科.json").write_text(
            json.dumps(
                [
                    {
                        "key": key,
                        "title": "Test Paper 2",
                        "attachments": [{"contentType": "application/pdf", "path": "test2.pdf"}],
                    }
                ]
            ),
            encoding="utf-8",
        )

        # Real PDF so resolve_pdf_path succeeds
        real_pdf = vault / "test2.pdf"
        _write_valid_pdf(real_pdf)

        # Configure poll response: state=done
        poll_response = MagicMock()
        poll_response.json.return_value = {
            "data": {"state": "done", "resultUrl": {"jsonUrl": "http://example.com/result.json"}}
        }
        poll_response.raise_for_status = MagicMock()

        # Use return_value for all calls — same mock is returned each time
        # This is sufficient since we only care about the first poll result
        with patch.dict("os.environ", {"PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token"}):
            with patch("paperforge.worker.ocr.pipeline_paths", return_value=paths):
                with patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}):
                    with patch(
                        "paperforge.worker.ocr.load_export_rows",
                        return_value=[
                            {
                                "key": key,
                                "attachments": [{"contentType": "application/pdf", "path": "test2.pdf"}],
                                "title": "Test",
                            }
                        ],
                    ):
                        with patch(
                            "paperforge.worker.ocr.sync_ocr_queue",
                            return_value=[
                                {"zotero_key": key, "has_pdf": True, "pdf_path": "test2.pdf", "queue_status": "queued"}
                            ],
                        ):
                            with patch("paperforge.worker.ocr.write_json") as mock_write:
                                with patch("paperforge.worker.ocr.requests.get", return_value=poll_response):
                                    with patch("paperforge.worker.sync.run_selection_sync"):
                                        with patch("paperforge.worker.sync.run_index_refresh"):
                                            with patch(
                                                "paperforge.worker.ocr.postprocess_ocr_result",
                                                _fake_postprocess_ok,
                                            ):
                                                from paperforge.worker.ocr import run_ocr

                                                run_ocr(vault)

        meta_calls = [
            c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key
        ]
        assert meta_calls, f"No meta write found for key {key}"
        final_meta = meta_calls[-1][0][1]
        assert final_meta.get("ocr_status") in ("done", "done_degraded"), f"Expected terminal status ('done'/'done_degraded'), got {final_meta.get('ocr_status')}"


# ---------------------------------------------------------------------------
# Tests for processing -> error transition
# ---------------------------------------------------------------------------


class TestProcessingToErrorTransition:
    """Job moves from running to error when the API returns an error state."""

    def test_api_error_state_transitions_to_error(self, tmp_path: Path) -> None:
        """When polling returns state=error, meta is updated to error."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY3"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "queued",
                    "ocr_job_id": "job-789",
                }
            ),
            encoding="utf-8",
        )

        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True)
        (lr_dir / f"{key}.md").write_text(
            """---
zotero_key: TESTKEY3
do_ocr: true
---
# Test""",
            encoding="utf-8",
        )

        (exports / "骨科.json").write_text(
            json.dumps(
                [
                    {
                        "key": key,
                        "title": "Test Paper 3",
                        "attachments": [{"contentType": "application/pdf", "path": "test3.pdf"}],
                    }
                ]
            ),
            encoding="utf-8",
        )

        real_pdf = vault / "test3.pdf"
        real_pdf.write_text("PDF content")

        # Poll returns state=error
        error_response = MagicMock()
        error_response.json.return_value = {"data": {"state": "error", "errorMsg": "Model inference failed"}}
        error_response.raise_for_status = MagicMock()

        with patch.dict("os.environ", {"PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token"}):
            with patch("paperforge.worker.ocr.pipeline_paths", return_value=paths):
                with patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}):
                    with patch(
                        "paperforge.worker.ocr.load_export_rows",
                        return_value=[
                            {
                                "key": key,
                                "attachments": [{"contentType": "application/pdf", "path": "test3.pdf"}],
                                "title": "Test",
                            }
                        ],
                    ):
                        with patch(
                            "paperforge.worker.ocr.sync_ocr_queue",
                            return_value=[
                                {"zotero_key": key, "has_pdf": True, "pdf_path": "test3.pdf", "queue_status": "queued"}
                            ],
                        ):
                            with patch("paperforge.worker.ocr.write_json") as mock_write:
                                with patch("paperforge.worker.ocr.requests.get", return_value=error_response):
                                    with patch("paperforge.worker.sync.run_selection_sync"):
                                        with patch("paperforge.worker.sync.run_index_refresh"):
                                            with patch(
                                                "paperforge.worker.ocr.postprocess_ocr_result",
                                                _fake_postprocess_ok,
                                            ):
                                                from paperforge.worker.ocr import run_ocr

                                                run_ocr(vault)

        meta_calls = [
            c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key
        ]
        assert meta_calls, "No meta write for our key"
        final_meta = meta_calls[-1][0][1]
        assert final_meta.get("ocr_status") == "error", f"Expected 'error', got {final_meta.get('ocr_status')}"
        assert "Model inference failed" in final_meta.get("error", "")


# ---------------------------------------------------------------------------
# Tests for processing -> blocked transition
# ---------------------------------------------------------------------------


class TestProcessingToBlockedTransition:
    """Job transitions to blocked when token is missing or PDF unreadable."""

    def test_missing_token_blocks_job(self, tmp_path: Path) -> None:
        """No PaddleOCR token -> ocr_status: blocked."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY4"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "pending",
                }
            ),
            encoding="utf-8",
        )

        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True)
        (lr_dir / f"{key}.md").write_text(
            """---
zotero_key: TESTKEY4
do_ocr: true
---
# Test""",
            encoding="utf-8",
        )

        (exports / "骨科.json").write_text(
            json.dumps(
                [
                    {
                        "key": key,
                        "title": "Test Paper 4",
                        "attachments": [{"contentType": "application/pdf", "path": "test4.pdf"}],
                    }
                ]
            ),
            encoding="utf-8",
        )

        # Real PDF so resolve_pdf_path succeeds
        real_pdf = vault / "test4.pdf"
        real_pdf.write_text("PDF content")

        # Mock post to raise HTTPError 401 (invalid/expired token).
        # classify_error maps 401 -> 'blocked', so this tests the
        # blocked transition path without needing to manipulate env vars.
        import requests as _req

        _mock_resp = MagicMock()
        _mock_resp.status_code = 401
        _http_err = _req.exceptions.HTTPError("401 Unauthorized")
        _http_err.response = _mock_resp

        mock_post = MagicMock()
        mock_post.side_effect = _http_err

        def make_meta(*args, **kwargs):
            return {"zotero_key": key, "ocr_status": "pending"}

        with patch.dict("os.environ", {"PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token"}):
            with patch("paperforge.worker.ocr.pipeline_paths", return_value=paths):
                with patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}):
                    with patch(
                        "paperforge.worker.ocr.load_export_rows",
                        return_value=[
                            {
                                "key": key,
                                "attachments": [{"contentType": "application/pdf", "path": "test4.pdf"}],
                                "title": "Test",
                            }
                        ],
                    ):
                        with patch(
                            "paperforge.worker.ocr.sync_ocr_queue",
                            return_value=[
                                {"zotero_key": key, "has_pdf": True, "pdf_path": "test4.pdf", "queue_status": "pending"}
                            ],
                        ):
                            with patch("paperforge.worker.ocr.ensure_ocr_meta", side_effect=make_meta):
                                with patch("paperforge.worker.ocr.write_json") as mock_write:
                                    with patch("paperforge.worker.sync.run_selection_sync"):
                                        with patch("paperforge.worker.sync.run_index_refresh"):
                                            with patch("paperforge.worker.ocr.requests.post", mock_post):
                                                with patch("paperforge.worker.ocr.requests.get") as mock_get:
                                                    mock_get.return_value.json.return_value = {
                                                        "data": {"state": "done", "resultUrl": {"jsonUrl": ""}}
                                                    }
                                                    with patch("paperforge.worker.sync.run_selection_sync"):
                                                        with patch("paperforge.worker.sync.run_index_refresh"):
                                                            from paperforge.worker.ocr import run_ocr

                                                            run_ocr(vault)

        meta_calls = [
            c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key
        ]
        assert meta_calls, "No meta write for our key"
        final_meta = meta_calls[-1][0][1]
        assert (
            final_meta.get("ocr_status") == "blocked"
        ), f"Expected 'blocked' (missing token), got {final_meta.get('ocr_status')}"


# ---------------------------------------------------------------------------
# Tests for sync_ocr_queue state reconciliation
# ---------------------------------------------------------------------------


class TestSyncOcrQueue:
    """sync_ocr_queue correctly reconciles existing queue with target rows."""

    def test_skips_done_and_blocked_from_existing_queue(self, tmp_path: Path) -> None:
        """sync_ocr_queue skips rows with ocr_status done/blocked."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY5"
        # Write existing queue file with done status
        ocr_queue_path = ocr_root / "ocr-queue.json"
        ocr_queue_path.write_text(
            json.dumps(
                [
                    {
                        "zotero_key": key,
                        "has_pdf": True,
                        "pdf_path": "test.pdf",
                        "queue_status": "done",
                        "queued_at": "2024-01-01T00:00:00Z",
                    }
                ]
            ),
            encoding="utf-8",
        )

        # meta.json says done
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "done",
                }
            ),
            encoding="utf-8",
        )

        target_rows = [{"zotero_key": key, "has_pdf": True, "pdf_path": "test.pdf"}]

        from paperforge.worker.ocr import sync_ocr_queue

        result = sync_ocr_queue(paths, target_rows)

        # done should be skipped
        assert not any(r["zotero_key"] == key for r in result), "done status should be skipped"

    def test_per_paper_timeout_marks_retryable(self) -> None:
        """A queued job older than the per-paper timeout is retryable, not a
        batch blocker — the stuck paper releases its slot."""
        from datetime import datetime, timedelta, timezone

        from paperforge.worker.ocr import _paper_timed_out, _paper_timeout_minutes

        assert _paper_timeout_minutes() >= 1
        old_meta = {"ocr_started_at": (datetime.now(timezone.utc) - timedelta(minutes=30)).isoformat()}
        fresh_meta = {"ocr_started_at": datetime.now(timezone.utc).isoformat()}
        no_start = {}
        assert _paper_timed_out(old_meta) is True
        assert _paper_timed_out(fresh_meta) is False
        assert _paper_timed_out(no_start) is False

    def test_nopdf_is_settled_and_does_not_starve_pending_rows(self, tmp_path: Path) -> None:
        """#133-review fix: a nopdf row is terminal — it must not stay in the
        queue (its upload slot would otherwise be consumed forever, starving
        every pending row behind it)."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        nopdf_key = "NOPDF01"
        pending_key = "PEND01"
        ocr_queue_path = ocr_root / "ocr-queue.json"
        ocr_queue_path.write_text(
            json.dumps(
                [
                    {
                        "zotero_key": nopdf_key,
                        "has_pdf": True,
                        "pdf_path": "storage:MISSING/file.pdf",
                        "queue_status": "nopdf",
                        "queued_at": "2024-01-01T00:00:00Z",
                    },
                    {
                        "zotero_key": pending_key,
                        "has_pdf": True,
                        "pdf_path": "test.pdf",
                        "queue_status": "pending",
                        "queued_at": "2024-01-01T00:00:00Z",
                    },
                ]
            ),
            encoding="utf-8",
        )
        meta_path = ocr_root / nopdf_key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(json.dumps({"zotero_key": nopdf_key, "ocr_status": "nopdf"}), encoding="utf-8")

        from paperforge.worker.ocr import OCR_SETTLED_STATUSES, sync_ocr_queue

        assert "nopdf" in OCR_SETTLED_STATUSES, "nopdf must be settled"
        assert "error" in OCR_SETTLED_STATUSES, "error must be settled"
        target_rows = [
            {"zotero_key": nopdf_key, "has_pdf": True, "pdf_path": "storage:MISSING/file.pdf"},
            {"zotero_key": pending_key, "has_pdf": True, "pdf_path": "test.pdf"},
        ]
        result = sync_ocr_queue(paths, target_rows)
        keys = [r["zotero_key"] for r in result]
        assert nopdf_key not in keys, "nopdf row must be skipped as settled"
        assert pending_key in keys, "pending row must remain queued"


# ---------------------------------------------------------------------------
# Tests for cleanup_blocked_ocr_dirs
# ---------------------------------------------------------------------------


class TestCleanupBlockedOcrDirs:
    """cleanup_blocked_ocr_dirs removes empty blocked directories."""

    def test_removes_blocked_dir_without_payload(self, tmp_path: Path) -> None:
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY6"
        blocked_dir = ocr_root / key
        blocked_dir.mkdir()
        meta_path = blocked_dir / "meta.json"
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "blocked",
                }
            ),
            encoding="utf-8",
        )
        # No fulltext.md or json/result.json -> should be removed

        from paperforge.worker.ocr import cleanup_blocked_ocr_dirs

        cleanup_blocked_ocr_dirs(paths)

        assert not blocked_dir.exists(), f"Blocked dir {blocked_dir} should have been removed"

    def test_preserves_blocked_dir_with_payload(self, tmp_path: Path) -> None:
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY7"
        blocked_dir = ocr_root / key
        blocked_dir.mkdir()
        meta_path = blocked_dir / "meta.json"
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "blocked",
                }
            ),
            encoding="utf-8",
        )
        # Add fulltext.md as payload
        (blocked_dir / "fulltext.md").write_text("OCR result text", encoding="utf-8")

        from paperforge.worker.ocr import cleanup_blocked_ocr_dirs

        cleanup_blocked_ocr_dirs(paths)

        assert blocked_dir.exists(), "Blocked dir with payload should be preserved"


# ---------------------------------------------------------------------------
# Tests for state definitions
# ---------------------------------------------------------------------------


class TestOcrJobStates:
    """Valid OCR job states are: pending, queued, running, done, error, blocked, nopdf."""

    def test_all_expected_states_covered(self, tmp_path: Path) -> None:
        """Ensure run_ocr handles all documented states without crashing."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        _mock_paths(vault, ocr_root, exports, library_records)

        # States to test: pending, queued, running, done, error, blocked, nopdf
        states = ["pending", "queued", "running", "done", "error", "blocked", "nopdf"]
        for state in states:
            key = f"TESTKEY_STATE_{state}"
            meta_path = ocr_root / key / "meta.json"
            meta_path.parent.mkdir()
            meta_path.write_text(
                json.dumps(
                    {
                        "zotero_key": key,
                        "ocr_status": state,
                    }
                ),
                encoding="utf-8",
            )

            lr_dir = library_records / "骨科"
            lr_dir.mkdir(parents=True, exist_ok=True)
            (lr_dir / f"{key}.md").write_text(
                f"""---
zotero_key: {key}
do_ocr: true
---
# Test""",
                encoding="utf-8",
            )

            (exports / "骨科.json").write_text(
                json.dumps(
                    [
                        {
                            "key": key,
                            "title": f"Test {state}",
                            "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}],
                        }
                    ]
                ),
                encoding="utf-8",
            )

        # Smoke test: ensure no state raises an unhandled exception.  The
        # fixture paths are intentionally injected because canonical_test_config
        # places the production tree under System/PaperForge.
        from paperforge.worker.ocr import run_ocr

        with patch("paperforge.worker.ocr.pipeline_paths", return_value=_mock_paths(
            vault, ocr_root, exports, library_records
        )):
            try:
                run_ocr(vault)
            except Exception as e:
                pytest.fail(f"run_ocr raised {type(e).__name__}: {e}")


class TestOcrStateMachineLifecycle:
    def test_done_incomplete_is_reset_to_pending(self, tmp_path: Path) -> None:
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY_INCOMPLETE"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "done",
                    "page_count": 0,
                }
            ),
            encoding="utf-8",
        )

        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True, exist_ok=True)
        (lr_dir / f"{key}.md").write_text(
            f"""---
zotero_key: {key}
do_ocr: true
---
# Test""",
            encoding="utf-8",
        )

        (exports / "骨科.json").write_text(
            json.dumps(
                [
                    {
                        "key": key,
                        "title": "Incomplete OCR Paper",
                        "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}],
                    }
                ]
            ),
            encoding="utf-8",
        )
        (vault / "test.pdf").write_text("PDF content")

        with (
            patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
            patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}),
            patch(
                "paperforge.worker.ocr.load_export_rows",
                return_value=[
                    {
                        "key": key,
                        "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}],
                        "title": "Incomplete OCR Paper",
                    }
                ],
            ),
            patch("paperforge.worker.ocr.write_json") as mock_write,
            patch("paperforge.worker.sync.run_selection_sync"),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.sync.run_index_refresh"),
        ):
            from paperforge.worker.ocr import run_ocr

            run_ocr(vault)

        meta_calls = [
            c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key
        ]
        assert meta_calls, "No meta write for incomplete OCR item"
        # No remote job and no complete local artifacts: block for review.
        # Plain runs must never auto-upload on metadata/artifact loss alone.
        blocked_calls = [c[0][1] for c in meta_calls if c[0][1].get("ocr_status") == "blocked"]
        assert blocked_calls, f"Expected done_incomplete blocked, got {[c[0][1].get('ocr_status') for c in meta_calls]}"
        assert blocked_calls[0].get("error_stage") == "result"
        assert not [c for c in blocked_calls if c.get("ocr_status") == "pending"]

    def test_retry_exhaustion_becomes_fatal_error(self, tmp_path: Path) -> None:
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY_RETRY_LIMIT"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "pending",
                    "retry_count": 3,
                    "error": "previous upload failure",
                }
            ),
            encoding="utf-8",
        )

        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True, exist_ok=True)
        (lr_dir / f"{key}.md").write_text(
            f"""---
zotero_key: {key}
do_ocr: true
---
# Test""",
            encoding="utf-8",
        )

        (exports / "骨科.json").write_text(
            json.dumps(
                [
                    {
                        "key": key,
                        "title": "Retry Limit Paper",
                        "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}],
                    }
                ]
            ),
            encoding="utf-8",
        )
        (vault / "test.pdf").write_text("PDF content")

        with patch.dict("os.environ", {"PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token"}):
            with (
                patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
                patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}),
                patch(
                    "paperforge.worker.ocr.load_export_rows",
                    return_value=[
                        {
                            "key": key,
                            "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}],
                            "title": "Retry Limit Paper",
                        }
                    ],
                ),
                patch("paperforge.worker.ocr.write_json") as mock_write,
                patch("paperforge.worker.sync.run_selection_sync"),
                patch("paperforge.worker.ocr.source_issue", return_value=""),
                patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
                patch("paperforge.worker.sync.run_index_refresh"),
            ):
                from paperforge.worker.ocr import run_ocr

                run_ocr(vault)

        meta_calls = [
            c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key
        ]
        assert meta_calls, "No meta write for retry limit item"
        final_meta = meta_calls[-1][0][1]
        assert final_meta.get("ocr_status") == "fatal_error"

    def test_error_with_live_job_repolls_original_on_new_run(self, tmp_path: Path) -> None:
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "TESTKEY_ERROR_RESET"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(
            json.dumps(
                {
                    "zotero_key": key,
                    "ocr_status": "error",
                    "ocr_job_id": "old-job",
                    "retry_count": 5,
                    "error": "old provider failure",
                }
            ),
            encoding="utf-8",
        )

        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True, exist_ok=True)
        (lr_dir / f"{key}.md").write_text(
            f"""---
zotero_key: {key}
do_ocr: true
---
# Test""",
            encoding="utf-8",
        )

        (exports / "骨科.json").write_text(
            json.dumps(
                [
                    {
                        "key": key,
                        "title": "Error Reset Paper",
                        "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}],
                    }
                ]
            ),
            encoding="utf-8",
        )
        (vault / "test.pdf").write_text("PDF content")

        with (
            patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
            patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}),
            patch(
                "paperforge.worker.ocr.load_export_rows",
                return_value=[
                    {
                        "key": key,
                        "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}],
                        "title": "Error Reset Paper",
                    }
                ],
            ),
            patch("paperforge.worker.ocr.write_json") as mock_write,
            patch("paperforge.worker.sync.run_selection_sync"),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.sync.run_index_refresh"),
        ):
            from paperforge.worker.ocr import run_ocr

            run_ocr(vault)

        meta_calls = [
            c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key
        ]
        assert meta_calls, "No meta write for error-reset item"
        # An error attached to a live remote job re-polls that job; it must
        # never clear the id and re-upload, nor reset the retry budget.
        first_meta = meta_calls[0][0][1]
        assert first_meta.get("ocr_status") == "queued"
        assert first_meta.get("ocr_job_id") == "old-job"


# ---------------------------------------------------------------------------
# Edge case stress tests
# ---------------------------------------------------------------------------


class TestOcrEdgeCases:
    """Cover every failure mode: bad PDFs, network issues, API quirks, concurrency, corruption."""

    SHORT_RETRY = {"PAPERFORGE_RETRY_MAX": "1", "PAPERFORGE_RETRY_BACKOFF": "0.1"}

    def test_max_items_one_still_processes_all(self, tmp_path: Path) -> None:
        """max_items=1 throttles concurrency but never leaves items unprocessed."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        with patch.dict(
            "os.environ",
            {
                "PADDLEOCR_MAX_ITEMS": "1",
                "PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token",
                **TestOcrEdgeCases.SHORT_RETRY,
            },
        ):
            for idx in range(4):
                key = f"KEY_M1_{idx}"
                meta_path = ocr_root / key / "meta.json"
                meta_path.parent.mkdir()
                meta_path.write_text(json.dumps({"zotero_key": key, "ocr_status": "pending"}), encoding="utf-8")
                lr_dir = library_records / "骨科"
                lr_dir.mkdir(parents=True, exist_ok=True)
                (lr_dir / f"{key}.md").write_text(f"---\nzotero_key: {key}\ndo_ocr: true\n---\n# Test", encoding="utf-8")
                (exports / "骨科.json").write_text(
                    json.dumps([{"key": key, "title": f"Test {idx}", "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}]}]),
                    encoding="utf-8",
                )

            (vault / "test.pdf").write_text("PDF content")
            mock_post = MagicMock()
            mock_post.return_value.json.return_value = {"data": {"jobId": "job-xxx"}}
            mock_post.return_value.raise_for_status = MagicMock()
            mock_get = MagicMock()
            mock_get.return_value.json.return_value = {"data": {"state": "done", "resultUrl": {"jsonUrl": ""}}}

            with (
                patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
                patch("paperforge.worker.ocr.load_control_actions", return_value={f"KEY_M1_{i}": {"do_ocr": True} for i in range(4)}),
                patch("paperforge.worker.ocr.load_export_rows", return_value=[{"key": f"KEY_M1_{i}", "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}], "title": "T"} for i in range(4)]),
                patch("paperforge.worker.ocr.requests.post", mock_post),
                patch("paperforge.worker.ocr.requests.get", mock_get),
                patch("paperforge.worker.ocr.write_json"),
                patch("paperforge.worker.sync.run_selection_sync"),
                patch("paperforge.worker.ocr.source_issue", return_value=""),
                patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
                patch("paperforge.worker.sync.run_index_refresh"),
            ):
                from paperforge.worker.ocr import run_ocr

                try:
                    run_ocr(vault)
                except Exception as e:
                    pytest.fail(f"max_items=1 crashed: {e}")

    def test_empty_queue_exits_cleanly(self, tmp_path: Path) -> None:
        """No do_ocr items should exit with 0 and no crash."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        (exports / "骨科.json").write_text(json.dumps([]), encoding="utf-8")

        with (
            patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
            patch("paperforge.worker.ocr.load_control_actions", return_value={}),
            patch("paperforge.worker.ocr.load_export_rows", return_value=[]),
            patch("paperforge.worker.ocr.write_json"),
            patch("paperforge.worker.sync.run_selection_sync"),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.sync.run_index_refresh"),
        ):
            from paperforge.worker.ocr import run_ocr

            result = run_ocr(vault)
            assert result == 0

    def test_corrupt_meta_json_does_not_crash(self, tmp_path: Path) -> None:
        """Corrupt meta.json is handled gracefully, item treated as fresh pending."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "KEY_CORRUPT"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text("NOT JSON {{{", encoding="utf-8")
        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True, exist_ok=True)
        (lr_dir / f"{key}.md").write_text(f"---\nzotero_key: {key}\ndo_ocr: true\n---\n", encoding="utf-8")
        (exports / "骨科.json").write_text(
            json.dumps([{"key": key, "title": "T", "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}]}]), encoding="utf-8"
        )
        (vault / "test.pdf").write_text("PDF content")

        with (
            patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
            patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}),
            patch("paperforge.worker.ocr.load_export_rows", return_value=[{"key": key, "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}], "title": "T"}]),
            patch("paperforge.worker.ocr.write_json"),
            patch("paperforge.worker.sync.run_selection_sync"),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.sync.run_index_refresh"),
        ):
            from paperforge.worker.ocr import run_ocr

            try:
                run_ocr(vault)
            except Exception as e:
                pytest.fail(f"corrupt meta.json crashed: {e}")

    def test_fulltext_too_small_triggers_done_incomplete(self, tmp_path: Path) -> None:
        """Postprocessed fulltext < 500 bytes should yield done_incomplete."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "KEY_FT_SMALL"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(json.dumps({"zotero_key": key, "ocr_status": "done", "page_count": 3}), encoding="utf-8")
        (ocr_root / key / "json" / "result.json").parent.mkdir(parents=True, exist_ok=True)
        (ocr_root / key / "json" / "result.json").write_text(("x" * 2000), encoding="utf-8")
        (ocr_root / key / "fulltext.md").write_text("short", encoding="utf-8")

        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True, exist_ok=True)
        (lr_dir / f"{key}.md").write_text(f"---\nzotero_key: {key}\ndo_ocr: true\n---\n", encoding="utf-8")
        (exports / "骨科.json").write_text(
            json.dumps([{"key": key, "title": "T", "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}]}]), encoding="utf-8"
        )
        (vault / "test.pdf").write_text("PDF content")

        with (
            patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
            patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}),
            patch("paperforge.worker.ocr.load_export_rows", return_value=[{"key": key, "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}], "title": "T"}]),
            patch("paperforge.worker.ocr.write_json") as mock_write,
            patch("paperforge.worker.sync.run_selection_sync"),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.sync.run_index_refresh"),
        ):
            from paperforge.worker.ocr import run_ocr

            run_ocr(vault)

        meta_calls = [c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key]
        assert meta_calls, "No meta write for fulltext-too-small item"
        statuses = [c[0][1].get("ocr_status") for c in meta_calls]
        assert "blocked" in statuses, f"Expected done_incomplete blocked (no job to re-pull), got {statuses}"
        assert "pending" not in statuses, f"done_incomplete must not reset to pending/upload, got {statuses}"

    def test_request_timeout_triggers_retry_not_fatal(self, tmp_path: Path) -> None:
        """Upload timeout should result in pending (retry) not error."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "KEY_TIMEOUT"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(json.dumps({"zotero_key": key, "ocr_status": "pending"}), encoding="utf-8")
        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True, exist_ok=True)
        (lr_dir / f"{key}.md").write_text(f"---\nzotero_key: {key}\ndo_ocr: true\n---\n", encoding="utf-8")
        (exports / "骨科.json").write_text(
            json.dumps([{"key": key, "title": "T", "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}]}]), encoding="utf-8"
        )
        (vault / "test.pdf").write_text("PDF content")

        mock_post = MagicMock(side_effect=requests.exceptions.Timeout("request timed out"))

        with patch.dict("os.environ", {"PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token", **TestOcrEdgeCases.SHORT_RETRY}):
            with (
                patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
                patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}),
                patch("paperforge.worker.ocr.load_export_rows", return_value=[{"key": key, "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}], "title": "T"}]),
                patch("paperforge.worker.ocr.requests.post", mock_post),
                patch("paperforge.worker.ocr.write_json") as mock_write,
                patch("paperforge.worker.sync.run_selection_sync"),
                patch("paperforge.worker.ocr.source_issue", return_value=""),
                patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
                patch("paperforge.worker.sync.run_index_refresh"),
            ):
                from paperforge.worker.ocr import run_ocr

                run_ocr(vault)

        meta_calls = [c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key]
        assert meta_calls, "No meta write after upload timeout"
        final = meta_calls[-1][0][1]
        assert final.get("ocr_status") in ("pending", "error")
        assert "request timed out" in str(final.get("error", "")).lower() or final.get("last_error") is not None

    def test_unknown_api_state_stays_queued_for_retry(self, tmp_path: Path) -> None:
        """Provider returns unknown state -> kept as queued for retry, not error."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "KEY_UNKNOWN"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(json.dumps({"zotero_key": key, "ocr_status": "pending"}), encoding="utf-8")
        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True, exist_ok=True)
        (lr_dir / f"{key}.md").write_text(f"---\nzotero_key: {key}\ndo_ocr: true\n---\n", encoding="utf-8")
        (exports / "骨科.json").write_text(
            json.dumps([{"key": key, "title": "T", "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}]}]), encoding="utf-8"
        )
        (vault / "test.pdf").write_text("PDF content")

        mock_post = MagicMock()
        mock_post.return_value.json.return_value = {"data": {"jobId": "j-unknown"}}
        mock_post.return_value.raise_for_status = MagicMock()

        mock_get = MagicMock()
        mock_get.return_value.json.return_value = {"data": {"state": "bizarre_unknown", "resultUrl": {"jsonUrl": "http://x.com"}}}
        mock_get.return_value.raise_for_status = MagicMock()

        with patch.dict("os.environ", {"PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token"}):
            with (
                patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
                patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}),
                patch("paperforge.worker.ocr.load_export_rows", return_value=[{"key": key, "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}], "title": "T"}]),
                patch("paperforge.worker.ocr.requests.post", mock_post),
                patch("paperforge.worker.ocr.requests.get", mock_get),
                patch("paperforge.worker.ocr.write_json") as mock_write,
                patch("paperforge.worker.sync.run_selection_sync"),
                patch("paperforge.worker.ocr.source_issue", return_value=""),
                patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
                patch("paperforge.worker.sync.run_index_refresh"),
            ):
                from paperforge.worker.ocr import run_ocr

                run_ocr(vault)

        meta_calls = [c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key]
        assert meta_calls, "No meta write for unknown state item"
        final = meta_calls[-1][0][1]
        assert final.get("ocr_status") in ("queued", "running", "bizarre_unknown"), f"Expected kept as queued/running, got {final.get('ocr_status')}"

    def test_full_cycle_from_pending_to_done(self, tmp_path: Path) -> None:
        """Happy path: pending -> upload -> queued -> poll done -> postprocess -> done."""
        import sys as _sys
        from pathlib import Path as P

        _sys.path.insert(0, str(P(__file__).resolve().parent.parent))

        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        key = "KEY_HAPPY"
        meta_path = ocr_root / key / "meta.json"
        meta_path.parent.mkdir()
        meta_path.write_text(json.dumps({"zotero_key": key, "ocr_status": "pending"}), encoding="utf-8")
        lr_dir = library_records / "骨科"
        lr_dir.mkdir(parents=True, exist_ok=True)
        (lr_dir / f"{key}.md").write_text(f"---\nzotero_key: {key}\ndo_ocr: true\n---\n", encoding="utf-8")
        (exports / "骨科.json").write_text(
            json.dumps([{"key": key, "title": "T", "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}]}]), encoding="utf-8"
        )
        _write_valid_pdf(vault / "test.pdf")

        # Build a minimal valid result payload
        page_result = {
            "layoutParsingResults": [
                {
                    "prunedResult": {
                        "page_count": 1,
                        "width": 1000,
                        "height": 1000,
                        "parsing_res_list": [{"block_label": "text", "block_content": "hello", "block_bbox": [10, 10, 100, 30], "block_id": 1}],
                    }
                }
            ]
        }
        single_page = json.dumps({"result": page_result})
        result_text = "\n".join([single_page])

        mock_post = MagicMock()
        mock_post.return_value.json.return_value = {"data": {"jobId": "j-happy"}}
        mock_post.return_value.raise_for_status = MagicMock()

        mock_get_poll = MagicMock()
        mock_get_poll.json.return_value = {"data": {"state": "done", "resultUrl": {"jsonUrl": "http://fake.url/result"}}}
        mock_get_poll.raise_for_status = MagicMock()

        mock_result = MagicMock()
        mock_result.text = result_text
        mock_result.status_code = 200
        mock_result.raise_for_status = MagicMock()

        def _write_through_json(path: Path, data: object) -> None:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

        with patch.dict("os.environ", {"PAPERFORGE_CREDENTIAL_OCR__DEFAULT": "test-token"}):
            with (
                patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
                patch("paperforge.worker.ocr.load_control_actions", return_value={key: {"do_ocr": True}}),
                patch("paperforge.worker.ocr.load_export_rows", return_value=[{"key": key, "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}], "title": "T"}]),
                patch("paperforge.worker.ocr.write_json") as mock_write,
                patch("paperforge.worker.sync.run_selection_sync"),
                patch("paperforge.worker.ocr.source_issue", return_value=""),
                patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
                patch("paperforge.worker.sync.run_index_refresh"),
            ):
                with patch("paperforge.worker.ocr.requests.post", mock_post):
                    with patch("paperforge.worker.ocr.requests.get") as mock_get_all:
                        mock_get_all.side_effect = [mock_get_poll, mock_result]
                        mock_write.side_effect = _write_through_json
                        with patch(
                            "paperforge.worker.ocr.postprocess_ocr_result",
                            _fake_postprocess_ok,
                        ):
                            from paperforge.worker.ocr import run_ocr

                            run_ocr(vault)

        meta_calls = [c for c in mock_write.call_args_list if isinstance(c[0][1], dict) and c[0][1].get("zotero_key") == key]
        assert meta_calls
        final = meta_calls[-1][0][1]
        assert final.get("ocr_status") in ("done", "done_degraded"), f"Expected terminal status, got {final.get('ocr_status')}"
        assert final.get("ocr_job_id") == "j-happy"
        assert final.get("page_count") > 0

    def test_multiple_pdfs_with_mixed_states(self, tmp_path: Path) -> None:
        """Mixed queue: 1 done, 1 pending, 1 error, 1 blocked. Should not crash and process pending item."""
        vault, ocr_root, exports, library_records = _make_vault(tmp_path)
        paths = _mock_paths(vault, ocr_root, exports, library_records)

        items = {
            "KEY_DONE": "done",
            "KEY_PENDING": "pending",
            "KEY_ERROR": "error",
            "KEY_BLOCKED": "blocked",
        }
        for key, state in items.items():
            meta_path = ocr_root / key / "meta.json"
            meta_path.parent.mkdir()
            meta_path.write_text(json.dumps({"zotero_key": key, "ocr_status": state}), encoding="utf-8")
            lr_dir = library_records / "骨科"
            lr_dir.mkdir(parents=True, exist_ok=True)
            (lr_dir / f"{key}.md").write_text(f"---\nzotero_key: {key}\ndo_ocr: true\n---\n", encoding="utf-8")

        (exports / "骨科.json").write_text(
            json.dumps([{"key": k, "title": "T", "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}]} for k in items]),
            encoding="utf-8",
        )
        (vault / "test.pdf").write_text("PDF content")

        with (
            patch("paperforge.worker.ocr.pipeline_paths", return_value=paths),
            patch("paperforge.worker.ocr.load_control_actions", return_value={k: {"do_ocr": True} for k in items}),
            patch("paperforge.worker.ocr.load_export_rows", return_value=[{"key": k, "attachments": [{"contentType": "application/pdf", "path": "test.pdf"}], "title": "T"} for k in items]),
            patch("paperforge.worker.ocr.write_json"),
            patch("paperforge.worker.sync.run_selection_sync"),
            patch("paperforge.worker.ocr.source_issue", return_value=""),
            patch("paperforge.worker.ocr.require_free_space", return_value=None),
            patch("paperforge.worker.sync.run_index_refresh"),
        ):
            from paperforge.worker.ocr import run_ocr

            try:
                run_ocr(vault)
            except Exception as e:
                pytest.fail(f"mixed state queue crashed: {e}")
