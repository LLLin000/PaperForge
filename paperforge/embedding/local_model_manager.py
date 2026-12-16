"""Atomic background installer and status reader for the stock local ONNX model."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
import re
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

from paperforge.core.io import require_free_space, write_bytes_atomic
from paperforge.embedding._config import (
    LOCAL_FAST_HF_REPO,
    LOCAL_FAST_MODEL_ID,
    LOCAL_ONNX_HF_REPO,
    LOCAL_ONNX_MODEL_ID,
    get_api_model,
    is_fast_local_model,
)

_STATE_FILENAME = ".install-state.json"
_GTE_ARTIFACTS: tuple[tuple[str, str], ...] = (
    ("tokenizer.json", "tokenizer.json"),
    ("onnx/model_int8.onnx", "model_int8.onnx"),
)
_FAST_ARTIFACTS: tuple[tuple[str, str], ...] = (
    ("tokenizer.json", "tokenizer.json"),
    ("model.safetensors", "model.safetensors"),
)
_STALE_DOWNLOAD_SECONDS = 180.0
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$", re.IGNORECASE)

# Optional pinned SHA-256 manifest keyed by (model_id, local_name).
# Populated via release pinning or overridden by PAPERFORGE_MODEL_SHA256_MANIFEST /
# <model_dir>/checksums.json / HuggingFace X-Linked-Etag LFS SHA-256 header.
MODEL_ARTIFACT_SHA256: dict[tuple[str, str], str] = {}


def _models_root() -> Path:
    root_override = os.environ.get("PAPERFORGE_MODELS_DIR", "").strip()
    if root_override:
        return Path(root_override).expanduser().resolve()
    home_override = os.environ.get("PAPERFORGE_HOME", "").strip()
    if home_override:
        return Path(home_override).expanduser().resolve() / "models"
    return Path.home() / ".paperforge" / "models"


def compute_file_sha256(path: Path) -> str:
    """Stream-compute lowercase hex SHA-256 digest of a file."""
    hasher = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest().lower()


def _normalize_sha256_candidate(raw: str | None) -> str | None:
    if not raw:
        return None
    cleaned = str(raw).strip().strip('"').strip("'").lower()
    if cleaned.startswith("w/"):
        cleaned = cleaned[2:].strip().strip('"').lower()
    if cleaned.startswith("sha256:"):
        cleaned = cleaned[7:].strip().lower()
    return cleaned if _SHA256_HEX_RE.fullmatch(cleaned) else None


def resolve_expected_sha256(
    model_id: str,
    local_name: str,
    *,
    model_dir: Path | None = None,
    manifest_override: dict[str, str] | None = None,
) -> str | None:
    """Resolve an expected SHA-256 digest for a model artifact if pinned.

    Lookup priority:
    1. Explicit ``manifest_override`` dict (``{local_name: sha256}``)
    2. ``PAPERFORGE_MODEL_SHA256_MANIFEST`` JSON file (``{"<model_id>/<local_name>": sha256}`` or ``{local_name: sha256}``)
    3. ``<model_dir>/checksums.json``
    4. Built-in ``MODEL_ARTIFACT_SHA256[(model_id, local_name)]``
    """
    if manifest_override:
        val = manifest_override.get(f"{model_id}/{local_name}") or manifest_override.get(local_name)
        norm = _normalize_sha256_candidate(val)
        if norm:
            return norm

    env_manifest = os.environ.get("PAPERFORGE_MODEL_SHA256_MANIFEST", "").strip()
    if env_manifest:
        mpath = Path(env_manifest).expanduser()
        if mpath.is_file():
            try:
                data = json.loads(mpath.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    val = data.get(f"{model_id}/{local_name}") or data.get(local_name)
                    norm = _normalize_sha256_candidate(val)
                    if norm:
                        return norm
            except (OSError, ValueError, TypeError):
                pass

    if model_dir is not None:
        local_manifest = model_dir / "checksums.json"
        if local_manifest.is_file():
            try:
                data = json.loads(local_manifest.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    val = data.get(f"{model_id}/{local_name}") or data.get(local_name)
                    norm = _normalize_sha256_candidate(val)
                    if norm:
                        return norm
            except (OSError, ValueError, TypeError):
                pass

    return _normalize_sha256_candidate(MODEL_ARTIFACT_SHA256.get((model_id, local_name)))


def verify_file_sha256(path: Path, expected_sha256: str) -> str:
    """Verify *path* matches *expected_sha256*; raise ValueError on mismatch."""
    expected = _normalize_sha256_candidate(expected_sha256)
    if not expected:
        raise ValueError(f"Invalid expected SHA-256 digest: {expected_sha256!r}")
    actual = compute_file_sha256(path)
    if actual != expected:
        raise ValueError(
            f"SHA-256 checksum mismatch for {path.name}: expected {expected}, got {actual}"
        )
    return actual


def resolve_local_model_dir(
    model_dir: Path | None = None,
    *,
    model_id: str | None = None,
) -> Path:
    if model_dir is not None:
        return Path(model_dir)
    if is_fast_local_model(model_id):
        env_fast = os.environ.get("PAPERFORGE_FAST_EMBED_DIR", "").strip()
        if env_fast:
            return Path(env_fast).expanduser().resolve()
        return _models_root() / LOCAL_FAST_MODEL_ID
    env_dir = os.environ.get("PAPERFORGE_ONNX_EMBED_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return _models_root() / (model_id or LOCAL_ONNX_MODEL_ID)


def _infer_model_spec(
    target_dir: Path, model_id: str | None
) -> tuple[str, str, tuple[tuple[str, str], ...], int]:
    """Return ``(effective_model_id, hf_repo, artifacts, est_total_bytes)``."""
    if model_id is not None:
        use_fast = is_fast_local_model(model_id)
    elif (target_dir / "embeddings.fp16.npy").is_file() or is_fast_local_model(
        target_dir.name
    ):
        use_fast = True
    elif (target_dir / "model_int8.onnx").is_file() or (
        "gte-multilingual" in target_dir.name.lower()
    ):
        use_fast = False
    else:
        use_fast = False

    if use_fast:
        return (
            LOCAL_FAST_MODEL_ID,
            LOCAL_FAST_HF_REPO,
            _FAST_ARTIFACTS,
            275 * 1024 * 1024,
        )
    return (
        LOCAL_ONNX_MODEL_ID,
        LOCAL_ONNX_HF_REPO,
        _GTE_ARTIFACTS,
        345 * 1024 * 1024,
    )


def _has_local_reranker_artifacts() -> bool:
    root = _models_root()
    rerank_dir = root / "paperforge-reranker-int8"
    if (rerank_dir / "model_int8.onnx").is_file() or (rerank_dir / "model.onnx").is_file():
        return True
    gte_dir = resolve_local_model_dir(model_id=LOCAL_ONNX_MODEL_ID)
    return (
        (gte_dir / "model_fp16.onnx").is_file() or (gte_dir / "model_int8.onnx").is_file()
    ) and (gte_dir / "tokenizer.json").is_file()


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


def get_local_model_status(
    model_dir: Path | None = None,
    *,
    model_id: str | None = None,
) -> dict[str, Any]:
    """Fast (<2ms) read-only status check for the configured local model."""
    target_dir = resolve_local_model_dir(model_dir, model_id=model_id)
    eff_id, eff_repo, _, _ = _infer_model_spec(target_dir, model_id)
    tok_path = target_dir / "tokenizer.json"
    saved = _read_install_state(target_dir)
    reranker_ready = _has_local_reranker_artifacts()

    if eff_id == LOCAL_FAST_MODEL_ID:
        fp16_path = target_dir / "embeddings.fp16.npy"
        st_path = target_dir / "model.safetensors"
        weight_path = fp16_path if fp16_path.is_file() else st_path
    else:
        fp16_onnx = target_dir / "model_fp16.onnx"
        int8_onnx = target_dir / "model_int8.onnx"
        weight_path = fp16_onnx if fp16_onnx.is_file() else int8_onnx

    if weight_path.is_file() and tok_path.is_file():
        try:
            total = weight_path.stat().st_size + tok_path.stat().st_size
            w_sz = weight_path.stat().st_size
            t_sz = tok_path.stat().st_size
        except OSError:
            total, w_sz, t_sz = 0, 0, 0
        if w_sz > 0 and t_sz > 0:
            default_ep = (
                "Model2Vec-CPU (mmap-FP16)" if eff_id == LOCAL_FAST_MODEL_ID else ""
            )
            return {
                "status": "ready",
                "model_id": eff_id,
                "hf_repo": eff_repo,
                "model_dir": str(target_dir),
                "total_bytes": total,
                "downloaded_bytes": total,
                "progress_pct": 100.0,
                "error": "",
                "active_ep": str(saved.get("active_ep") or default_ep),
                "reranker_ready": reranker_ready,
                "updated_at": float(saved.get("updated_at") or time.time()),
            }

    saved_status = str(saved.get("status") or "").strip().lower()
    updated_at = float(saved.get("updated_at") or 0.0)
    if saved_status == "downloading":
        if updated_at > 0 and (time.time() - updated_at) <= _STALE_DOWNLOAD_SECONDS:
            return {
                "status": "downloading",
                "model_id": eff_id,
                "hf_repo": eff_repo,
                "model_dir": str(target_dir),
                "total_bytes": int(saved.get("total_bytes") or 0),
                "downloaded_bytes": int(saved.get("downloaded_bytes") or 0),
                "progress_pct": float(saved.get("progress_pct") or 0.0),
                "error": "",
                "active_ep": "",
                "reranker_ready": reranker_ready,
                "updated_at": updated_at,
            }
        return {
            "status": "error",
            "model_id": eff_id,
            "hf_repo": eff_repo,
            "model_dir": str(target_dir),
            "total_bytes": int(saved.get("total_bytes") or 0),
            "downloaded_bytes": int(saved.get("downloaded_bytes") or 0),
            "progress_pct": float(saved.get("progress_pct") or 0.0),
            "error": "Model download was interrupted before completion.",
            "active_ep": "",
            "reranker_ready": reranker_ready,
            "updated_at": updated_at,
        }

    if saved_status == "error":
        return {
            "status": "error",
            "model_id": eff_id,
            "hf_repo": eff_repo,
            "model_dir": str(target_dir),
            "total_bytes": int(saved.get("total_bytes") or 0),
            "downloaded_bytes": int(saved.get("downloaded_bytes") or 0),
            "progress_pct": float(saved.get("progress_pct") or 0.0),
            "error": str(saved.get("error") or "Local model installation failed."),
            "active_ep": "",
            "reranker_ready": reranker_ready,
            "updated_at": updated_at,
        }

    return {
        "status": "not_installed",
        "model_id": eff_id,
        "hf_repo": eff_repo,
        "model_dir": str(target_dir),
        "total_bytes": 0,
        "downloaded_bytes": 0,
        "progress_pct": 0.0,
        "error": "",
        "active_ep": "",
        "reranker_ready": reranker_ready,
        "updated_at": 0.0,
    }


def get_active_local_model_status(vault: Path) -> dict[str, Any]:
    """Return status for whichever local model *vault* is configured to use."""
    try:
        model_name = get_api_model(vault)
    except Exception:  # noqa: BLE001
        model_name = ""
    mid = LOCAL_FAST_MODEL_ID if is_fast_local_model(model_name) else LOCAL_ONNX_MODEL_ID
    return get_local_model_status(model_id=mid)


def _prefer_cn_mirror() -> bool:
    flag = os.environ.get("PAPERFORGE_PREFER_CN_MIRROR", "").strip().lower()
    if flag in {"1", "true", "yes"}:
        return True
    if flag in {"0", "false", "no"}:
        return False
    for key in ("LC_ALL", "LANG"):
        if os.environ.get(key, "").strip().lower().startswith("zh"):
            return True
    try:
        if getattr(time.localtime(), "tm_gmtoff", None) == 28800:
            return True
    except Exception:
        pass
    return False


def _build_opener() -> urllib.request.OpenerDirector | None:
    proxy = os.environ.get("PAPERFORGE_PROXY", "").strip()
    if not proxy:
        return None
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy, "https": proxy})
    )


def _open_url(req: urllib.request.Request, *, timeout: float) -> Any:
    opener = _build_opener()
    if opener is not None:
        return opener.open(req, timeout=timeout)
    return urllib.request.urlopen(req, timeout=timeout)


def _resolve_endpoints(endpoints: tuple[str, ...] | list[str] | None) -> list[str]:
    if endpoints:
        return [str(ep).rstrip("/") for ep in endpoints if str(ep).strip()]
    env_ep = os.environ.get("HF_ENDPOINT", "").strip().rstrip("/")
    defaults = (
        ["https://hf-mirror.com", "https://huggingface.co"]
        if _prefer_cn_mirror()
        else ["https://huggingface.co", "https://hf-mirror.com"]
    )
    if env_ep:
        return [env_ep] + [ep for ep in defaults if ep != env_ep]
    return defaults


def _rank_endpoints_fast(
    endpoints: list[str], *, hf_repo: str = LOCAL_ONNX_HF_REPO, timeout: float = 3.0
) -> list[str]:
    """Concurrently probe endpoints with a short HEAD timeout and order fastest-first."""
    if len(endpoints) <= 1:
        return list(endpoints)

    def _probe(ep: str) -> tuple[str, float]:
        url = f"{ep}/{hf_repo}/resolve/main/tokenizer.json"
        req = urllib.request.Request(
            url,
            method="HEAD",
            headers={"User-Agent": "PaperForge/2.0 (local-onnx-probe)"},
        )
        t0 = time.monotonic()
        with _open_url(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if status and int(status) >= 400:
                raise RuntimeError(f"HTTP {status}")
        return ep, time.monotonic() - t0

    fast: list[tuple[float, int, str]] = []
    slow: list[tuple[int, str]] = []
    idx_map = {ep: i for i, ep in enumerate(endpoints)}
    with ThreadPoolExecutor(max_workers=len(endpoints)) as ex:
        futs = {ex.submit(_probe, ep): ep for ep in endpoints}
        for fut in as_completed(futs):
            ep = futs[fut]
            try:
                _, elapsed = fut.result()
                fast.append((elapsed, idx_map[ep], ep))
            except Exception:  # noqa: BLE001 — keep failed endpoint at tail as fallback
                slow.append((idx_map[ep], ep))
    fast.sort(key=lambda x: (x[0], x[1]))
    slow.sort(key=lambda x: x[0])
    return [x[2] for x in fast] + [x[1] for x in slow]


def _parse_content_range_total(header_val: str | None) -> int:
    if not header_val or "/" not in header_val:
        return 0
    tail = header_val.rsplit("/", 1)[-1].strip()
    return int(tail) if tail.isdigit() else 0


def _download_one_artifact(
    url: str,
    dest: Path,
    prior_bytes: int,
    est_total_bytes: int,
    emit_progress: Callable[[int, int], None],
    *,
    expected_sha256: str | None = None,
) -> int:
    part = dest.with_name(f".{dest.name}.part")
    dest.parent.mkdir(parents=True, exist_ok=True)
    header_sha256: str | None = None

    for attempt in range(2):
        existing_bytes = part.stat().st_size if part.is_file() else 0
        headers = {"User-Agent": "PaperForge/2.0 (local-onnx-installer)"}
        if existing_bytes > 0:
            headers["Range"] = f"bytes={existing_bytes}-"
        req = urllib.request.Request(url, headers=headers)
        downloaded_this = 0
        last_emit_t = time.monotonic()
        last_emit_bytes = 0
        try:
            with _open_url(req, timeout=30.0) as resp:
                status = int(getattr(resp, "status", 200) or 200)
                resumed = status == 206 and existing_bytes > 0
                base_offset = existing_bytes if resumed else 0
                file_mode = "ab" if resumed else "wb"

                hdr_len = resp.headers.get("Content-Length")
                rem_len = int(hdr_len) if hdr_len and str(hdr_len).isdigit() else 0
                cr_total = _parse_content_range_total(resp.headers.get("Content-Range"))
                artifact_total = cr_total if cr_total > 0 else (base_offset + rem_len)
                total_bytes = max(est_total_bytes, prior_bytes + artifact_total)

                # HuggingFace LFS / Xet serves canonical 64-hex SHA-256 in X-Linked-Etag or ETag.
                header_sha256 = _normalize_sha256_candidate(
                    resp.headers.get("X-Linked-Etag") or resp.headers.get("ETag")
                )

                if resumed:
                    emit_progress(prior_bytes + base_offset, total_bytes)

                with part.open(file_mode) as fh:
                    while True:
                        chunk = resp.read(256 * 1024)
                        if not chunk:
                            break
                        fh.write(chunk)
                        downloaded_this += len(chunk)
                        now = time.monotonic()
                        if now - last_emit_t >= 0.45 or (downloaded_this - last_emit_bytes) >= 2 * 1024 * 1024:
                            emit_progress(prior_bytes + base_offset + downloaded_this, total_bytes)
                            last_emit_t = now
                            last_emit_bytes = downloaded_this
                    fh.flush()
                    os.fsync(fh.fileno())
        except urllib.error.HTTPError as exc:
            if exc.code == 416 and attempt == 0 and part.is_file():
                part.unlink(missing_ok=True)
                continue
            raise

        final_size = part.stat().st_size if part.is_file() else 0
        if final_size == 0:
            try:
                part.unlink(missing_ok=True)
            except OSError:
                pass
            raise RuntimeError(f"Empty download received from {url}")

        target_sha256 = _normalize_sha256_candidate(expected_sha256) or header_sha256
        if target_sha256:
            try:
                verify_file_sha256(part, target_sha256)
            except ValueError:
                try:
                    part.unlink(missing_ok=True)
                except OSError:
                    pass
                raise

        os.replace(part, dest)
        emit_progress(prior_bytes + final_size, max(est_total_bytes, prior_bytes + final_size))
        return final_size

    raise RuntimeError(f"Failed to download {url}")


def install_local_model(
    *,
    model_dir: Path | None = None,
    model_id: str | None = None,
    progress_cb: Callable[[dict[str, Any]], None] | None = None,
    endpoints: tuple[str, ...] | list[str] | None = None,
    expected_sha256: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Download local embedding model artifacts atomically with mirror failover."""
    target_dir = resolve_local_model_dir(model_dir, model_id=model_id)
    eff_id, eff_repo, artifacts, est_total = _infer_model_spec(target_dir, model_id)
    current = get_local_model_status(target_dir, model_id=eff_id)
    if current["status"] == "ready":
        if progress_cb is not None:
            progress_cb(current)
        return current

    require_free_space(target_dir, required_bytes=max(int(est_total or 0), 0))
    target_dir.mkdir(parents=True, exist_ok=True)
    last_pct_written = -1.0

    def _emit(downloaded: int, total: int) -> None:
        nonlocal last_pct_written
        pct = round(min(99.9, (downloaded / max(1, total)) * 100.0), 1)
        state = {
            "status": "downloading",
            "model_id": eff_id,
            "hf_repo": eff_repo,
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
    resolved_eps = _rank_endpoints_fast(_resolve_endpoints(endpoints), hf_repo=eff_repo)

    try:
        downloaded_acc = 0
        artifact_digests: dict[str, str] = {}
        for hf_rel, local_name in artifacts:
            dest = target_dir / local_name
            pinned_digest = resolve_expected_sha256(
                eff_id,
                local_name,
                model_dir=target_dir,
                manifest_override=expected_sha256,
            )
            if dest.is_file() and dest.stat().st_size > 0:
                if pinned_digest:
                    try:
                        artifact_digests[local_name] = verify_file_sha256(dest, pinned_digest)
                    except ValueError:
                        dest.unlink(missing_ok=True)
                    else:
                        downloaded_acc += dest.stat().st_size
                        _emit(downloaded_acc, max(est_total, downloaded_acc))
                        continue
                else:
                    artifact_digests[local_name] = compute_file_sha256(dest)
                    downloaded_acc += dest.stat().st_size
                    _emit(downloaded_acc, max(est_total, downloaded_acc))
                    continue

            last_err: Exception | None = None
            for ep in list(resolved_eps):
                url = f"{ep}/{eff_repo}/resolve/main/{hf_rel}"
                try:
                    if pinned_digest:
                        n_bytes = _download_one_artifact(
                            url,
                            dest,
                            downloaded_acc,
                            est_total,
                            _emit,
                            expected_sha256=pinned_digest,
                        )
                    else:
                        n_bytes = _download_one_artifact(
                            url,
                            dest,
                            downloaded_acc,
                            est_total,
                            _emit,
                        )
                    artifact_digests[local_name] = compute_file_sha256(dest)
                    downloaded_acc += n_bytes
                    last_err = None
                    if resolved_eps and resolved_eps[0] != ep:
                        resolved_eps = [ep] + [e for e in resolved_eps if e != ep]
                    break
                except Exception as exc:  # noqa: BLE001 — try failover endpoint
                    last_err = exc
            if last_err is not None:
                raise last_err

        if eff_id == LOCAL_FAST_MODEL_ID:
            st_path = target_dir / "model.safetensors"
            fp16_path = target_dir / "embeddings.fp16.npy"
            if st_path.is_file() and not fp16_path.is_file():
                from paperforge.embedding.providers.model2vec_local import (
                    compact_safetensors_to_fp16_npy,
                )

                compact_safetensors_to_fp16_npy(st_path, fp16_path)
                st_path.unlink(missing_ok=True)
            active_ep = "Model2Vec-CPU (mmap-FP16)"
            weight_final = fp16_path if fp16_path.is_file() else st_path
        else:
            active_ep = ""
            try:
                from paperforge.embedding.providers.hw_accel import detect_best_ort_providers

                eps = detect_best_ort_providers(prefer_gpu=True)
                active_ep = eps[0] if eps else "CPUExecutionProvider"
            except Exception:  # noqa: BLE001
                active_ep = ""
            weight_final = target_dir / "model_int8.onnx"

        final_total = weight_final.stat().st_size + (target_dir / "tokenizer.json").stat().st_size
        ready_state = {
            "status": "ready",
            "model_id": eff_id,
            "hf_repo": eff_repo,
            "model_dir": str(target_dir),
            "total_bytes": int(final_total),
            "downloaded_bytes": int(final_total),
            "progress_pct": 100.0,
            "error": "",
            "active_ep": active_ep,
            "reranker_ready": _has_local_reranker_artifacts(),
            "artifact_sha256": artifact_digests,
            "updated_at": time.time(),
        }
        _write_install_state(target_dir, ready_state)
        if progress_cb is not None:
            progress_cb(ready_state)
        return ready_state
    except Exception as exc:  # noqa: BLE001
        err_state = {
            "status": "error",
            "model_id": eff_id,
            "hf_repo": eff_repo,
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
