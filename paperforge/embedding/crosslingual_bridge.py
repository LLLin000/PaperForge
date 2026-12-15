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

import hashlib
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

_RE_CJK = re.compile(r"[一-鿿]")
_CACHE_VERSION = 1
_GTE_DIM = 768
_GTE_MODEL_ID = "gte-multilingual-base-int8"
_ENCODER_CACHE: dict[str, Any] = {}
_BUILD_LOCK = threading.Lock()
_BUILDING = False
_BUILD_LOCK_STALE_S = 300.0

# ponytail: full-library title rebuild is O(n) encode; cap guards interactive
# latency on huge vaults. Raise only with a measured incremental cache.
MAX_BRIDGE_TITLES = 5000
BRIDGE_TOP_PAPERS = 8
BRIDGE_PER_PAPER_HITS = 2


def has_cjk(text: str) -> bool:
    return bool(_RE_CJK.search(text or ""))


def bridge_cache_path() -> Path:
    override = os.environ.get("PAPERFORGE_BRIDGE_CACHE_DIR", "").strip()
    if override:
        return Path(override).expanduser() / "gte_title_vectors.json"
    return Path.home() / ".paperforge" / "cache" / "gte_title_vectors.json"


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
    for x, y in zip(a, b):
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
    titles: dict[str, str], *, cache_path: Path | None = None
) -> bool:
    """True when a valid cached title-vector set exists for *titles*."""
    if not titles:
        return False
    return _load_cache(
        Path(cache_path) if cache_path else bridge_cache_path(), titles_fingerprint(titles)
    ) is not None


def build_title_cache(
    titles: dict[str, str],
    encode_fn: Callable[[list[str]], list[list[float]]],
    *,
    cache_path: Path | None = None,
) -> bool:
    """Encode all titles and atomically write the cache. Returns success."""
    path = Path(cache_path) if cache_path else bridge_cache_path()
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
        {pid: [float(x) for x in vec] for pid, vec in zip(pids, encoded)},
    )
    return True


def _build_lock_path(cache_path: Path) -> Path:
    return cache_path.with_suffix(".building")


def _build_in_progress(cache_path: Path) -> bool:
    """Cross-process single-flight: a fresh lock file means a build runs."""
    lock = _build_lock_path(cache_path)
    try:
        return (time.time() - lock.stat().st_mtime) < _BUILD_LOCK_STALE_S
    except OSError:
        return False


def spawn_detached_build(
    vault: Path, titles: dict[str, str], *, cache_path: Path | None = None
) -> bool:
    """Spawn a detached builder process that survives caller exit.

    A daemon thread dies when a short-lived CLI process exits, so the
    title cache would never be built on the CLI/MCP path. The detached
    child re-reads the titles snapshot and writes the cache itself.
    Returns False when a build is already running or spawning fails.
    """
    path = Path(cache_path) if cache_path else bridge_cache_path()
    if _build_in_progress(path):
        return False
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        lock = _build_lock_path(path)
        lock.write_text(str(os.getpid()), encoding="utf-8")
        titles_file = path.with_suffix(".titles.json")
        titles_file.write_text(json.dumps(titles, ensure_ascii=False), encoding="utf-8")
        cmd = [
            sys.executable, "-m", "paperforge.embedding.crosslingual_bridge",
            "--vault", str(vault), "--cache", str(path),
            "--titles-file", str(titles_file),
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
        return True
    except Exception:  # noqa: BLE001
        return False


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
        try:
            _build_lock_path(cache_path).unlink()
        except OSError:
            pass
    return 0


def start_title_cache_build(
    titles: dict[str, str],
    encode_fn_factory: Callable[[], Callable[[list[str]], list[list[float]]]],
    *,
    cache_path: Path | None = None,
    vault: Path | None = None,
) -> bool:
    """Kick off a single-flight background title-cache build.

    With *vault*, prefers a detached builder subprocess (survives CLI
    exit); falls back to a daemon thread (plugin warm-worker path, where
    the process stays alive). Returns False when a build already runs.
    """
    path = Path(cache_path) if cache_path else bridge_cache_path()
    if vault is not None and spawn_detached_build(vault, titles, cache_path=path):
        return True
    global _BUILDING
    with _BUILD_LOCK:
        if _BUILDING:
            return False
        _BUILDING = True
    snapshot = dict(titles)

    def _run() -> None:
        global _BUILDING
        try:
            build_title_cache(snapshot, encode_fn_factory(), cache_path=path)
        except Exception:  # noqa: BLE001 - background build must never crash the process
            pass
        finally:
            with _BUILD_LOCK:
                _BUILDING = False

    threading.Thread(target=_run, name="gte-title-bridge-build", daemon=True).start()
    return True


def fetch_paper_titles(conn) -> dict[str, str]:
    rows = conn.execute(
        "SELECT zotero_key, title FROM papers WHERE title IS NOT NULL AND TRIM(title) <> ''"
    ).fetchall()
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

    path = Path(cache_path) if cache_path else bridge_cache_path()
    fingerprint = titles_fingerprint(titles)
    vectors = _load_cache(path, fingerprint)
    if vectors is None and build_mode == "deferred":
        # First CJK query must not freeze interactive retrieval on the
        # full-library encode: build in the background, report building.
        # The factory is passed through, not called: the detached child
        # builds its own encoder; the thread fallback calls it off-thread.
        start_title_cache_build(
            titles,
            encode_factory or (lambda: _encode()),
            cache_path=path,
            vault=vault,
        )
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
        vectors = {pid: [float(x) for x in vec] for pid, vec in zip(pids, encoded)}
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
