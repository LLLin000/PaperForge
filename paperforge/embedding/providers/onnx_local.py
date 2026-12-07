"""Hardware-adaptive local ONNX embedding provider (zero cloud API cost).

Supports multilingual encoder-only ONNX models (e.g., PaperForge distilled
``gte-multilingual-base`` INT8), length-bucketed batching, optional MRL
dimension truncation with L2 renormalization, and automatic idle session
unloading to keep memory minimal on thin-and-light laptops.
"""

from __future__ import annotations

import logging
import os
import threading
import weakref
from pathlib import Path
from typing import Any, Literal

from paperforge.embedding.providers.base import EmbeddingProvider
from paperforge.embedding.providers.hw_accel import create_ort_session

_LOG = logging.getLogger(__name__)

DEFAULT_LOCAL_MODEL_ID = "gte-multilingual-base-int8"
DEFAULT_IDLE_UNLOAD_S = 300.0
DEFAULT_MAX_LENGTH = 512


def default_models_root() -> Path:
    """Return user-local model hub directory outside every vault."""
    override = os.environ.get("PAPERFORGE_MODELS_DIR", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    return Path.home() / ".paperforge" / "models"


def resolve_local_onnx_paths(
    *,
    model_dir: Path | None = None,
    model_id: str = DEFAULT_LOCAL_MODEL_ID,
    prefer_gpu: bool = True,
) -> tuple[Path, Path]:
    """Resolve ``(onnx_model_path, tokenizer_json_path)`` for local inference."""
    env_dir = os.environ.get("PAPERFORGE_ONNX_EMBED_DIR", "").strip()
    root = model_dir or (Path(env_dir).expanduser().resolve() if env_dir else default_models_root() / model_id)
    tok_path = root / "tokenizer.json"
    has_gpu = False
    if prefer_gpu:
        try:
            from paperforge.embedding.providers.hw_accel import detect_best_ort_providers

            eps = detect_best_ort_providers(prefer_gpu=True)
            has_gpu = bool(eps and eps[0] != "CPUExecutionProvider")
        except Exception:  # noqa: BLE001
            has_gpu = False
    names = (
        ("model_fp16.onnx", "model_int8.onnx", "paperforge_gte_distill_v2_int8.onnx", "paperforge_gte_distill_v1_int8.onnx", "model.onnx")
        if has_gpu
        else ("model_int8.onnx", "paperforge_gte_distill_v2_int8.onnx", "paperforge_gte_distill_v1_int8.onnx", "model_fp16.onnx", "model.onnx")
    )
    for name in names:
        cand = root / name
        if cand.is_file():
            return cand, tok_path
    return root / "model_int8.onnx", tok_path


class OnnxLocalEmbeddingProvider(EmbeddingProvider):
    """Local ONNX Runtime embedding provider with idle RAM reclamation."""

    def __init__(
        self,
        vault: Path | None = None,
        *,
        model_dir: Path | None = None,
        model_id: str = DEFAULT_LOCAL_MODEL_ID,
        dimension: int = 768,
        max_length: int = DEFAULT_MAX_LENGTH,
        batch_size: int | None = None,
        mode: Literal["interactive", "background"] = "interactive",
        prefer_gpu: bool = True,
        idle_unload_s: float = DEFAULT_IDLE_UNLOAD_S,
    ) -> None:
        self._vault = vault
        self._model_dir = model_dir
        self._model_id = model_id
        self._target_dim = int(dimension) if dimension and dimension > 0 else 768
        self._max_length = max(32, int(max_length))
        self._explicit_batch_size = batch_size is not None
        default_bs = 4 if mode == "background" else 8
        self._batch_size = max(1, int(batch_size if batch_size is not None else default_bs))
        self._mode: Literal["interactive", "background"] = mode
        self._prefer_gpu = prefer_gpu
        self._idle_unload_s = float(idle_unload_s)

        self._lock = threading.Lock()
        self._sess: Any = None
        self._tokenizer: Any = None
        self._active_ep: str = ""
        self._output_name: str = "sentence_embedding"
        self._unload_timer: threading.Timer | None = None

    @property
    def model_name(self) -> str:
        return self._model_id

    @property
    def dimension(self) -> int:
        return self._target_dim

    @property
    def active_provider(self) -> str:
        return self._active_ep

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
        """Release ONNX session and tokenizer from memory when idle."""
        with self._lock:
            self._cancel_timer_locked()
            self._sess = None
            self._tokenizer = None
            self._active_ep = ""

    def _ensure_loaded_locked(self) -> tuple[Any, Any]:
        if self._sess is not None and self._tokenizer is not None:
            return self._sess, self._tokenizer

        onnx_path, tok_path = resolve_local_onnx_paths(
            model_dir=self._model_dir,
            model_id=self._model_id,
            prefer_gpu=self._prefer_gpu,
        )
        if not onnx_path.is_file() or not tok_path.is_file():
            raise FileNotFoundError(
                f"Local ONNX model artifacts missing in {onnx_path.parent} "
                f"(expected {onnx_path.name} and {tok_path.name})."
            )

        # Disable HuggingFace Rust `tokenizers` Rayon thread pool before loading so
        # background ThreadPoolExecutor / Windows worker threads never panic.
        os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
        from tokenizers import Tokenizer

        tok = Tokenizer.from_file(str(tok_path))
        tok.enable_truncation(max_length=self._max_length)
        pad_id = tok.token_to_id("<pad>")
        pad_tok = "<pad>"
        if pad_id is None:
            pad_id = tok.token_to_id("[PAD]")
            pad_tok = "[PAD]"
        if pad_id is None:
            pad_id = 1
        tok.enable_padding(pad_id=pad_id, pad_token=pad_tok)

        sess, active_ep = create_ort_session(
            onnx_path,
            mode=self._mode,
            prefer_gpu=self._prefer_gpu,
        )
        out_names = [o.name for o in sess.get_outputs()]
        self._output_name = "sentence_embedding" if "sentence_embedding" in out_names else out_names[0]
        get_inputs_fn = getattr(sess, "get_inputs", None)
        self._input_names = [inp.name for inp in get_inputs_fn()] if callable(get_inputs_fn) else []
        self._sess = sess
        self._tokenizer = tok
        self._active_ep = active_ep
        if not self._explicit_batch_size and active_ep != "CPUExecutionProvider":
            self._batch_size = max(self._batch_size, 32)
        _LOG.debug("Loaded ONNX embedding %s on %s", onnx_path.name, active_ep)
        return sess, tok

    def _encode_batch_locked(self, sess: Any, tok: Any, texts: list[str]) -> list[list[float]]:
        import numpy as np

        encs = tok.encode_batch(texts)
        input_ids = np.array([e.ids for e in encs], dtype=np.int64)
        attn_mask = np.array([e.attention_mask for e in encs], dtype=np.int64)
        feed: dict[str, Any] = {"input_ids": input_ids, "attention_mask": attn_mask}
        if "token_type_ids" in getattr(self, "_input_names", ()):
            feed["token_type_ids"] = np.zeros_like(input_ids)
        raw = sess.run([self._output_name], feed)[0]
        arr = np.asarray(raw, dtype=np.float32)
        if arr.ndim == 3:
            # Fallback CLS pooling when model emits token embeddings only
            arr = arr[:, 0, :]
        if self._target_dim < arr.shape[1]:
            arr = arr[:, : self._target_dim]
        norms = np.linalg.norm(arr, axis=-1, keepdims=True)
        arr = arr / np.maximum(norms, 1e-12)
        return arr.tolist()

    def encode(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        with self._lock:
            self._cancel_timer_locked()
            try:
                sess, tok = self._ensure_loaded_locked()
                n = len(texts)
                if n <= self._batch_size:
                    return self._encode_batch_locked(sess, tok, texts)

                # Length-bucketed batching preserves exact input order while avoiding wasted padding
                order = sorted(range(n), key=lambda i: len(texts[i]))
                out: list[list[float] | None] = [None] * n
                for start in range(0, n, self._batch_size):
                    idxs = order[start : start + self._batch_size]
                    batch_texts = [texts[i] for i in idxs]
                    try:
                        batch_vecs = self._encode_batch_locked(sess, tok, batch_texts)
                    except RuntimeError as exc:
                        err_low = str(exc).lower()
                        if len(batch_texts) > 1 and (
                            "bad allocation" in err_low
                            or "out of memory" in err_low
                            or "oom" in err_low
                        ):
                            _LOG.warning(
                                "ONNX batch OOM at batch_size=%d (%s); falling back to batch_size=1.",
                                len(batch_texts),
                                exc,
                            )
                            self._batch_size = 1
                            batch_vecs = [
                                self._encode_batch_locked(sess, tok, [txt])[0]
                                for txt in batch_texts
                            ]
                        else:
                            raise
                    for pos, vec in zip(idxs, batch_vecs):
                        out[pos] = vec
                return [v for v in out if v is not None]
            finally:
                self._arm_timer_locked()

    def encode_single(self, text: str) -> list[float]:
        return self.encode([text])[0]
