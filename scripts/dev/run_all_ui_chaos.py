#!/usr/bin/env python3
"""
Master Real-Chromium Interactive Chaos & Stress Test Runner for PaperForge.

Runs all 4 production-bundled Headless Chromium chaos harnesses (17 suites total):
  1. PDF Editor (Ctrl+Wheel zoom physics, translated overlay, SBS scroll sync,
     Oklab dark/paper pixel luminance, 33 buttons, 60-step fuzzer)
  2. Reconstruct Reader (real Rust HTML5, 540/760/1180px layouts, iframe selection
     popover positioning & dismissal, cross-inline-tag highlights, EN/Alt peek, mount race)
  3. Floating Orb & Spotlight Search (4 context modes, 2nd-click close, narrow 480px
     geometry, @deep async race + crash resilience, IME guard, shortcuts, 60Hz ticks, 60-step fuzz)
  4. Literature Base, Settings V2.1 & Library/Companion Sidebars (2,000-row virtualized table,
     column drag resize, 25 progress ticks, 6-tab narrow/wide layout, Ollama keyless save,
     single-box model fetch, ZJU dedup, Zotero scope, 260px sidebar & stale paper race)
"""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path

DEV_DIR = Path(__file__).resolve().parent
SUITES = [
    ("PDF Editor Chaos (6 suites)", DEV_DIR / "stress_pdf_editor_chaos.py"),
    ("Reconstruct Reader Chaos (4 suites)", DEV_DIR / "stress_reconstruct_chaos.py"),
    ("Floating Orb & Spotlight Search Chaos (4 suites)", DEV_DIR / "stress_orb_and_search_chaos.py"),
    ("Base, Settings V2.1 & Sidebars Chaos (3 suites)", DEV_DIR / "stress_base_sidebar_settings_chaos.py"),
]


def main() -> int:
    t0 = time.perf_counter()
    results: list[tuple[str, bool, float]] = []
    for label, script in SUITES:
        print(f"\n{'#' * 72}\n# RUNNING: {label}\n{'#' * 72}")
        st = time.perf_counter()
        proc = subprocess.run([sys.executable, str(script)])
        dt = time.perf_counter() - st
        ok = proc.returncode == 0
        results.append((label, ok, dt))
        if not ok:
            print(f"\n[ABORTED] {label} failed in {dt:.1f}s")

    total = time.perf_counter() - t0
    print(f"\n{'=' * 72}\nMASTER INTERACTIVE CHAOS SUMMARY ({total:.1f}s total):")
    failed = 0
    for label, ok, dt in results:
        status = "PASS" if ok else "FAIL"
        if not ok:
            failed += 1
        print(f"  [{status}] {label} ({dt:.1f}s)")
    print("=" * 72)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
