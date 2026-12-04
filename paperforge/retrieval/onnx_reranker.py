"""Opt-in hardware-adaptive local ONNX cross-encoder reranker (DS-5 seam).

Implements :class:`paperforge.retrieval.engine.Reranker` with bounded ``top_n``
reranking, idle RAM reclamation, and fail-open fallback to the deterministic R6
rule-ranked order if the model is absent or inference fails.
"""

from __future__ import annotations

import logging
import os
import threading
from pathlib import Path
from typing import Any

from paperforge.embedding.providers.hw_accel import create_ort_session
from paperforge.embedding.providers.onnx_local import default_models_root

_LOG = logging.getLogger(__name__)

DEFAULT_RERANKER_MODEL_ID = "paperforge-reranker-int8"


def resolve_local_reranker_paths(
    *,
    model_dir: Path | None = None,
    model_id: str = DEFAULT_RERANKER_MODEL_ID,
) -> tuple[Path, Path]:
    """Resolve ``(onnx_model_path, tokenizer_json_path)`` for local reranking."""
    env_dir = os.environ.get("PAPERFORGE_ONNX_RERANKER_DIR", "").strip()
    root = model_dir or (Path(env_dir).expanduser().resolve() if env_dir else default_models_root() / model_id)
    tok_path = root / "tokenizer.json"
    for name in ("model_int8.onnx", "model.onnx"):
        cand = root / name
        if cand.is_file():
            return cand, tok_path
    return root / "model_int8.onnx", tok_path


class OnnxLocalReranker:
    """Hardware-adaptive local ONNX cross-encoder implementing ``Reranker``."""

    def __init__(
        self,
        *,
        model_dir: Path | None = None,
        model_id: str = DEFAULT_RERANKER_MODEL_ID,
        top_n: int = 15,
        max_length: int = 384,
        prefer_gpu: bool = True,
        idle_unload_s: float = 180.0,
    ) -> None:
        self._model_dir = model_dir
        self._model_id = model_id
        self._top_n = max(1, int(top_n))
        self._max_length = max(64, int(max_length))
        self._prefer_gpu = prefer_gpu
        self._idle_unload_s = float(idle_unload_s)

        self._lock = threading.Lock()
        self._sess: Any = None
        self._tokenizer: Any = None
        self._input_names: set[str] = set()
        self._output_name: str = "logits"
        self._active_ep: str = ""
        self._unload_timer: threading.Timer | None = None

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
        timer = threading.Timer(self._idle_unload_s, self.unload)
        timer.daemon = True
        timer.start()
        self._unload_timer = timer

    def unload(self) -> None:
        """Release ONNX reranker session and tokenizer when idle."""
        with self._lock:
            self._cancel_timer_locked()
            self._sess = None
            self._tokenizer = None
            self._input_names = set()
            self._active_ep = ""

    def _ensure_loaded_locked(self) -> tuple[Any, Any]:
        if self._sess is not None and self._tokenizer is not None:
            return self._sess, self._tokenizer

        onnx_path, tok_path = resolve_local_reranker_paths(
            model_dir=self._model_dir,
            model_id=self._model_id,
        )
        if not onnx_path.is_file() or not tok_path.is_file():
            raise FileNotFoundError(
                f"Local ONNX reranker artifacts missing in {onnx_path.parent}."
            )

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
            mode="interactive",
            prefer_gpu=self._prefer_gpu,
        )
        self._input_names = {i.name for i in sess.get_inputs()}
        out_names = [o.name for o in sess.get_outputs()]
        self._output_name = "logits" if "logits" in out_names else out_names[0]
        self._sess = sess
        self._tokenizer = tok
        self._active_ep = active_ep
        return sess, tok

    def _score_pairs_locked(self, sess: Any, tok: Any, query: str, docs: list[str]) -> list[float]:
        import numpy as np

        encs = tok.encode_batch([(query, d) for d in docs])
        feed: dict[str, Any] = {
            "input_ids": np.array([e.ids for e in encs], dtype=np.int64),
            "attention_mask": np.array([e.attention_mask for e in encs], dtype=np.int64),
        }
        if "token_type_ids" in self._input_names:
            feed["token_type_ids"] = np.array([e.type_ids for e in encs], dtype=np.int64)
        logits = sess.run([self._output_name], feed)[0]
        return np.asarray(logits, dtype=np.float32).reshape(-1).tolist()

    def rerank(
        self,
        query: str,
        candidates: list[dict[str, Any]],
        *,
        limit: int,
    ) -> list[dict[str, Any]]:
        """Rerank top-N candidates with fail-open fallback to rule-ranked order."""
        safe_limit = max(0, int(limit))
        if safe_limit == 0 or not candidates:
            return []
        if len(candidates) == 1 or not str(query or "").strip():
            return candidates[:safe_limit]

        head_n = min(len(candidates), max(self._top_n, safe_limit))
        head = candidates[:head_n]
        tail = candidates[head_n:]
        docs = [str(c.get("text") or c.get("caption_text") or "") for c in head]

        try:
            with self._lock:
                self._cancel_timer_locked()
                try:
                    sess, tok = self._ensure_loaded_locked()
                    scores = self._score_pairs_locked(sess, tok, query, docs)
                finally:
                    self._arm_timer_locked()
        except (FileNotFoundError, ImportError, RuntimeError, OSError, ValueError) as exc:
            _LOG.warning("OnnxLocalReranker unavailable (%s); preserving R6 order.", exc)
            return candidates[:safe_limit]

        paired = sorted(
            zip(head, scores),
            key=lambda item: float(item[1]),
            reverse=True,
        )
        reranked = [{**item, "rerank_score": round(float(sc), 4)} for item, sc in paired]
        return (reranked + tail)[:safe_limit]
