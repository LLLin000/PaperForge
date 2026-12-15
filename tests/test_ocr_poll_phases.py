"""Adaptive polling, same-cycle slot refill, and phase telemetry (backend)."""

from __future__ import annotations

import json
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from tests.test_ocr_batch_stress import (
    _MockBatchProvider,
    _Resp,
    _setup_vault_papers,
    _valid_jsonl_result,
)


@pytest.fixture(autouse=True)
def _env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "poll-test-token")
    monkeypatch.setenv("PAPERFORGE_POLL_INTERVAL", "15")
    monkeypatch.setenv("PAPERFORGE_POLL_FAST_INTERVAL", "2")
    monkeypatch.setenv("PAPERFORGE_POLL_MAX_CYCLES", "60")
    monkeypatch.setenv("PADDLEOCR_MAX_ITEMS", "1")


class _Clock:
    def __init__(self) -> None:
        self.now = 1000.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


def _install_clock(monkeypatch: pytest.MonkeyPatch) -> _Clock:
    clock = _Clock()
    monkeypatch.setattr(time, "monotonic", clock.monotonic)
    monkeypatch.setattr(time, "sleep", clock.sleep)
    return clock


def _harness(events: list, poll_plan: dict[str, list[str]]):
    """Fake post/get recording an interleaved event log."""
    uploads: dict[str, int] = {}
    polls: dict[str, int] = {}

    def fake_post(url, *, data=None, files=None, **kw):
        key = Path(files["file"].name).stem
        uploads[key] = uploads.get(key, 0) + 1
        events.append(("post", key))
        return _Resp(json_data={"data": {"jobId": f"job-{key}"}})

    def fake_get(url, **kw):
        if url.startswith("http://result.local/"):
            events.append(("download", url.rsplit("/", 1)[-1]))
            return _Resp(text=_valid_jsonl_result(url.rsplit("/", 1)[-1]))
        job_id = url.rsplit("/", 1)[-1]
        key = job_id.removeprefix("job-")
        polls[key] = polls.get(key, 0) + 1
        events.append(("poll", key))
        plan = poll_plan[key]
        state = plan[min(polls[key] - 1, len(plan) - 1)]
        events.append(("sleep_mark", sum(_CLOCK.sleeps) if _CLOCK else 0.0))
        if state == "done":
            return _Resp(json_data={"data": {"state": "done", "resultUrl": {"jsonUrl": f"http://result.local/{key}"}}})
        if state == "failed":
            return _Resp(json_data={"data": {"state": "failed", "errorMsg": "boom"}})
        return _Resp(json_data={"data": {"state": state}})

    return fake_post, fake_get, uploads, polls


_CLOCK: _Clock | None = None


def _run(vault, monkeypatch, fake_post, fake_get, **kw):
    with (
        patch("paperforge.worker.ocr.requests.post", side_effect=fake_post),
        patch("paperforge.worker.ocr.requests.get", side_effect=fake_get),
        patch("paperforge.providers.paddleocr.PaddleOCRProvider", _MockBatchProvider),
        patch("paperforge.worker.sync.run_selection_sync"),
        patch("paperforge.worker.sync.run_index_refresh"),
        patch("paperforge.worker.ocr.retry_with_meta", side_effect=lambda fn, _m, *a, **k: fn(*a, **k)),
    ):
        from paperforge.worker.ocr import run_ocr

        return run_ocr(vault, no_progress=True, **kw)


def test_poll_helpers_budget_and_backoff() -> None:
    from paperforge.worker.ocr import _next_poll_delay, _poll_budget_seconds

    assert _poll_budget_seconds(60, 15) == 900.0
    assert _poll_budget_seconds(60, 0) == 0.0
    assert _next_poll_delay(2, 15, 0) == 2.0
    assert _next_poll_delay(2, 15, 1) == 4.0
    assert _next_poll_delay(2, 15, 3) == 15.0
    assert _next_poll_delay(2, 15, 50) == 15.0
    assert _next_poll_delay(99, 15, 0) == 15.0
    assert _next_poll_delay(2, 0, 0) == 0.0
    assert _next_poll_delay(0, 15, 0) == 15.0


def test_fast_completion_and_phases(tmp_path, monkeypatch) -> None:
    global _CLOCK
    _CLOCK = _install_clock(monkeypatch)
    vault, _paths = _setup_vault_papers(tmp_path, [{"key": "FAST001"}])
    events: list = []
    fake_post, fake_get, uploads, _polls = _harness(events, {"FAST001": ["running", "done"]})
    phases: list[tuple[str, str]] = []
    rc = _run(vault, monkeypatch, fake_post, fake_get,
              phase_callback=lambda k, p: phases.append((k, p)))
    assert rc == 0
    assert uploads == {"FAST001": 1}
    # First wait is the fast interval (2s in 1s slices), not the 15s max.
    assert sum(_CLOCK.sleeps) == 2.0
    seq = [p for k, p in phases if k == "FAST001"]
    assert seq == ["uploading", "remote_queued", "remote_running",
                   "downloading", "postprocessing", "indexing", "done"], seq


def test_deadline_not_shortened_by_fast_interval(tmp_path, monkeypatch) -> None:
    global _CLOCK
    _CLOCK = _install_clock(monkeypatch)
    monkeypatch.setenv("PAPERFORGE_POLL_MAX_CYCLES", "2")  # old budget 30s
    vault, _paths = _setup_vault_papers(tmp_path, [{"key": "SLOW001"}])
    events: list = []
    fake_post, fake_get, uploads, polls = _harness(events, {"SLOW001": ["running"]})
    rc = _run(vault, monkeypatch, fake_post, fake_get)
    assert rc == 1  # still pending at deadline
    assert uploads == {"SLOW001": 1}
    # A naive range(max_cycles) loop would stop after ~2+4s; the wall-clock
    # deadline must keep the full 2*15s budget.
    assert _CLOCK.now - 1000.0 >= 30.0
    assert polls["SLOW001"] > 2


def test_freed_slot_refills_before_sleep_no_duplicate(tmp_path, monkeypatch) -> None:
    global _CLOCK
    _CLOCK = _install_clock(monkeypatch)
    vault, _paths = _setup_vault_papers(tmp_path, [{"key": "REFILL_A"}, {"key": "REFILL_B"}])
    events: list = []
    fake_post, fake_get, uploads, _polls = _harness(
        events, {"REFILL_A": ["done"], "REFILL_B": ["done"]})

    # Record sleeps into the same ordered log.
    real_sleep = _CLOCK.sleep

    def sleep(seconds):
        events.append(("sleep", seconds))
        real_sleep(seconds)

    monkeypatch.setattr(time, "sleep", sleep)
    rc = _run(vault, monkeypatch, fake_post, fake_get)
    assert rc == 0
    assert uploads == {"REFILL_A": 1, "REFILL_B": 1}  # no duplicate POST
    poll_a = events.index(("poll", "REFILL_A"))
    post_b = events.index(("post", "REFILL_B"))
    assert post_b > poll_a
    between = events[poll_a + 1:post_b]
    assert not any(e[0] == "sleep" for e in between), events


def test_stop_still_detaches(tmp_path, monkeypatch) -> None:
    global _CLOCK
    _CLOCK = _install_clock(monkeypatch)
    vault, _paths = _setup_vault_papers(
        tmp_path, [{"key": "STOP001", "initial_status": "queued", "initial_job_id": "job-stop"}])
    events: list = []
    fake_post, fake_get, uploads, _polls = _harness(events, {"STOP001": ["running"]})
    rc = _run(vault, monkeypatch, fake_post, fake_get, stop_check=lambda: True)
    assert rc == 130
    assert uploads == {}
    assert not any(e[0] == "poll" for e in events)


def test_ndjson_phase_item_id(capsys) -> None:
    from paperforge.core.ndjson import emit_phase

    emit_phase("ocr.run", "uploading", item_id="KEY1")
    emit_phase("ocr.run", "ocr")
    lines = [json.loads(x) for x in capsys.readouterr().out.splitlines() if x.strip()]
    assert lines[0] == {"schema_version": 1, "event": "phase", "operation": "ocr.run",
                        "phase": "uploading", "item_id": "KEY1"}
    assert lines[1] == {"schema_version": 1, "event": "phase", "operation": "ocr.run", "phase": "ocr"}

def test_new_upload_resets_backoff_and_extends_deadline(tmp_path, monkeypatch) -> None:
    global _CLOCK
    _CLOCK = _install_clock(monkeypatch)
    monkeypatch.setenv("PAPERFORGE_POLL_MAX_CYCLES", "1")  # old budget 15s
    vault, _paths = _setup_vault_papers(
        tmp_path, [{"key": "LONG_A"}, {"key": "LATE_B"}]
    )
    events: list = []
    fake_post, fake_get, uploads, _polls = _harness(
        events,
        {
            "LONG_A": ["running", "running", "running", "done"],
            "LATE_B": ["running", "done"],
        },
    )
    rc = _run(vault, monkeypatch, fake_post, fake_get)
    assert rc == 0
    assert uploads == {"LONG_A": 1, "LATE_B": 1}
    # A's backoff sleeps 2+4+8=14s; B then uploaded at t=14 near the old
    # 15s deadline. Without deadline extension + backoff reset it would
    # stop at t=15 and fail; it must get a fresh 2s fast poll and finish.
    assert sum(_CLOCK.sleeps) == 16.0
    assert _CLOCK.now == 1016.0


def test_retry_after_header_is_honored_for_queue_full(tmp_path, monkeypatch) -> None:
    global _CLOCK
    _CLOCK = _install_clock(monkeypatch)
    vault, _paths = _setup_vault_papers(tmp_path, [{"key": "RATE001"}])
    events: list = []
    fake_post, fake_get, _uploads, _polls = _harness(events, {"RATE001": ["done"]})
    attempts = {"n": 0}

    def post_with_429(url, *, data=None, files=None, **kw):
        attempts["n"] += 1
        if attempts["n"] == 1:
            resp = _Resp(status_code=429, text="provider queue full 10010")
            resp.headers = {"Retry-After": "7"}
            return resp
        return fake_post(url, data=data, files=files, **kw)

    rc = _run(vault, monkeypatch, post_with_429, fake_get)
    assert rc == 0
    assert attempts["n"] == 2
    # Fast poll default is 2s, but Retry-After: 7 must govern the sleep.
    assert sum(_CLOCK.sleeps) == 7.0


def test_prequeued_job_reconnect_emits_remote_queued(tmp_path, monkeypatch) -> None:
    global _CLOCK
    _CLOCK = _install_clock(monkeypatch)
    vault, _paths = _setup_vault_papers(
        tmp_path,
        [{"key": "RECON1", "initial_status": "queued", "initial_job_id": "job-recon-1"}],
    )
    events: list = []
    fake_post, _fake_get, _uploads, _polls = _harness(events, {})
    # _harness maps job id -> key by stripping "job-"; use job-recon-1 -> RECON1?
    # Instead patch get to poll job-recon-1 directly.
    def get_recon(url, **kw):
        if url.startswith("http://result.local/"):
            return _Resp(text=_valid_jsonl_result(url.rsplit("/", 1)[-1]))
        return _Resp(json_data={"data": {"state": "done", "resultUrl": {"jsonUrl": "http://result.local/RECON1"}}})
    phases: list[tuple[str, str]] = []
    monkeypatch.setattr(time, "monotonic", _CLOCK.monotonic)
    monkeypatch.setattr(time, "sleep", _CLOCK.sleep)
    # note: _run uses patched requests.get side_effect via fake_get; call with get_recon
    rc = _run(vault, monkeypatch, fake_post, get_recon,
              phase_callback=lambda k, p: phases.append((k, p)))
    assert rc == 0
    assert ("RECON1", "remote_queued") in phases
    assert ("RECON1", "done") in phases


def test_index_failure_emits_failed_phase(tmp_path, monkeypatch) -> None:
    global _CLOCK
    _CLOCK = _install_clock(monkeypatch)
    vault, _paths = _setup_vault_papers(tmp_path, [{"key": "IDXFAIL"}])
    events: list = []
    fake_post, fake_get, _uploads, _polls = _harness(events, {"IDXFAIL": ["done"]})
    phases: list[tuple[str, str]] = []

    def boom_refresh(_vault, _key):
        raise RuntimeError("index db locked")

    monkeypatch.setattr("paperforge.worker.ocr.refresh_index_entry", boom_refresh)
    rc = _run(vault, monkeypatch, fake_post, fake_get,
              phase_callback=lambda k, p: phases.append((k, p)))
    assert rc == 0
    seq = [p for k, p in phases if k == "IDXFAIL"]
    assert "indexing" in seq and "failed" in seq


def test_provider_failure_retry_emits_retrying_phase(tmp_path, monkeypatch) -> None:
    global _CLOCK
    _CLOCK = _install_clock(monkeypatch)
    vault, _paths = _setup_vault_papers(tmp_path, [{"key": "RETRY001"}])
    events: list = []
    fake_post, fake_get, uploads, _polls = _harness(events, {"RETRY001": ["failed", "done"]})
    phases: list[tuple[str, str]] = []
    rc = _run(vault, monkeypatch, fake_post, fake_get,
              phase_callback=lambda k, p: phases.append((k, p)))
    assert rc == 0
    seq = [p for k, p in phases if k == "RETRY001"]
    assert "retrying" in seq
    assert seq[-1] == "done"
