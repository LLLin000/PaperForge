from __future__ import annotations

import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import pytest

from paperforge.config import load_config
from paperforge.embedding.local_model_manager import (
    get_local_model_status,
    install_local_model,
)
from paperforge.embedding.local_query_worker import run_worker_loop
from paperforge.embedding.preflight import _preflight_check


def test_local_model_status_lifecycle(tmp_path: Path) -> None:
    model_dir = tmp_path / "gte-multilingual-base-int8"
    assert get_local_model_status(model_dir)["status"] == "not_installed"

    (model_dir).mkdir(parents=True)
    (model_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
    (model_dir / "model_int8.onnx").write_bytes(b"onnx-bytes")
    ready = get_local_model_status(model_dir)
    assert ready["status"] == "ready"
    assert ready["progress_pct"] == 100.0
    assert ready["total_bytes"] == len("{}") + len(b"onnx-bytes")


def test_install_local_model_with_mirror_failover(tmp_path: Path) -> None:
    model_dir = tmp_path / "gte-multilingual-base-int8"
    calls: list[str] = []
    progress_events: list[str] = []

    class _FakeResp:
        def __init__(self, payload: bytes) -> None:
            self._buf = io.BytesIO(payload)
            self.headers = {"Content-Length": str(len(payload))}

        def read(self, n: int = -1) -> bytes:
            return self._buf.read(n)

        def __enter__(self) -> _FakeResp:
            return self

        def __exit__(self, *args: object) -> None:
            return None

    def _fake_urlopen(req, timeout=30.0):
        url = req.full_url
        calls.append(url)
        if url.startswith("https://primary.invalid/"):
            raise OSError("primary unreachable")
        if url.endswith("tokenizer.json"):
            return _FakeResp(b'{"version":"1.0"}')
        return _FakeResp(b"fake-onnx-int8-binary")

    with (
        mock.patch("urllib.request.urlopen", side_effect=_fake_urlopen),
        mock.patch(
            "paperforge.embedding.providers.hw_accel.detect_best_ort_providers",
            return_value=["CPUExecutionProvider"],
        ),
    ):
        res = install_local_model(
            model_dir=model_dir,
            progress_cb=lambda s: progress_events.append(str(s["status"])),
            endpoints=["https://primary.invalid", "https://mirror.valid"],
        )

    assert res["status"] == "ready"
    assert res["active_ep"] == "CPUExecutionProvider"
    assert (model_dir / "tokenizer.json").is_file()
    assert (model_dir / "model_int8.onnx").is_file()
    assert any(u.startswith("https://mirror.valid/") for u in calls)
    assert progress_events[0] == "downloading"
    assert progress_events[-1] == "ready"


def test_preflight_onnx_local_skips_api_key_and_checks_model(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "paperforge.json").write_text(
        json.dumps(
            {
                "schema_version": 2,
                "local_embedding_enabled": True,
                "vector_db_provider_type": "onnx_local",
                "vector_db_api_model": "onnx-community/gte-multilingual-base",
            }
        ),
        encoding="utf-8",
    )
    snap = load_config(vault)
    assert snap.values["vector_db_provider_type"].value == "onnx_local"
    assert snap.values["local_embedding_enabled"].value is True

    monkeypatch.setenv("PAPERFORGE_MODELS_DIR", str(tmp_path / "models"))
    with mock.patch(
        "paperforge.embedding.providers.check_embedding_provider_prereqs",
        return_value={"ok": True},
    ):
        missing_res = _preflight_check(vault)
        assert missing_res["ok"] is False
        assert "not ready" in missing_res["error"].lower()

        mdir = tmp_path / "models" / "gte-multilingual-base-int8"
        mdir.mkdir(parents=True)
        (mdir / "tokenizer.json").write_text("{}", encoding="utf-8")
        (mdir / "model_int8.onnx").write_bytes(b"1234")
        ready_res = _preflight_check(vault)
        assert ready_res == {"ok": True}


def test_local_query_worker_jsonl_and_idle_timeout(tmp_path: Path) -> None:
    sin = io.StringIO(
        json.dumps({"id": 1, "cmd": "ping"})
        + "\n"
        + json.dumps({"id": 2, "cmd": "retrieve", "vault": str(tmp_path), "query": "PEMF", "deep": True})
        + "\n"
        + json.dumps({"id": 3, "cmd": "shutdown"})
        + "\n"
    )
    sout = io.StringIO()

    def _fake_run(ns):
        print(json.dumps({"ok": True, "command": "retrieve", "data": {"query": ns.query, "matches": []}}))
        return 0

    with mock.patch("paperforge.commands.retrieve.run", side_effect=_fake_run):
        rc = run_worker_loop(idle_timeout_s=5.0, stdin_stream=sin, stdout_stream=sout)

    assert rc == 0
    lines = [json.loads(line) for line in sout.getvalue().strip().splitlines()]
    assert [l["id"] for l in lines] == [1, 2, 3]
    assert lines[0]["ok"] is True
    assert lines[1]["exit_code"] == 0
    assert json.loads(lines[1]["stdout"])["data"]["query"] == "PEMF"
    assert lines[2]["shutdown"] is True
