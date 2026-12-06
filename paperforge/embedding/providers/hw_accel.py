"""Hardware-adaptive ONNX Runtime execution-provider & thread-budget helper.

Automatically probes available accelerators on each user's machine in priority
order (CUDA -> CoreML -> DirectML -> OpenVINO -> CPU), applies workload-aware
CPU thread budgets so thin-and-light laptops stay responsive during background
indexing, and fails safely back to CPUExecutionProvider if a hardware EP fails
at session creation time.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any, Literal

_LOG = logging.getLogger(__name__)

_EP_PRIORITY: tuple[str, ...] = (
    "CUDAExecutionProvider",
    "CoreMLExecutionProvider",
    "DmlExecutionProvider",
    "OpenVINOExecutionProvider",
    "CPUExecutionProvider",
)


def compute_thread_budget(
    *,
    mode: Literal["interactive", "background"] = "interactive",
    cpu_count: int | None = None,
) -> int:
    """Compute an appropriate intra-op CPU thread budget for the workload."""
    logical = cpu_count if cpu_count is not None else (os.cpu_count() or 4)
    logical = max(1, int(logical))
    # Estimate physical cores conservatively on SMT/HT laptops.
    phys_est = max(1, logical // 2) if logical >= 4 else logical
    if mode == "background":
        return min(max(2, phys_est // 2), 4) if logical >= 4 else (2 if logical >= 2 else 1)
    return min(max(2, phys_est + 2), 8) if logical >= 2 else 1


def detect_best_ort_providers(
    *,
    prefer_gpu: bool = True,
    available_providers: list[str] | tuple[str, ...] | None = None,
) -> list[str]:
    """Return prioritized ONNX Runtime ExecutionProviders supported on this host."""
    if available_providers is None:
        import onnxruntime as ort

        avail = list(ort.get_available_providers())
    else:
        avail = list(available_providers)

    if not prefer_gpu:
        return ["CPUExecutionProvider"]

    ordered: list[str] = [ep for ep in _EP_PRIORITY if ep in avail]
    if "CPUExecutionProvider" not in ordered:
        ordered.append("CPUExecutionProvider")
    return ordered


def build_ort_session_options(
    *,
    mode: Literal["interactive", "background"] = "interactive",
    cpu_count: int | None = None,
) -> Any:
    """Build tuned ONNX Runtime SessionOptions for interactive or background runs."""
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.intra_op_num_threads = compute_thread_budget(mode=mode, cpu_count=cpu_count)
    so.inter_op_num_threads = 1
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    if mode == "background":
        # Prevent ONNX Runtime CPU memory arena from hoarding buffers across hundreds
        # of papers and triggering `FusedMatMul ... bad allocation` OOM errors.
        so.enable_cpu_mem_arena = False
    return so


def create_ort_session(
    model_path: Path,
    *,
    mode: Literal["interactive", "background"] = "interactive",
    prefer_gpu: bool = True,
) -> tuple[Any, str]:
    """Create an ONNX Runtime InferenceSession with safe CPU fallback.

    Returns ``(session, active_provider_name)``.
    """
    import onnxruntime as ort

    so = build_ort_session_options(mode=mode)
    providers = detect_best_ort_providers(prefer_gpu=prefer_gpu)
    for idx, ep in enumerate(providers):
        subset = providers[idx:]
        try:
            sess = ort.InferenceSession(str(model_path), sess_options=so, providers=subset)
            active_list = sess.get_providers()
            active = active_list[0] if active_list else ep
            return sess, active
        except (RuntimeError, OSError, ValueError) as exc:
            _LOG.warning("ORT EP %s failed for %s (%s); falling back.", ep, model_path.name, exc)
            if ep == "CPUExecutionProvider":
                raise
    sess = ort.InferenceSession(str(model_path), sess_options=so, providers=["CPUExecutionProvider"])
    return sess, "CPUExecutionProvider"


def describe_hardware_acceleration() -> dict[str, Any]:
    """Return host ONNX acceleration diagnostics without mutating vault state."""
    try:
        import onnxruntime as ort

        avail = list(ort.get_available_providers())
    except ImportError as exc:
        return {
            "available": False,
            "error": str(exc),
            "providers": [],
            "recommended_ep": None,
            "interactive_threads": compute_thread_budget(mode="interactive"),
            "background_threads": compute_thread_budget(mode="background"),
        }

    ordered = detect_best_ort_providers(prefer_gpu=True, available_providers=avail)
    return {
        "available": True,
        "providers": avail,
        "ordered_providers": ordered,
        "recommended_ep": ordered[0] if ordered else "CPUExecutionProvider",
        "interactive_threads": compute_thread_budget(mode="interactive"),
        "background_threads": compute_thread_budget(mode="background"),
    }
