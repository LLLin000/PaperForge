"""Atomic background installer and status reader for the stock local ONNX model."""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

from paperforge.core.io import write_bytes_atomic
from paperforge.embedding._config import LOCAL_ONNX_HF_REPO, LOCAL_ONNX_MODEL_ID

_STATE_FILENAME = ".install-state.json"
_ARTIFACTS: tuple[tuple[str, str], ...] = (
    ("tokenizer.json", "tokenizer.json"),
    ("onnx/model_int8.onnx", "model_int8.onnx"),
)
_STALE_DOWNLOAD_SECONDS = 180.0


def resolve_local_model_dir(model_dir: Path | None = None) -> Path:
    if model_dir is not None:
        return Path(model_dir)
    env_dir = os.environ.get("PAPERFORGE_ONNX_EMBED_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    root_override = os.environ.get("PAPERFORGE_MODELS_DIR", "").strip()
    root = (
        Path(root_override).expanduser().resolve()
        if root_override
        else Path.home() / ".paperforge" / "models"
    )
    return root / LOCAL_ONNX_MODEL_ID


def _read_install_state(model_dir: Path) -> dict[str, Any]:
    state_path = model_dir / _STATE_FILENAME
    if not state_path.is_file():
        return {}
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError, TypeError):
        return {}


def _write_install_state(model_dir: Path, state: dict[str, Any]) -> None:
    model_dir.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(state, ensure_ascii=False, indent=2).encode("utf-8")
    write_bytes_atomic(model_dir / _STATE_FILENAME, payload)


def get_local_model_status(model_dir: Path | None = None) -> dict[str, Any]:
    """Fast (<2ms) read-only status check for the stock local ONNX model."""
    target_dir = resolve_local_model_dir(model_dir)
    onnx_path = target_dir / "model_int8.onnx"
    tok_path = target_dir / "tokenizer.json"
    saved = _read_install_state(target_dir)

    if onnx_path.is_file() and tok_path.is_file():
        try:
            total = onnx_path.stat().st_size + tok_path.stat().st_size
        except OSError:
            total = 0
        if onnx_path.stat().st_size > 0 and tok_path.stat().st_size > 0:
            return {
                "status": "ready",
                "model_id": LOCAL_ONNX_MODEL_ID,
                "hf_repo": LOCAL_ONNX_HF_REPO,
                "model_dir": str(target_dir),
                "total_bytes": total,
                "downloaded_bytes": total,
                "progress_pct": 100.0,
                "error": "",
                "active_ep": str(saved.get("active_ep") or ""),
                "updated_at": float(saved.get("updated_at") or time.time()),
            }

    saved_status = str(saved.get("status") or "").strip().lower()
    updated_at = float(saved.get("updated_at") or 0.0)
    if saved_status == "downloading":
        if updated_at > 0 and (time.time() - updated_at) <= _STALE_DOWNLOAD_SECONDS:
            return {
                "status": "downloading",
                "model_id": LOCAL_ONNX_MODEL_ID,
                "hf_repo": LOCAL_ONNX_HF_REPO,
                "model_dir": str(target_dir),
                "total_bytes": int(saved.get("total_bytes") or 0),
                "downloaded_bytes": int(saved.get("downloaded_bytes") or 0),
                "progress_pct": float(saved.get("progress_pct") or 0.0),
                "error": "",
                "active_ep": "",
                "updated_at": updated_at,
            }
        return {
            "status": "error",
            "model_id": LOCAL_ONNX_MODEL_ID,
            "hf_repo": LOCAL_ONNX_HF_REPO,
            "model_dir": str(target_dir),
            "total_bytes": int(saved.get("total_bytes") or 0),
            "downloaded_bytes": int(saved.get("downloaded_bytes") or 0),
            "progress_pct": float(saved.get("progress_pct") or 0.0),
            "error": "Model download was interrupted before completion.",
            "active_ep": "",
            "updated_at": updated_at,
        }

    if saved_status == "error":
        return {
            "status": "error",
            "model_id": LOCAL_ONNX_MODEL_ID,
            "hf_repo": LOCAL_ONNX_HF_REPO,
            "model_dir": str(target_dir),
            "total_bytes": int(saved.get("total_bytes") or 0),
            "downloaded_bytes": int(saved.get("downloaded_bytes") or 0),
            "progress_pct": float(saved.get("progress_pct") or 0.0),
            "error": str(saved.get("error") or "Local model installation failed."),
            "active_ep": "",
            "updated_at": updated_at,
        }

    return {
        "status": "not_installed",
        "model_id": LOCAL_ONNX_MODEL_ID,
        "hf_repo": LOCAL_ONNX_HF_REPO,
        "model_dir": str(target_dir),
        "total_bytes": 0,
        "downloaded_bytes": 0,
        "progress_pct": 0.0,
        "error": "",
        "active_ep": "",
        "updated_at": 0.0,
    }


def _resolve_endpoints(endpoints: tuple[str, ...] | list[str] | None) -> list[str]:
    if endpoints:
        return [str(ep).rstrip("/") for ep in endpoints if str(ep).strip()]
    env_ep = os.environ.get("HF_ENDPOINT", "").strip().rstrip("/")
    defaults = ["https://huggingface.co", "https://hf-mirror.com"]
    if env_ep:
        return [env_ep] + [ep for ep in defaults if ep != env_ep]
    return defaults


def _download_one_artifact(
    url: str,
    dest: Path,
    prior_bytes: int,
    est_total_bytes: int,
    emit_progress: Callable[[int, int], None],
) -> int:
    part = dest.with_name(f".{dest.name}.part")
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "PaperForge/2.0 (local-onnx-installer)"},
    )
    downloaded_this = 0
    last_emit_t = time.monotonic()
    last_emit_bytes = 0
    with urllib.request.urlopen(req, timeout=30.0) as resp:
        hdr_len = resp.headers.get("Content-Length")
        this_len = int(hdr_len) if hdr_len and str(hdr_len).isdigit() else 0
        total_bytes = max(est_total_bytes, prior_bytes + this_len)
        dest.parent.mkdir(parents=True, exist_ok=True)
        with part.open("wb") as fh:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                fh.write(chunk)
                downloaded_this += len(chunk)
                now = time.monotonic()
                if now - last_emit_t >= 0.45 or (downloaded_this - last_emit_bytes) >= 2 * 1024 * 1024:
                    emit_progress(prior_bytes + downloaded_this, total_bytes)
                    last_emit_t = now
                    last_emit_bytes = downloaded_this
            fh.flush()
            os.fsync(fh.fileno())
    if downloaded_this == 0:
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass
        raise RuntimeError(f"Empty download received from {url}")
    os.replace(part, dest)
    emit_progress(prior_bytes + downloaded_this, max(est_total_bytes, prior_bytes + downloaded_this))
    return downloaded_this


def install_local_model(
    *,
    model_dir: Path | None = None,
    progress_cb: Callable[[dict[str, Any]], None] | None = None,
    endpoints: tuple[str, ...] | list[str] | None = None,
) -> dict[str, Any]:
    """Download stock gte-multilingual-base INT8 ONNX artifacts atomically with mirror failover."""
    target_dir = resolve_local_model_dir(model_dir)
    current = get_local_model_status(target_dir)
    if current["status"] == "ready":
        if progress_cb is not None:
            progress_cb(current)
        return current

    target_dir.mkdir(parents=True, exist_ok=True)
    # Approximate combined size (~340 MB) used only until Content-Length headers arrive
    est_total = 345 * 1024 * 1024
    last_pct_written = -1.0

    def _emit(downloaded: int, total: int) -> None:
        nonlocal last_pct_written
        pct = round(min(99.9, (downloaded / max(1, total)) * 100.0), 1)
        state = {
            "status": "downloading",
            "model_id": LOCAL_ONNX_MODEL_ID,
            "hf_repo": LOCAL_ONNX_HF_REPO,
            "model_dir": str(target_dir),
            "total_bytes": int(total),
            "downloaded_bytes": int(downloaded),
            "progress_pct": pct,
            "error": "",
            "active_ep": "",
            "updated_at": time.time(),
        }
        if pct - last_pct_written >= 1.0 or last_pct_written < 0:
            _write_install_state(target_dir, state)
            last_pct_written = pct
        if progress_cb is not None:
            progress_cb(state)

    _emit(0, est_total)
    resolved_eps = _resolve_endpoints(endpoints)

    try:
        downloaded_acc = 0
        for hf_rel, local_name in _ARTIFACTS:
            dest = target_dir / local_name
            if dest.is_file() and dest.stat().st_size > 0:
                downloaded_acc += dest.stat().st_size
                _emit(downloaded_acc, max(est_total, downloaded_acc))
                continue

            last_err: Exception | None = None
            for ep in resolved_eps:
                url = f"{ep}/{LOCAL_ONNX_HF_REPO}/resolve/main/{hf_rel}"
                try:
                    n_bytes = _download_one_artifact(url, dest, downloaded_acc, est_total, _emit)
                    downloaded_acc += n_bytes
                    last_err = None
                    break
                except Exception as exc:  # noqa: BLE001 — try failover endpoint
                    last_err = exc
            if last_err is not None:
                raise last_err

        active_ep = ""
        try:
            from paperforge.embedding.providers.hw_accel import detect_best_ort_providers

            eps = detect_best_ort_providers(prefer_gpu=True)
            active_ep = eps[0] if eps else "CPUExecutionProvider"
        except Exception:  # noqa: BLE001
            active_ep = ""

        final_total = (target_dir / "model_int8.onnx").stat().st_size + (target_dir / "tokenizer.json").stat().st_size
        ready_state = {
            "status": "ready",
            "model_id": LOCAL_ONNX_MODEL_ID,
            "hf_repo": LOCAL_ONNX_HF_REPO,
            "model_dir": str(target_dir),
            "total_bytes": int(final_total),
            "downloaded_bytes": int(final_total),
            "progress_pct": 100.0,
            "error": "",
            "active_ep": active_ep,
            "updated_at": time.time(),
        }
        _write_install_state(target_dir, ready_state)
        if progress_cb is not None:
            progress_cb(ready_state)
        return ready_state
    except Exception as exc:  # noqa: BLE001
        err_state = {
            "status": "error",
            "model_id": LOCAL_ONNX_MODEL_ID,
            "hf_repo": LOCAL_ONNX_HF_REPO,
            "model_dir": str(target_dir),
            "total_bytes": 0,
            "downloaded_bytes": 0,
            "progress_pct": 0.0,
            "error": f"{type(exc).__name__}: {exc}",
            "active_ep": "",
            "updated_at": time.time(),
        }
        _write_install_state(target_dir, err_state)
        if progress_cb is not None:
            progress_cb(err_state)
        raise
