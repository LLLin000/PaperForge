"""Unit tests for Model2Vec fast local provider and Stage-2 semantic reranker."""

from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

from paperforge.embedding.local_model_manager import (
    get_local_model_status,
    install_local_model,
)
from paperforge.embedding.providers.model2vec_local import (
    Model2VecEmbeddingProvider,
    compact_safetensors_to_fp16_npy,
    load_safetensors_matrix,
)
from paperforge.retrieval.onnx_reranker import (
    OnnxBiEncoderReranker,
    resolve_default_local_reranker,
)


def _write_fake_safetensors(path: Path, mat: np.ndarray, key: str = "embeddings") -> None:
    raw = mat.astype(np.float32).tobytes()
    header = json.dumps(
        {
            key: {
                "dtype": "F32",
                "shape": list(mat.shape),
                "data_offsets": [0, len(raw)],
            }
        }
    ).encode("utf-8")
    path.write_bytes(struct.pack("<Q", len(header)) + header + raw)


def _write_minimal_tokenizer(path: Path) -> None:
    from tokenizers import Tokenizer
    from tokenizers.models import WordLevel
    from tokenizers.pre_tokenizers import Whitespace

    vocab = {"<pad>": 0, "<unk>": 1, "hpv16": 2, "methylation": 3, "cervical": 4, "cancer": 5}
    tok = Tokenizer(WordLevel(vocab=vocab, unk_token="<unk>"))
    tok.pre_tokenizer = Whitespace()
    tok.save(str(path))


def test_safetensors_parse_compact_and_model2vec_encode(tmp_path: Path) -> None:
    mdir = tmp_path / "potion-multilingual-128M"
    mdir.mkdir(parents=True)
    rng = np.random.default_rng(42)
    mat = rng.normal(size=(16, 256)).astype(np.float32)
    st_path = mdir / "model.safetensors"
    fp16_path = mdir / "embeddings.fp16.npy"
    tok_path = mdir / "tokenizer.json"

    _write_fake_safetensors(st_path, mat)
    _write_minimal_tokenizer(tok_path)

    parsed = load_safetensors_matrix(st_path)
    assert parsed.shape == (16, 256)
    np.testing.assert_allclose(parsed, mat, atol=1e-5)

    compact_safetensors_to_fp16_npy(st_path, fp16_path)
    st_path.unlink()
    assert fp16_path.is_file()

    prov = Model2VecEmbeddingProvider(model_dir=mdir, dimension=256, idle_unload_s=0.0)
    assert prov.dimension == 256
    assert "Model2Vec" in prov.active_provider

    vecs = prov.encode_batch(["hpv16 methylation", "cervical cancer", ""])
    assert len(vecs) == 3
    assert len(vecs[0]) == 256
    assert abs(float(np.linalg.norm(vecs[0])) - 1.0) < 1e-4
    # Empty text yields deterministic zero vector (norm=0)
    assert all(abs(x) < 1e-6 for x in vecs[2])

    single = prov.encode_single("hpv16 methylation")
    np.testing.assert_allclose(single, vecs[0], atol=1e-5)
    prov.unload()
    assert prov._matrix is None


def test_install_local_model_fast_compacts_safetensors(tmp_path: Path, monkeypatch) -> None:
    mdir = tmp_path / "models" / "potion-multilingual-128M"
    _write_minimal_tokenizer(tmp_path / "src_tok.json")
    mat = np.ones((8, 256), dtype=np.float32)
    _write_fake_safetensors(tmp_path / "src_st.safetensors", mat)

    def _fake_download(url: str, dest: Path, prior: int, total: int, emit) -> int:
        if dest.name == "tokenizer.json":
            data = (tmp_path / "src_tok.json").read_bytes()
        else:
            data = (tmp_path / "src_st.safetensors").read_bytes()
        dest.write_bytes(data)
        return len(data)

    monkeypatch.setattr("paperforge.embedding.local_model_manager._download_one_artifact", _fake_download)
    monkeypatch.setattr(
        "paperforge.embedding.local_model_manager._rank_endpoints_fast",
        lambda eps, **kw: ["https://hf-mirror.com"],
    )

    res = install_local_model(model_dir=mdir, model_id="potion-multilingual-128M")
    assert res["status"] == "ready"
    assert res["model_id"] == "potion-multilingual-128M"
    assert (mdir / "embeddings.fp16.npy").is_file()
    assert not (mdir / "model.safetensors").exists()

    st = get_local_model_status(model_dir=mdir, model_id="potion-multilingual-128M")
    assert st["status"] == "ready"


def test_bi_encoder_reranker_blends_and_fails_open(tmp_path: Path) -> None:
    cands = [
        {"unit_id": "u1", "text": "unrelated carrot nutrition", "score": 0.9},
        {"unit_id": "u2", "text": "hpv16 methylation promotes cervical cancer", "score": 0.4},
    ]

    # Fail-open when model dir has no artifacts
    missing_rr = OnnxBiEncoderReranker(model_dir=tmp_path / "missing")
    out_fail_open = missing_rr.rerank("hpv16 cervical cancer", cands, limit=2)
    assert [c["unit_id"] for c in out_fail_open] == ["u1", "u2"]

    # Mocked provider promotes u2 above u1
    class _FakeProv:
        def encode(self, texts: list[str]) -> list[list[float]]:
            # texts = [query, doc1, doc2]
            return [
                [1.0, 0.0],
                [0.0, 1.0],
                [1.0, 0.0],
            ]

    rr = OnnxBiEncoderReranker(model_dir=tmp_path)
    rr._provider = _FakeProv()
    out = rr.rerank("hpv16", cands, limit=2)
    assert out[0]["unit_id"] == "u2"
    assert "rerank_score" in out[0]


def test_resolve_default_local_reranker_respects_disable_env(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("PAPERFORGE_DISABLE_LOCAL_RERANK", "1")
    assert resolve_default_local_reranker(tmp_path) is None


def test_resolve_embedding_provider_reuses_singleton_and_uses_mmap_across_threads(
    tmp_path: Path, monkeypatch
) -> None:
    from concurrent.futures import ThreadPoolExecutor

    from paperforge.embedding._config import LOCAL_FAST_ENDPOINT, LOCAL_FAST_HF_REPO
    from paperforge.embedding.providers import (
        clear_local_provider_cache,
        resolve_embedding_provider,
    )

    mdir = tmp_path / "models" / "potion-multilingual-128M"
    mdir.mkdir(parents=True)
    rng = np.random.default_rng(7)
    mat = rng.normal(size=(16, 256)).astype(np.float16)
    np.save(mdir / "embeddings.fp16.npy", mat, allow_pickle=False)
    _write_minimal_tokenizer(mdir / "tokenizer.json")

    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "paperforge.json").write_text(
        json.dumps(
            {
                "schema_version": 2,
                "local_embedding_enabled": True,
                "vector_db_provider_type": "onnx_local",
                "vector_db_api_base": LOCAL_FAST_ENDPOINT,
                "vector_db_api_model": LOCAL_FAST_HF_REPO,
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setenv("PAPERFORGE_FAST_EMBED_DIR", str(mdir))
    clear_local_provider_cache()
    try:
        def _worker(_idx: int):
            p = resolve_embedding_provider(vault)
            vecs = p.encode(["hpv16 methylation"])
            return p, vecs

        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(_worker, range(40)))

        providers = [r[0] for r in results]
        first = providers[0]
        assert all(p is first for p in providers)
        assert isinstance(first._matrix, np.memmap)
        assert len(results[0][1][0]) == 256
    finally:
        clear_local_provider_cache()


def test_local_query_worker_open_stdin_does_not_deadlock(
    tmp_path: Path, monkeypatch
) -> None:
    """Regression: background stdin reader thread must not deadlock numpy import."""
    import os
    import subprocess
    import sys

    from paperforge.embedding._config import (
        LOCAL_FAST_ENDPOINT,
        LOCAL_FAST_HF_REPO,
    )

    mdir = tmp_path / "models" / "potion-multilingual-128M"
    mdir.mkdir(parents=True)
    rng = np.random.default_rng(11)
    mat = rng.normal(size=(16, 256)).astype(np.float16)
    np.save(mdir / "embeddings.fp16.npy", mat, allow_pickle=False)
    _write_minimal_tokenizer(mdir / "tokenizer.json")

    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "paperforge.json").write_text(
        json.dumps(
            {
                "schema_version": 2,
                "local_embedding_enabled": True,
                "vector_db_provider_type": "onnx_local",
                "vector_db_api_base": LOCAL_FAST_ENDPOINT,
                "vector_db_api_model": LOCAL_FAST_HF_REPO,
            }
        ),
        encoding="utf-8",
    )

    env = dict(os.environ)
    env["PAPERFORGE_FAST_EMBED_DIR"] = str(mdir)
    proc = subprocess.Popen(
        [sys.executable, "-m", "paperforge.embedding.local_query_worker"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write(
            json.dumps({"id": 1, "cmd": "warmup", "vault": str(vault)}) + "\n"
        )
        proc.stdin.flush()
        line1 = proc.stdout.readline()
        assert line1, f"worker exited early: {proc.stderr.read() if proc.stderr else ''}"
        resp1 = json.loads(line1)
        assert resp1["ok"] is True

        proc.stdin.write(json.dumps({"id": 2, "cmd": "shutdown"}) + "\n")
        proc.stdin.flush()
        line2 = proc.stdout.readline()
        assert json.loads(line2)["ok"] is True
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
