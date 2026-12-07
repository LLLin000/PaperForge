"""Tests for hardware-adaptive OnnxLocalEmbeddingProvider & OnnxLocalReranker."""

from __future__ import annotations

import json
import sys
import time
import types
from pathlib import Path

import numpy as np
import pytest

from paperforge.embedding.providers import check_embedding_provider_prereqs, resolve_embedding_provider
from paperforge.embedding.providers.hw_accel import (
    compute_thread_budget,
    create_ort_session,
    detect_best_ort_providers,
)
from paperforge.embedding.providers.onnx_local import OnnxLocalEmbeddingProvider
from paperforge.retrieval.engine import Reranker
from paperforge.retrieval.onnx_reranker import OnnxLocalReranker


def test_ep_priority_and_cpu_budget() -> None:
    avail = [
        "CPUExecutionProvider",
        "DmlExecutionProvider",
        "CoreMLExecutionProvider",
        "CUDAExecutionProvider",
    ]
    assert detect_best_ort_providers(prefer_gpu=True, available_providers=avail) == [
        "CUDAExecutionProvider",
        "CoreMLExecutionProvider",
        "DmlExecutionProvider",
        "CPUExecutionProvider",
    ]
    assert detect_best_ort_providers(prefer_gpu=False, available_providers=avail) == [
        "CPUExecutionProvider"
    ]
    bg = compute_thread_budget(mode="background", cpu_count=16)
    fg = compute_thread_budget(mode="interactive", cpu_count=16)
    assert bg == 4
    assert 2 <= bg <= 6
    assert bg <= fg <= 8


def test_create_ort_session_falls_back_to_cpu(monkeypatch, tmp_path: Path) -> None:
    calls: list[list[str]] = []

    class FakeSessionOptions:
        intra_op_num_threads = 1
        inter_op_num_threads = 1
        graph_optimization_level = None

    class FakeSession:
        def __init__(self, _path: str, sess_options=None, providers=None) -> None:
            calls.append(list(providers or []))
            if providers and providers[0] != "CPUExecutionProvider":
                raise RuntimeError("DML init failed")

        def get_providers(self) -> list[str]:
            return ["CPUExecutionProvider"]

    fake_ort = types.SimpleNamespace(
        SessionOptions=FakeSessionOptions,
        GraphOptimizationLevel=types.SimpleNamespace(ORT_ENABLE_ALL=99),
        InferenceSession=FakeSession,
        get_available_providers=lambda: ["DmlExecutionProvider", "CPUExecutionProvider"],
    )
    monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort)

    sess, active = create_ort_session(tmp_path / "model.onnx", mode="background", prefer_gpu=True)
    assert active == "CPUExecutionProvider"
    assert calls[0][0] == "DmlExecutionProvider"
    assert calls[-1] == ["CPUExecutionProvider"]
    assert sess is not None


class _FakeEncoding:
    def __init__(self, length: int) -> None:
        self.ids = list(range(1, length + 1))
        self.attention_mask = [1] * length
        self.type_ids = [0] * length


class _FakeTokenizer:
    @classmethod
    def from_file(cls, _path: str) -> "_FakeTokenizer":
        return cls()

    def enable_truncation(self, max_length: int) -> None:
        self.max_length = max_length

    def token_to_id(self, tok: str) -> int | None:
        return 0 if tok == "<pad>" else None

    def enable_padding(self, pad_id: int, pad_token: str) -> None:
        self.pad_id = pad_id

    def encode_batch(self, items):
        lens = []
        for item in items:
            s = item[0] + " " + item[1] if isinstance(item, tuple) else str(item)
            lens.append(max(2, min(16, len(s))))
        max_len = max(lens) if lens else 0
        out = []
        for ln in lens:
            enc = _FakeEncoding(ln)
            pad_n = max_len - ln
            enc.ids = enc.ids + [0] * pad_n
            enc.attention_mask = enc.attention_mask + [0] * pad_n
            enc.type_ids = enc.type_ids + [0] * pad_n
            out.append(enc)
        return out


def test_onnx_local_provider_length_bucket_mrl_and_idle_unload(monkeypatch, tmp_path: Path) -> None:
    model_dir = tmp_path / "model"
    model_dir.mkdir()
    (model_dir / "model_int8.onnx").write_bytes(b"fake")
    (model_dir / "tokenizer.json").write_text("{}", encoding="utf-8")

    class FakeEmbedSession:
        def get_outputs(self):
            return [types.SimpleNamespace(name="sentence_embedding")]

        def run(self, _names, feed):
            ids = feed["input_ids"]
            B = ids.shape[0]
            # Deterministic vector encoding first-dim from sequence length so order bugs surface
            vecs = np.zeros((B, 768), dtype=np.float32)
            for i in range(B):
                vecs[i, 0] = float(feed["attention_mask"][i].sum())
                vecs[i, 1] = 1.0
            return [vecs]

    monkeypatch.setitem(sys.modules, "tokenizers", types.SimpleNamespace(Tokenizer=_FakeTokenizer))
    monkeypatch.setattr(
        "paperforge.embedding.providers.onnx_local.create_ort_session",
        lambda *_a, **_kw: (FakeEmbedSession(), "CPUExecutionProvider"),
    )

    provider = OnnxLocalEmbeddingProvider(
        model_dir=model_dir,
        dimension=512,
        batch_size=2,
        idle_unload_s=0.15,
    )
    texts = ["very long sentence for bucketing", "hi", "medium length text"]
    vecs = provider.encode(texts)
    assert len(vecs) == 3
    assert all(len(v) == 512 for v in vecs)
    # Verify MRL L2 normalization and that order matches original inputs (long, short, medium)
    for v in vecs:
        assert abs(float(np.linalg.norm(v)) - 1.0) < 1e-5
    assert vecs[0][0] > vecs[1][0]  # long > short
    assert vecs[2][0] > vecs[1][0]  # medium > short
    assert provider.active_provider == "CPUExecutionProvider"

    time.sleep(0.3)
    assert provider._sess is None  # idle-unloaded cleanly


def test_onnx_local_reranker_protocol_and_fail_open(monkeypatch, tmp_path: Path) -> None:
    rr_missing = OnnxLocalReranker(model_dir=tmp_path / "absent")
    assert callable(getattr(rr_missing, "rerank", None))
    cands = [{"unit_id": "a", "text": "first"}, {"unit_id": "b", "text": "second"}]
    assert rr_missing.rerank("query", cands, limit=2) == cands

    rr_dir = tmp_path / "rr"
    rr_dir.mkdir()
    (rr_dir / "model_int8.onnx").write_bytes(b"fake")
    (rr_dir / "tokenizer.json").write_text("{}", encoding="utf-8")

    class FakeRerankSession:
        def get_inputs(self):
            return [
                types.SimpleNamespace(name="input_ids"),
                types.SimpleNamespace(name="attention_mask"),
                types.SimpleNamespace(name="token_type_ids"),
            ]

        def get_outputs(self):
            return [types.SimpleNamespace(name="logits")]

        def run(self, _names, feed):
            B = feed["input_ids"].shape[0]
            # Score second item higher than first
            return [np.array([[0.1], [2.5], [0.5]][:B], dtype=np.float32)]

    monkeypatch.setitem(sys.modules, "tokenizers", types.SimpleNamespace(Tokenizer=_FakeTokenizer))
    monkeypatch.setattr(
        "paperforge.retrieval.onnx_reranker.create_ort_session",
        lambda *_a, **_kw: (FakeRerankSession(), "CPUExecutionProvider"),
    )

    rr = OnnxLocalReranker(model_dir=rr_dir, top_n=2, idle_unload_s=0)
    out = rr.rerank("PEMF", [{"unit_id": "a", "text": "a"}, {"unit_id": "b", "text": "b"}, {"unit_id": "c", "text": "c"}], limit=3)
    assert [x["unit_id"] for x in out] == ["b", "c", "a"]
    assert out[0]["rerank_score"] == pytest.approx(2.5, abs=1e-4)


def test_resolve_embedding_provider_onnx_local(monkeypatch, tmp_path: Path) -> None:
    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "paperforge.json").write_text(
        '{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"vector_db_provider_type":"onnx_local","vector_db_api_model":"onnx-community/gte-multilingual-base"}',
        encoding="utf-8",
    )
    monkeypatch.setattr("paperforge.embedding.providers._config_provider", None, raising=False)
    monkeypatch.setattr("paperforge.embedding.providers.get_provider_type", lambda _v: "onnx_local")
    monkeypatch.setattr("paperforge.embedding._config.get_api_dimensions", lambda _v: 512)
    prereq = check_embedding_provider_prereqs(vault)
    assert prereq["ok"] is True
    prov = resolve_embedding_provider(vault)
    assert isinstance(prov, OnnxLocalEmbeddingProvider)
    assert prov.dimension == 512


def test_onnx_local_disables_tokenizers_parallelism(monkeypatch, tmp_path: Path) -> None:
    import os

    monkeypatch.delenv("TOKENIZERS_PARALLELISM", raising=False)
    model_dir = tmp_path / "m"
    model_dir.mkdir()
    (model_dir / "model_int8.onnx").write_bytes(b"fake")
    (model_dir / "tokenizer.json").write_text("{}", encoding="utf-8")

    class FakeTokenizer:
        @classmethod
        def from_file(cls, _path: str):
            return cls()

        def enable_truncation(self, max_length: int) -> None:
            pass

        def token_to_id(self, _tok: str):
            return 0

        def enable_padding(self, pad_id: int, pad_token: str) -> None:
            pass

    class FakeSess:
        def get_outputs(self):
            return [types.SimpleNamespace(name="sentence_embedding")]

        def get_inputs(self):
            return []

    monkeypatch.setitem(sys.modules, "tokenizers", types.SimpleNamespace(Tokenizer=FakeTokenizer))
    monkeypatch.setattr(
        "paperforge.embedding.providers.onnx_local.create_ort_session",
        lambda *_a, **_kw: (FakeSess(), "CPUExecutionProvider"),
    )

    prov = OnnxLocalEmbeddingProvider(model_dir=model_dir, idle_unload_s=0)
    with prov._lock:
        prov._ensure_loaded_locked()
    assert os.environ.get("TOKENIZERS_PARALLELISM") == "false"
