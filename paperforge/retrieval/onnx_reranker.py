"""Opt-in hardware-adaptive local ONNX cross-encoder reranker (DS-5 seam).

Implements :class:`paperforge.retrieval.engine.Reranker` with bounded ``top_n``
reranking, idle RAM reclamation, and fail-open fallback to the deterministic R6
rule-ranked order if the model is absent or inference fails.
"""

from __future__ import annotations

import logging
import os
import threading
import weakref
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
        self_ref = weakref.ref(self)

        def _on_timeout() -> None:
            inst = self_ref()
            if inst is not None:
                inst.unload()

        timer = threading.Timer(self._idle_unload_s, _on_timeout)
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


class OnnxBiEncoderReranker:
    """Stage-2 precision semantic reranker using local GTE-multilingual ONNX.

    Scores only the top-K Stage-1 (BM25 + Model2Vec) candidates with length-capped
    encoding (``max_length=256``), blending semantic cosine similarity (0.65)
    with Stage-1 R6 score (0.35). Strictly fail-open.
    """

    def __init__(
        self,
        *,
        model_dir: Path | None = None,
        model_id: str = "gte-multilingual-base-int8",
        top_n: int | None = None,
        max_length: int | None = None,
        prefer_gpu: bool = True,
        idle_unload_s: float = 180.0,
    ) -> None:
        self._model_dir = model_dir
        self._model_id = model_id
        self._explicit_top_n = top_n
        self._explicit_max_length = max(64, int(max_length)) if max_length is not None else None
        self._max_length = self._explicit_max_length if self._explicit_max_length is not None else 160
        self._prefer_gpu = prefer_gpu
        self._idle_unload_s = float(idle_unload_s)
        self._provider: Any = None
        self._lock = threading.Lock()

    def _get_provider(self, *, has_gpu: bool = False) -> Any:
        if self._provider is None:
            from paperforge.embedding.providers.onnx_local import (
                OnnxLocalEmbeddingProvider,
            )

            resolved_max_len = (
                self._explicit_max_length
                if self._explicit_max_length is not None
                else (256 if has_gpu else 160)
            )
            self._max_length = resolved_max_len
            self._provider = OnnxLocalEmbeddingProvider(
                model_dir=self._model_dir,
                model_id=self._model_id,
                dimension=768,
                max_length=resolved_max_len,
                batch_size=32,
                mode="interactive",
                prefer_gpu=self._prefer_gpu,
                idle_unload_s=self._idle_unload_s,
            )
        return self._provider

    def rerank(
        self,
        query: str,
        candidates: list[dict[str, Any]],
        *,
        limit: int,
    ) -> list[dict[str, Any]]:
        safe_limit = max(0, int(limit))
        if safe_limit == 0 or not candidates:
            return []
        if len(candidates) == 1 or not str(query or "").strip():
            return candidates[:safe_limit]

        try:
            from paperforge.embedding.providers.hw_accel import (
                detect_best_ort_providers,
            )

            eps = detect_best_ort_providers(prefer_gpu=self._prefer_gpu)
            has_gpu = bool(eps and eps[0] != "CPUExecutionProvider")
        except Exception:  # noqa: BLE001
            has_gpu = False

        budget = (
            self._explicit_top_n
            if self._explicit_top_n is not None
            else (28 if has_gpu else 8)
        )
        head_n = min(len(candidates), max(budget, safe_limit))
        head = candidates[:head_n]
        tail = candidates[head_n:]

        docs = [
            str(
                c.get("text")
                or c.get("chunk_text")
                or c.get("caption_text")
                or c.get("title")
                or ""
            )[:1200]
            for c in head
        ]
        try:
            import numpy as np

            with self._lock:
                prov = self._get_provider(has_gpu=has_gpu)
                vecs = prov.encode([str(query), *docs])
            arr = np.asarray(vecs, dtype=np.float32)
            q_vec = arr[0]
            d_vecs = arr[1:]
            sims = (d_vecs @ q_vec).tolist()
        except (FileNotFoundError, ImportError, RuntimeError, OSError, ValueError) as exc:
            _LOG.warning("OnnxBiEncoderReranker unavailable (%s); preserving R6 order.", exc)
            return candidates[:safe_limit]

        sim_min, sim_max = min(sims), max(sims)
        sim_span = max(sim_max - sim_min, 1e-6)
        r6_raw = [float(c.get("score") or 0.0) for c in head]
        r6_min, r6_max = min(r6_raw), max(r6_raw)
        r6_span = max(r6_max - r6_min, 1e-6)

        scored: list[tuple[dict[str, Any], float, float]] = []
        for item, sim, r6 in zip(head, sims, r6_raw):
            s_norm = (sim - sim_min) / sim_span
            r_norm = (r6 - r6_min) / r6_span
            blended = 0.65 * s_norm + 0.35 * r_norm
            scored.append((item, blended, sim))

        scored.sort(key=lambda x: x[1], reverse=True)
        reranked = [
            {
                **item,
                "rerank_score": round(float(blended), 4),
                "semantic_rerank_sim": round(float(sim), 4),
            }
            for item, blended, sim in scored
        ]
        return (reranked + tail)[:safe_limit]


_WARM_RERANKER_LOCK = threading.Lock()
_WARM_CROSS_RERANKER: OnnxLocalReranker | None = None
_WARM_BI_RERANKER: OnnxBiEncoderReranker | None = None


def resolve_default_local_reranker(vault: Path) -> Any | None:
    """Return a fail-open Stage-2 local reranker when artifacts are installed."""
    if os.environ.get("PAPERFORGE_DISABLE_LOCAL_RERANK", "").strip() == "1":
        return None
    global _WARM_CROSS_RERANKER, _WARM_BI_RERANKER

    ce_onnx, ce_tok = resolve_local_reranker_paths()
    if ce_onnx.is_file() and ce_tok.is_file():
        with _WARM_RERANKER_LOCK:
            if _WARM_CROSS_RERANKER is None:
                _WARM_CROSS_RERANKER = OnnxLocalReranker()
            return _WARM_CROSS_RERANKER

    try:
        from paperforge.embedding._config import (
            get_api_model,
            get_provider_type,
            is_fast_local_model,
        )
        from paperforge.embedding.providers.onnx_local import resolve_local_onnx_paths

        if get_provider_type(vault).strip().lower() == "onnx_local" and is_fast_local_model(
            get_api_model(vault)
        ):
            gte_onnx, gte_tok = resolve_local_onnx_paths()
            if gte_onnx.is_file() and gte_tok.is_file():
                with _WARM_RERANKER_LOCK:
                    if _WARM_BI_RERANKER is None:
                        _WARM_BI_RERANKER = OnnxBiEncoderReranker()
                    return _WARM_BI_RERANKER
    except Exception:  # noqa: BLE001
        return None
    return None
