"""GTE title-vector bridge for CJK queries over a potion-backed library.

The fast potion model (256-d static embeddings) has weak zh<->en alignment:
a Chinese query scores ~0.45-0.50 against its English translation while
Chinese chunks score ~0.6-0.67, so English evidence never surfaces. The
stronger local GTE model is too slow for query-time chunk encoding
(~0.12s/chunk), but title-only encoding is one-time (~13s / 972 papers)
and cacheable. This module caches GTE title vectors keyed by a
deterministic fingerprint of (paper_id, title) pairs, ranks titles against
the query, and reports degraded reasons instead of failing silently.

Cache lives under the user cache dir, never in the live DB. A missing or
corrupt cache is rebuilt; any encoder failure degrades to ``[]`` plus a
reason string so retrieval falls back to the existing channels.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

_RE_CJK = re.compile(r"[一-鿿]")
_CACHE_VERSION = 2
_GTE_DIM = 768
_GTE_MODEL_ID = "gte-multilingual-base-int8"
_ENCODER_CACHE: dict[str, Any] = {}
_BUILD_LOCK = threading.Lock()
_BUILDING_PATHS: set[str] = set()
_BUILD_LOCK_STALE_S = 300.0
_BUILD_STATUS_STARTED = "started"
_BUILD_STATUS_ALREADY_RUNNING = "already_running"
_BUILD_STATUS_FAILED = "failed"

# ponytail: full-library title rebuild is O(n) encode; cap guards interactive
# latency on huge vaults. Raise only with a measured incremental cache.
MAX_BRIDGE_TITLES = 5000
BRIDGE_TOP_PAPERS = 8
BRIDGE_PER_PAPER_HITS = 2


def has_cjk(text: str) -> bool:
    return bool(_RE_CJK.search(text or ""))


def _cache_root() -> Path:
    """Resolve the bridge cache root without escaping the PaperForge home."""
    override = os.environ.get("PAPERFORGE_BRIDGE_CACHE_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    cache_override = os.environ.get("PAPERFORGE_CACHE_DIR", "").strip()
    if cache_override:
        return Path(cache_override).expanduser() / "crosslingual_bridge"
    pf_home = os.environ.get("PAPERFORGE_HOME", "").strip()
    if pf_home:
        return Path(pf_home).expanduser() / "cache" / "crosslingual_bridge"
    from paperforge.core.stat_cache import resolve_user_cache_dir

    return resolve_user_cache_dir() / "crosslingual_bridge"


def _vault_cache_id(vault: Path | None) -> str:
    if vault is None:
        return "default"
    try:
        raw = os.path.normcase(str(Path(vault).expanduser().resolve()))
    except OSError:
        raw = os.path.normcase(str(Path(vault).expanduser()))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def bridge_cache_path(vault: Path | None = None) -> Path:
    """Vault-, model-, and cache-version-isolated title vector cache path."""
    return (
        _cache_root()
        / _vault_cache_id(vault)
        / f"{_GTE_MODEL_ID}_v{_CACHE_VERSION}.json"
    )


def titles_fingerprint(titles: dict[str, str]) -> str:
    h = hashlib.sha256()
    for pid in sorted(titles):
        h.update(pid.encode("utf-8"))
        h.update(b"\x00")
        h.update((titles[pid] or "").encode("utf-8"))
        h.update(b"\x00")
    return h.hexdigest()


def _load_cache(path: Path, fingerprint: str) -> dict[str, list[float]] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("version") != _CACHE_VERSION:
        return None
    if data.get("fingerprint") != fingerprint:
        return None
    if data.get("model") != _GTE_MODEL_ID:
        return None
    papers = data.get("papers")
    if not isinstance(papers, dict) or not papers:
        return None
    dim = data.get("dim")
    out: dict[str, list[float]] = {}
    for pid, vec in papers.items():
        if not isinstance(vec, list) or not vec or (dim is not None and len(vec) != dim):
            return None
        try:
            out[str(pid)] = [float(v) for v in vec]
        except (TypeError, ValueError):
            return None
    return out


def _save_cache(path: Path, fingerprint: str, vectors: dict[str, list[float]]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        dim = len(next(iter(vectors.values()))) if vectors else 0
        payload = {
            "version": _CACHE_VERSION,
            "model": _GTE_MODEL_ID,
            "fingerprint": fingerprint,
            "dim": dim,
            "papers": {pid: [round(float(v), 6) for v in vec] for pid, vec in vectors.items()},
        }
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        tmp.replace(path)
    except OSError:
        pass  # cache is best-effort; a failed write only costs a rebuild


def cosine(a: list[float], b: list[float]) -> float:
    if not a or len(a) != len(b):
        return 0.0
    dot = na = nb = 0.0
    for x, y in zip(a, b, strict=True):
        dot += x * y
        na += x * x
        nb += y * y
    if na <= 0 or nb <= 0:
        return 0.0
    return dot / (math.sqrt(na) * math.sqrt(nb))


def gte_artifacts_present() -> bool:
    try:
        from paperforge.embedding.providers.onnx_local import resolve_local_onnx_paths

        onnx_path, tok_path = resolve_local_onnx_paths()
        return onnx_path.is_file() and tok_path.is_file()
    except Exception:  # noqa: BLE001
        return False


def is_potion_active(vault: Path) -> bool:
    try:
        from paperforge.embedding._config import get_api_model, is_fast_local_model

        return is_fast_local_model(get_api_model(vault))
    except Exception:  # noqa: BLE001
        return False


def get_gte_encoder(vault: Path) -> Callable[[list[str]], list[list[float]]]:
    """Return a cached ``encode(texts)`` callable backed by the GTE ONNX model."""
    from paperforge.embedding.providers.onnx_local import (
        OnnxLocalEmbeddingProvider,
        resolve_local_onnx_paths,
    )

    onnx_path, tok_path = resolve_local_onnx_paths()
    if not onnx_path.is_file() or not tok_path.is_file():
        raise FileNotFoundError("gte_artifacts_missing")
    key = str(onnx_path)
    provider = _ENCODER_CACHE.get(key)
    if provider is None:
        provider = OnnxLocalEmbeddingProvider(vault, dimension=_GTE_DIM, mode="interactive")
        _ENCODER_CACHE[key] = provider
    return provider.encode


def title_cache_warm(
    titles: dict[str, str],
    *,
    cache_path: Path | None = None,
    vault: Path | None = None,
) -> bool:
    """True when a valid cached title-vector set exists for *titles*."""
    if not titles:
        return False
    return _load_cache(
        Path(cache_path) if cache_path else bridge_cache_path(vault),
        titles_fingerprint(titles),
    ) is not None


def build_title_cache(
    titles: dict[str, str],
    encode_fn: Callable[[list[str]], list[list[float]]],
    *,
    cache_path: Path | None = None,
    vault: Path | None = None,
) -> bool:
    """Encode all titles and atomically write the cache. Returns success."""
    path = Path(cache_path) if cache_path else bridge_cache_path(vault)
    pids = sorted(titles)
    try:
        encoded = encode_fn([titles[pid] for pid in pids])
    except Exception:  # noqa: BLE001
        return False
    if len(encoded) != len(pids) or not all(encoded):
        return False
    dim = len(encoded[0])
    if any(len(v) != dim for v in encoded):
        return False
    _save_cache(
        path,
        titles_fingerprint(titles),
        {pid: [float(x) for x in vec] for pid, vec in zip(pids, encoded, strict=True)},
    )
    return True


def _build_lock_path(cache_path: Path) -> Path:
    return cache_path.with_suffix(".building")


def _build_launch_lock_path(cache_path: Path) -> Path:
    return cache_path.with_suffix(".launch.lock")


def _build_in_progress(cache_path: Path) -> bool:
    """Cross-process single-flight: a fresh lock file means a build runs."""
    lock = _build_lock_path(cache_path)
    try:
        return (time.time() - lock.stat().st_mtime) < _BUILD_LOCK_STALE_S
    except OSError:
        return False


def _claim_build_marker(cache_path: Path) -> tuple[str, str | None]:
    """Atomically claim the cross-process build marker.

    ``filelock`` guards the check-and-create critical section so two
    processes cannot both decide no build is running and spawn duplicate
    builders. A stale marker (crashed/pre-empted builder) is reclaimed.
    """
    from filelock import FileLock, Timeout

    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        return _BUILD_STATUS_FAILED, None
    guard = FileLock(str(_build_launch_lock_path(cache_path)), timeout=5)
    try:
        with guard:
            if _build_in_progress(cache_path):
                return _BUILD_STATUS_ALREADY_RUNNING, None
            token = uuid.uuid4().hex
            marker = _build_lock_path(cache_path)
            tmp = marker.with_name(marker.name + ".tmp")
            payload = {
                "pid": os.getpid(),
                "token": token,
                "started_at": time.time(),
            }
            tmp.write_text(json.dumps(payload), encoding="utf-8")
            tmp.replace(marker)
            return _BUILD_STATUS_STARTED, token
    except Timeout:
        return _BUILD_STATUS_ALREADY_RUNNING, None
    except OSError:
        return _BUILD_STATUS_FAILED, None


def _release_build_marker(cache_path: Path, token: str | None = None) -> None:
    marker = _build_lock_path(cache_path)
    if token is not None:
        try:
            data = json.loads(marker.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict) or data.get("token") != token:
            return
    with contextlib.suppress(OSError):
        marker.unlink()


def spawn_detached_build(
    vault: Path, titles: dict[str, str], *, cache_path: Path | None = None
) -> str:
    """Spawn a detached builder process that survives caller exit.

    Returns ``started``, ``already_running`` or ``failed`` so callers can
    distinguish a duplicate-builder no-op from a spawn error and only use
    the in-process thread fallback on a real failure.
    """
    path = Path(cache_path) if cache_path else bridge_cache_path(vault)
    status, token = _claim_build_marker(path)
    if status != _BUILD_STATUS_STARTED:
        return status
    try:
        titles_file = path.with_suffix(".titles.json")
        titles_file.write_text(json.dumps(titles, ensure_ascii=False), encoding="utf-8")
        cmd = [
            sys.executable, "-m", "paperforge.embedding.crosslingual_bridge",
            "--vault", str(vault), "--cache", str(path),
            "--titles-file", str(titles_file), "--build-token", str(token),
        ]
        kwargs: dict[str, Any] = {
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "close_fds": True,
        }
        if os.name == "nt":
            kwargs["creationflags"] = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        else:
            kwargs["start_new_session"] = True
        subprocess.Popen(cmd, **kwargs)
        return _BUILD_STATUS_STARTED
    except Exception:  # noqa: BLE001
        _release_build_marker(path, token)
        return _BUILD_STATUS_FAILED


def _builder_encoder(vault: Path) -> Callable[[list[str]], list[list[float]]]:
    """Encoder for the detached builder process (real GTE by default)."""
    override = os.environ.get("PAPERFORGE_BRIDGE_BUILDER_ENCODER", "").strip()
    if override:
        import importlib.util

        spec = importlib.util.spec_from_file_location("_pf_bridge_test_encoder", override)
        if spec is not None and spec.loader is not None:
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod.encode  # type: ignore[return-value]
    return get_gte_encoder(vault)


def _builder_main(argv: list[str]) -> int:
    import argparse

    ap = argparse.ArgumentParser(prog="crosslingual_bridge")
    ap.add_argument("--vault", required=True)
    ap.add_argument("--cache", required=True)
    ap.add_argument("--titles-file", required=True)
    ap.add_argument("--build-token", default=None)
    args = ap.parse_args(argv)
    cache_path = Path(args.cache)
    try:
        titles = json.loads(Path(args.titles_file).read_text(encoding="utf-8"))
        if isinstance(titles, dict) and titles:
            build_title_cache(
                {str(k): str(v) for k, v in titles.items()},
                _builder_encoder(Path(args.vault)),
                cache_path=cache_path,
            )
    except Exception:  # noqa: BLE001 - detached builder must exit quietly
        pass
    finally:
        _release_build_marker(cache_path, args.build_token)
    return 0


def start_title_cache_build_status(
    titles: dict[str, str],
    encode_fn_factory: Callable[[], Callable[[list[str]], list[list[float]]]],
    *,
    cache_path: Path | None = None,
    vault: Path | None = None,
) -> str:
    """Kick off a single-flight background title-cache build.

    Returns ``started``, ``already_running`` or ``failed``. With *vault*,
    prefers a detached builder subprocess (survives CLI exit); a real
    spawn failure may fall back to a daemon thread, but an already-running
    cross-process build is never duplicated by a thread.
    """
    path = Path(cache_path) if cache_path else bridge_cache_path(vault)
    if vault is not None:
        detached = spawn_detached_build(vault, titles, cache_path=path)
        if detached == _BUILD_STATUS_STARTED:
            return _BUILD_STATUS_STARTED
        if detached == _BUILD_STATUS_ALREADY_RUNNING:
            return _BUILD_STATUS_ALREADY_RUNNING
    claim, token = _claim_build_marker(path)
    if claim != _BUILD_STATUS_STARTED:
        return claim
    key = str(path)
    with _BUILD_LOCK:
        if key in _BUILDING_PATHS:
            _release_build_marker(path, token)
            return _BUILD_STATUS_ALREADY_RUNNING
        _BUILDING_PATHS.add(key)
    snapshot = dict(titles)

    def _run() -> None:
        try:
            build_title_cache(snapshot, encode_fn_factory(), cache_path=path)
        except Exception:  # noqa: BLE001 - background build must never crash the process
            pass
        finally:
            with _BUILD_LOCK:
                _BUILDING_PATHS.discard(key)
            _release_build_marker(path, token)

    try:
        threading.Thread(target=_run, name="gte-title-bridge-build", daemon=True).start()
    except Exception:  # noqa: BLE001
        with _BUILD_LOCK:
            _BUILDING_PATHS.discard(key)
        _release_build_marker(path, token)
        return _BUILD_STATUS_FAILED
    return _BUILD_STATUS_STARTED


def start_title_cache_build(
    titles: dict[str, str],
    encode_fn_factory: Callable[[], Callable[[list[str]], list[list[float]]]],
    *,
    cache_path: Path | None = None,
    vault: Path | None = None,
) -> bool:
    """Backwards-compatible bool wrapper; True only when a build started."""
    return (
        start_title_cache_build_status(
            titles, encode_fn_factory, cache_path=cache_path, vault=vault
        )
        == _BUILD_STATUS_STARTED
    )


def fetch_paper_titles(conn, *, domain: str | None = None) -> dict[str, str]:
    sql = "SELECT zotero_key, title FROM papers WHERE title IS NOT NULL AND TRIM(title) <> ''"
    params: list[Any] = []
    if domain:
        sql += " AND LOWER(domain) = LOWER(?)"
        params.append(domain)
    rows = conn.execute(sql, params).fetchall()
    return {str(r[0]): str(r[1]) for r in rows if r[0]}


def bridge_candidate_papers(
    titles: dict[str, str],
    query: str,
    encode_fn: Callable[[list[str]], list[list[float]]] | None = None,
    *,
    cache_path: Path | None = None,
    top_k: int = BRIDGE_TOP_PAPERS,
    max_titles: int = MAX_BRIDGE_TITLES,
    build_mode: str = "sync",
    vault: Path | None = None,
    encode_factory: Callable[[], Callable[[list[str]], list[list[float]]]] | None = None,
) -> tuple[list[tuple[str, float]], str | None]:
    """Rank paper titles against *query* with the (cached) GTE encoder.

    *encode_factory* is invoked lazily — only on the sync-build or warm
    query-encode paths. The cold deferred path spawns the detached
    builder without ever constructing the (190MB+) GTE encoder in the
    parent process, so a short-lived CLI does not pay the model load.

    Returns ``(ranked, degraded_reason)``; ``ranked`` is empty with a reason
    when the bridge cannot run — callers must fall back to existing channels.
    """
    _resolved: list[Any] = []

    def _encode() -> Callable[[list[str]], list[list[float]]]:
        if not _resolved:
            if encode_fn is not None:
                _resolved.append(encode_fn)
            elif encode_factory is not None:
                _resolved.append(encode_factory())
            else:
                raise RuntimeError("no encoder configured")
        return _resolved[0]
    if not titles:
        return [], "bridge_no_titles"
    if len(titles) > max_titles:
        return [], "bridge_library_too_large"

    path = Path(cache_path) if cache_path else bridge_cache_path(vault)
    fingerprint = titles_fingerprint(titles)
    vectors = _load_cache(path, fingerprint)
    if vectors is None and build_mode == "deferred":
        # First CJK query must not freeze interactive retrieval on the
        # full-library encode: build in the background, report building.
        # The factory is passed through, not called: the detached child
        # builds its own encoder; the thread fallback calls it off-thread.
        build_status = start_title_cache_build_status(
            titles,
            encode_factory or (lambda: _encode()),
            cache_path=path,
            vault=vault,
        )
        if build_status == _BUILD_STATUS_FAILED:
            return [], "bridge_build_failed"
        return [], "bridge_building"
    if vectors is None:
        pids = sorted(titles)
        try:
            encoded = _encode()([titles[pid] for pid in pids])
        except Exception:  # noqa: BLE001
            return [], "bridge_encode_failed"
        if len(encoded) != len(pids) or any(not v for v in encoded):
            return [], "bridge_encode_invalid"
        dim = len(encoded[0])
        if any(len(v) != dim for v in encoded):
            return [], "bridge_encode_invalid"
        vectors = {pid: [float(x) for x in vec] for pid, vec in zip(pids, encoded, strict=True)}
        _save_cache(path, fingerprint, vectors)

    try:
        qvec = _encode()([query])[0]
    except Exception:  # noqa: BLE001
        return [], "bridge_encode_failed"
    if not qvec:
        return [], "bridge_encode_invalid"

    scored = [
        (pid, cosine(qvec, vec))
        for pid, vec in vectors.items()
        if pid in titles
    ]
    scored = [(pid, s) for pid, s in scored if s > 0.0]
    scored.sort(key=lambda item: (-item[1], item[0]))
    return scored[:top_k], None


if __name__ == "__main__":
    raise SystemExit(_builder_main(sys.argv[1:]))
