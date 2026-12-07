"""Persistent warm local ONNX query worker (300s idle self-exit).

Supervised by ``paperforge-daemon`` to eliminate the ~4.3s cold ONNX Runtime
import + model load penalty on repeated interactive Deep Search queries while
returning 100% of RAM back to the OS after ``--idle-timeout`` seconds of
inactivity.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import queue
import sys
import threading
import time
from pathlib import Path
from typing import Any


def _handle_command(req: dict[str, Any]) -> tuple[dict[str, Any], bool]:
    cmd = str(req.get("cmd") or "").strip().lower()
    req_id = req.get("id")

    if cmd == "ping":
        return {"id": req_id, "ok": True}, False

    if cmd == "shutdown":
        from paperforge.embedding.providers.fast_query import unload_warm_local_providers

        unload_warm_local_providers()
        return {"id": req_id, "ok": True, "shutdown": True}, True

    if cmd == "warmup":
        t0 = time.perf_counter()
        vault_raw = str(req.get("vault") or "").strip()
        vault = Path(vault_raw) if vault_raw else Path.cwd()
        dims_raw = req.get("dimensions")
        dims = int(dims_raw) if dims_raw not in (None, "", 0, "0") else None
        from paperforge.embedding.providers.fast_query import get_warm_local_provider

        prov = get_warm_local_provider(vault, dims=dims)
        with prov._lock:
            prov._cancel_timer_locked()
            prov._ensure_loaded_locked()
            prov._arm_timer_locked()
            active_ep = prov.active_provider
        load_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        return {
            "id": req_id,
            "ok": True,
            "active_ep": active_ep,
            "load_ms": load_ms,
        }, False

    if cmd == "retrieve":
        vault_raw = str(req.get("vault") or "").strip()
        if not vault_raw:
            return {"id": req_id, "ok": False, "exit_code": 2, "stdout": "", "stderr": "Missing vault path"}, False
        vault = Path(vault_raw)
        ns = argparse.Namespace(
            vault_path=vault,
            query=str(req.get("query") or ""),
            limit=int(req.get("limit") or 5),
            offset=int(req.get("offset") or 0),
            deep=bool(req.get("deep", False)),
            expand=bool(req.get("expand", True)),
            paper=req.get("paper") or None,
            domain=req.get("domain") or None,
            evidence_type=str(req.get("evidence_type") or "all"),
            json=bool(req.get("json", True)),
        )
        out_buf = io.StringIO()
        err_buf = io.StringIO()
        try:
            from paperforge.commands.retrieve import run as run_retrieve

            with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
                rc = int(run_retrieve(ns))
        except Exception as exc:  # noqa: BLE001
            rc = 1
            err_buf.write(str(exc))
        return {
            "id": req_id,
            "ok": rc == 0,
            "exit_code": rc,
            "stdout": out_buf.getvalue(),
            "stderr": err_buf.getvalue(),
        }, False

    return {"id": req_id, "ok": False, "exit_code": 2, "stdout": "", "stderr": f"Unknown cmd: {cmd}"}, False


def run_worker_loop(
    *,
    idle_timeout_s: float = 300.0,
    stdin_stream: Any = None,
    stdout_stream: Any = None,
) -> int:
    os.environ["PAPERFORGE_WARM_ONNX"] = "1"
    # Pre-import C-extension modules (numpy, tokenizers) on the main thread
    # BEFORE spawning the stdin reader thread. On Windows, a background thread
    # blocked inside sin.readline() can hold CRT/stdio or loader state that
    # deadlocks lazy DLL imports (e.g. numpy._core._multiarray_umath).
    try:
        import numpy  # noqa: F401
    except Exception:
        pass
    try:
        import tokenizers  # noqa: F401
    except Exception:
        pass
    sin = stdin_stream or sys.stdin
    sout = stdout_stream or sys.stdout

    line_queue: queue.Queue[str | None] = queue.Queue()

    def _reader() -> None:
        try:
            while True:
                line = sin.readline()
                if not line:
                    line_queue.put(None)
                    return
                line_queue.put(line)
        except Exception:
            line_queue.put(None)

    t = threading.Thread(target=_reader, daemon=True, name="pf-warm-stdin")
    t.start()

    timeout = float(idle_timeout_s) if idle_timeout_s and idle_timeout_s > 0 else None
    while True:
        try:
            raw = line_queue.get(timeout=timeout)
        except queue.Empty:
            break
        if raw is None:
            break
        trimmed = raw.strip()
        if not trimmed:
            continue
        try:
            req = json.loads(trimmed)
            if not isinstance(req, dict):
                resp = {"ok": False, "exit_code": 2, "stdout": "", "stderr": "Expected JSON object"}
                should_exit = False
            else:
                resp, should_exit = _handle_command(req)
        except Exception as exc:  # noqa: BLE001
            resp = {"ok": False, "exit_code": 2, "stdout": "", "stderr": str(exc)}
            should_exit = False

        sout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sout.flush()
        if should_exit:
            break

    from paperforge.embedding.providers.fast_query import unload_warm_local_providers

    unload_warm_local_providers()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="PaperForge warm local ONNX query worker")
    parser.add_argument("--idle-timeout", type=float, default=300.0)
    args = parser.parse_args()
    return run_worker_loop(idle_timeout_s=args.idle_timeout)


if __name__ == "__main__":
    raise SystemExit(main())
