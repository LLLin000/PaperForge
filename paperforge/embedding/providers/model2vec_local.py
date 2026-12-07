"""Ultra-fast pure-NumPy memory-mapped Model2Vec local embedding provider.

Runs ``minishlab/potion-multilingual-128M`` (101 languages, 256-d) at
10,000+ chunks/sec on ordinary laptop CPUs with zero extra runtime packages
beyond ``numpy`` and ``tokenizers`` and zero 512-token truncation.
"""

from __future__ import annotations

import json
import os
import struct
import threading
import weakref
from pathlib import Path
from typing import Any

import numpy as np

from paperforge.core.io import write_bytes_atomic
from paperforge.embedding._config import LOCAL_FAST_DIM, LOCAL_FAST_MODEL_ID
from paperforge.embedding.providers.base import EmbeddingProvider
from paperforge.embedding.providers.onnx_local import default_models_root

DEFAULT_IDLE_UNLOAD_S = 300.0
FP16_MATRIX_FILENAME = "embeddings.fp16.npy"
SAFETENSORS_FILENAME = "model.safetensors"


def load_safetensors_matrix(path: Path) -> np.ndarray:
    """Read the 2-D embedding matrix from a SafeTensors file without extra deps."""
    raw = Path(path).read_bytes()
    if len(raw) < 8:
        raise ValueError(f"Invalid safetensors file (too short): {path}")
    header_len = struct.unpack("<Q", raw[:8])[0]
    if header_len <= 0 or 8 + header_len > len(raw):
        raise ValueError(f"Corrupt safetensors header in {path}")
    header = json.loads(raw[8 : 8 + header_len].decode("utf-8"))
    if not isinstance(header, dict):
        raise ValueError(f"Invalid safetensors JSON header in {path}")

    candidates: list[tuple[int, str, dict[str, Any]]] = []
    for k, meta in header.items():
        if k == "__metadata__" or not isinstance(meta, dict):
            continue
        shape = meta.get("shape")
        if isinstance(shape, list) and len(shape) == 2:
            priority = 0 if "embed" in k.lower() or "weight" in k.lower() else 1
            candidates.append((priority, k, meta))
    if not candidates:
        raise ValueError(f"No 2-D embedding tensor found in {path}")
    candidates.sort(key=lambda item: (item[0], -int(item[2]["shape"][0])))
    _, _tname, meta = candidates[0]

    dtype_map = {
        "F32": np.float32,
        "F16": np.float16,
        "BF16": np.uint16,
    }
    st_dtype = str(meta.get("dtype") or "F32").upper()
    if st_dtype not in dtype_map:
        raise ValueError(f"Unsupported safetensors dtype {st_dtype!r} in {path}")
    start, end = meta["data_offsets"]
    base = 8 + header_len
    buf = memoryview(raw)[base + int(start) : base + int(end)]
    arr = np.frombuffer(buf, dtype=dtype_map[st_dtype]).reshape(
        tuple(int(d) for d in meta["shape"])
    )
    if st_dtype == "BF16":
        # Convert BF16 -> FP32 by shifting upper 16 bits into IEEE754 float32
        u32 = arr.astype(np.uint32) << 16
        return u32.view(np.float32)
    return np.array(arr, copy=True)


def compact_safetensors_to_fp16_npy(src: Path, dst: Path) -> Path:
    """Compact FP32/BF16 safetensors (~512 MB) into mmap-friendly FP16 .npy (~256 MB)."""
    import io

    mat = load_safetensors_matrix(src).astype(np.float16, copy=False)
    buf = io.BytesIO()
    np.save(buf, mat, allow_pickle=False)
    write_bytes_atomic(dst, buf.getvalue())
    return dst


def resolve_fast_model_paths(
    *,
    model_dir: Path | None = None,
    model_id: str = LOCAL_FAST_MODEL_ID,
) -> tuple[Path, Path]:
    """Resolve ``(matrix_path, tokenizer_json_path)`` for Model2Vec inference."""
    env_dir = os.environ.get("PAPERFORGE_FAST_EMBED_DIR", "").strip()
    root = model_dir or (
        Path(env_dir).expanduser().resolve()
        if env_dir
        else default_models_root() / model_id
    )
    tok_path = root / "tokenizer.json"
    fp16_path = root / FP16_MATRIX_FILENAME
    if fp16_path.is_file():
        return fp16_path, tok_path
    st_path = root / SAFETENSORS_FILENAME
    if st_path.is_file():
        return st_path, tok_path
    return fp16_path, tok_path


class Model2VecEmbeddingProvider(EmbeddingProvider):
    """Memory-mapped Model2Vec static embedding provider (10k+ chunks/sec on CPU)."""

    def __init__(
        self,
        vault: Path | None = None,
        *,
        model_dir: Path | None = None,
        model_id: str = LOCAL_FAST_MODEL_ID,
        dimension: int = LOCAL_FAST_DIM,
        idle_unload_s: float = DEFAULT_IDLE_UNLOAD_S,
    ) -> None:
        self._vault = vault
        self._model_dir = model_dir
        self._model_id = model_id
        self._target_dim = int(dimension) if dimension and dimension > 0 else LOCAL_FAST_DIM
        self._idle_unload_s = float(idle_unload_s)

        self._lock = threading.Lock()
        self._matrix: np.ndarray | None = None
        self._tokenizer: Any = None
        self._active_ep: str = ""
        self._unload_timer: threading.Timer | None = None

    @property
    def model_name(self) -> str:
        return self._model_id

    @property
    def dimension(self) -> int:
        return self._target_dim

    @property
    def active_provider(self) -> str:
        return self._active_ep or "Model2Vec-CPU (mmap-FP16)"

    def _cancel_timer_locked(self) -> None:
        if self._unload_timer is not None:
            self._unload_timer.cancel()
            self._unload_timer = None

    def _arm_timer_locked(self) -> None:
        self._cancel_timer_locked()
        if self._idle_unload_s <= 0:
            return
        self_ref = weakref.ref(self)

        def _on_idle() -> None:
            inst = self_ref()
            if inst is not None:
                inst.unload()

        timer = threading.Timer(self._idle_unload_s, _on_idle)
        timer.daemon = True
        timer.start()
        self._unload_timer = timer

    def unload(self) -> None:
        """Release mmap handle and tokenizer when idle."""
        with self._lock:
            self._cancel_timer_locked()
            mat = self._matrix
            self._matrix = None
            if mat is not None:
                mmap_obj = getattr(mat, "_mmap", None)
                if mmap_obj is not None:
                    try:
                        mmap_obj.close()
                    except Exception:  # noqa: BLE001
                        pass
            self._tokenizer = None
            self._active_ep = ""

    def _ensure_loaded_locked(self) -> tuple[np.ndarray, Any]:
        if self._matrix is not None and self._tokenizer is not None:
            return self._matrix, self._tokenizer

        mat_path, tok_path = resolve_fast_model_paths(
            model_dir=self._model_dir,
            model_id=self._model_id,
        )
        if not mat_path.is_file() or not tok_path.is_file():
            raise FileNotFoundError(
                f"Fast local Model2Vec artifacts missing in {mat_path.parent} "
                f"(expected {mat_path.name} and {tok_path.name})."
            )

        from tokenizers import Tokenizer

        tok = Tokenizer.from_file(str(tok_path))
        tok.no_truncation()
        tok.no_padding()

        if mat_path.suffix.lower() == ".npy":
            mat = np.load(str(mat_path), mmap_mode="r")
            ep_label = "Model2Vec-CPU (mmap-FP16)"
        else:
            mat = load_safetensors_matrix(mat_path)
            ep_label = "Model2Vec-CPU (FP16-RAM)"

        self._matrix = mat
        self._tokenizer = tok
        self._active_ep = ep_label
        return mat, tok

    def _encode_texts_locked(
        self, mat: np.ndarray, tok: Any, texts: list[str]
    ) -> list[list[float]]:
        if not texts:
            return []
        clean = [str(t or "") for t in texts]
        encs = tok.encode_batch(clean, add_special_tokens=False)
        model_dim = int(mat.shape[1])
        out_dim = min(self._target_dim, model_dim)
        vocab_size = int(mat.shape[0])

        n = len(clean)
        out = np.zeros((n, out_dim), dtype=np.float32)
        for idx, enc in enumerate(encs):
            ids = enc.ids
            if not ids:
                continue
            arr = np.asarray(ids, dtype=np.int64)
            if arr.max() >= vocab_size or arr.min() < 0:
                np.clip(arr, 0, vocab_size - 1, out=arr)
            out[idx] = mat[arr, :out_dim].sum(axis=0, dtype=np.float32) / len(arr)

        norms = np.linalg.norm(out, axis=1, keepdims=True)
        norms = np.where(norms > 1e-12, norms, 1.0)
        out = out / norms
        return out.tolist()

    def encode_single(self, text: str) -> list[float]:
        return self.encode([text])[0]

    def encode(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        with self._lock:
            self._cancel_timer_locked()
            try:
                mat, tok = self._ensure_loaded_locked()
                return self._encode_texts_locked(mat, tok, texts)
            finally:
                self._arm_timer_locked()

    def encode_batch(self, texts: list[str]) -> list[list[float]]:
        return self.encode(texts)
