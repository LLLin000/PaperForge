#!/usr/bin/env python3
"""Fast local preflight gate mirroring PaperForge CI static, doc, and review checks.

Usage:
    python scripts/preflight.py          # fast (~25-35s) local CI-equivalent gate
    python scripts/preflight.py --fix    # auto-sync ci-shards.json & technical reference first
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
    gates = [
        GateSpec("backend_audit", (py, "scripts/backend_audit.py", "--strict")),
        GateSpec("module_graph", (py, "scripts/check_module_graph.py", "--check")),
        GateSpec("version_sync", (py, "scripts/check_version_sync.py")),
        GateSpec("contracts_lint", (py, "scripts/contracts_lint.py")),
        GateSpec(
            "ci_meta_tests",
            (
                py,
                "-m",
                "pytest",
                "tests/test_ci_shard_map.py",
                "tests/test_technical_docs_sync.py",
                "tests/test_authority_facts_binding.py",
                "tests/test_module_graph.py",
                "-q",
            ),
        ),
        GateSpec("audit_contract", (py, "docs/architecture-audit-2026-08-06/build_audit.py", "--check")),
        GateSpec("eslint", (npm, "run", "lint")),
        GateSpec("css_lint", (npm, "run", "lint:css")),
        GateSpec("obsidian_review", (npm, "run", "lint:obsidian-review")),
    ]
    if full:
        gates.extend(
            [
                GateSpec("rust_tests", ("cargo", "test", "--manifest-path", "crates/paperforge-daemon/Cargo.toml")),
                GateSpec("plugin_typecheck", (npm, "run", "typecheck"), cwd=REPO_ROOT / "paperforge" / "plugin"),
                GateSpec("plugin_vitest", (npm, "test"), cwd=REPO_ROOT / "paperforge" / "plugin"),
            ]
        )
    return gates


def apply_autofixes() -> int:
    py = sys.executable
    for cmd in (
        (py, "scripts/ci_shard.py", "--write"),
        (py, "scripts/build_technical_reference.py"),
    ):
        proc = subprocess.run(cmd, cwd=REPO_ROOT)
        if proc.returncode != 0:
            return proc.returncode
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fix", action="store_true", help="Auto-sync ci-shards.json and compiled tech reference")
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
