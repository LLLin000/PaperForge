#!/usr/bin/env python3
"""Fast local preflight gate mirroring PaperForge CI static, doc, and review checks.

Usage:
    python scripts/preflight.py          # fast (~25-35s) local CI-equivalent gate
    python scripts/preflight.py --fix    # run available local autofixes before checks
    python scripts/preflight.py --full   # also run Rust cargo test + plugin Vitest suite
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


@dataclass(frozen=True)
class GateSpec:
    name: str
    argv: tuple[str, ...]
    cwd: Path = REPO_ROOT


def _npm_exe() -> str:
    return shutil.which("npm") or ("npm.cmd" if sys.platform == "win32" else "npm")


def _node_exe() -> str:
    return shutil.which("node") or ("node.exe" if sys.platform == "win32" else "node")


def _run_gate(gate: GateSpec) -> tuple[bool, float, str]:
    t0 = time.perf_counter()
    proc = subprocess.run(
        gate.argv,
        cwd=gate.cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    elapsed = time.perf_counter() - t0
    ok = proc.returncode == 0
    tail = "" if ok else ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()[-1800:]
    return ok, elapsed, tail


def build_gates(*, full: bool = False) -> list[GateSpec]:
    py = sys.executable
    npm = _npm_exe()
    node = _node_exe()
    gates = [
        GateSpec("version_sync", (py, "-I", "scripts/check_version_sync.py")),
        GateSpec("machine_paths", (py, "-I", "scripts/check_machine_paths.py")),
        GateSpec("no_evidence", (py, "-I", "scripts/check_no_evidence_tracking.py")),
        GateSpec("module_graph", (py, "-I", "scripts/check_module_graph.py", "--check")),
        GateSpec("contracts_lint", (py, "-I", "scripts/contracts_lint.py")),
        GateSpec("closed_loop", (py, "-I", "scripts/check_closed_loop_hygiene.py")),
        GateSpec("cuj_and_drift", (py, "-I", "scripts/check_cuj_and_drift.py", "--check-readme")),
        GateSpec("consistency_audit", (py, "-I", "scripts/consistency_audit.py")),
        GateSpec(
            "pf_deep_cli",
            (py, "-I", "paperforge/skills/paperforge/scripts/pf_deep.py", "--help"),
        ),
        GateSpec("ipc_route_coverage", (node, "scripts/check_ipc_route_coverage.mjs")),
        GateSpec("eslint", (npm, "run", "lint")),
        GateSpec("css_lint", (npm, "run", "lint:css")),
        GateSpec("obsidian_review", (npm, "run", "lint:obsidian-review")),
    ]
    if full:
        gates.extend(
            [
                GateSpec("rust_tests", ("cargo", "test", "--manifest-path", "crates/paperforge-daemon/Cargo.toml", "--", "--test-threads=1")),
                GateSpec("plugin_typecheck", (npm, "run", "typecheck"), cwd=REPO_ROOT / "paperforge" / "plugin"),
                GateSpec("plugin_vitest", (npm, "test"), cwd=REPO_ROOT / "paperforge" / "plugin"),
            ]
        )
    return gates


def apply_autofixes() -> int:
    # Reserved hook for future deterministic local autofixes.
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--fix",
        action="store_true",
        help="Run available local autofixes before executing preflight gates",
    )
    parser.add_argument("--full", action="store_true", help="Also run Rust cargo test and Obsidian plugin Vitest")
    args = parser.parse_args(argv)

    if args.fix:
        rc = apply_autofixes()
        if rc != 0:
            return rc

    results: list[tuple[str, bool, float, str]] = []
    for gate in build_gates(full=args.full):
        ok, elapsed, tail = _run_gate(gate)
        results.append((gate.name, ok, elapsed, tail))
        status = "PASS" if ok else "FAIL"
        print(f"[{status}] {gate.name:<18} ({elapsed:.1f}s)", flush=True)
        if not ok and tail:
            print(f"--- {gate.name} output ---\n{tail}\n---", file=sys.stderr, flush=True)

    failed = [name for name, ok, _, _ in results if not ok]
    total_s = sum(e for _, _, e, _ in results)
    print(f"\nPreflight summary: {len(results) - len(failed)}/{len(results)} passed in {total_s:.1f}s")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
