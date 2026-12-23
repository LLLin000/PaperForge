"""Unified CLI Orchestrator for the PaperForge 4-Vault Preflight Suite.

Usage:
    python scripts/dev/preflight/run_preflight.py --suite all
    python scripts/dev/preflight/run_preflight.py --vaults 2,3 --update-baselines
    python scripts/dev/preflight/run_preflight.py --rebuild-golden --report-dir target/preflight-report
    python scripts/dev/preflight/run_preflight.py --shadow-vault D:/L/OB/Literature-hub
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# Support running directly as `python scripts/dev/preflight/run_preflight.py`
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from scripts.dev.preflight.golden_vaults import (
    REPO_ROOT,
    VAULT_SPECS,
    build_shadow_vault,
    ensure_golden_vaults,
)
from scripts.dev.preflight.journeys import JOURNEY_REGISTRY, run_shadow_vault_smoke
from scripts.dev.preflight.sandbox import VaultSandbox
from scripts.dev.preflight.ui_auditor import (
    JourneyResult,
    PreflightReport,
    UIAuditor,
    generate_html_report,
    verify_pixel_diff_detector,
)

# ANSI color helpers (gracefully disabled on non-TTY pipes if desired)
_USE_COLOR = sys.stdout.isatty()


def _c(code: str, text: str) -> str:
    return f"\033[{code}m{text}\033[0m" if _USE_COLOR else text


def _ok(text: str) -> str:
    return _c("32;1", text)


def _fail(text: str) -> str:
    return _c("31;1", text)


def _warn(text: str) -> str:
    return _c("33;1", text)


def _dim(text: str) -> str:
    return _c("2", text)


def _parse_vault_ids(raw: str) -> list[str]:
    ids: list[str] = []
    for part in raw.split(","):
        tok = part.strip()
        if not tok:
            continue
        if tok not in JOURNEY_REGISTRY:
            raise ValueError(f"Unknown vault selector '{tok}'. Valid: 1,2,3,4")
        if tok not in ids:
            ids.append(tok)
    if not ids:
        raise ValueError("No valid vault IDs selected.")
    return ids


def _cell(text: str, width: int, color_fn: Any = None, align: str = "<") -> str:
    padded = f"{text:{align}{width}}"
    return color_fn(padded) if color_fn else padded


def _print_summary_table(report: PreflightReport, html_path: Path, json_path: Path) -> None:
    print("\n" + "=" * 92)
    badge = _ok("ALL PASS") if report.passed else _fail("FAILED")
    print(f" PaperForge 4-Vault Preflight Suite [{report.run_id}] — {badge}")
    print("=" * 92)
    header = f" {'Vault':<24} {'Status':<8} {'Time':>6} {'Assert':>8} {'Panels':>7} {'8-Law':>6} {'Drift':>6} {'Golden':>10}"
    print(_dim(header))
    print("-" * 92)

    for j in report.journeys:
        status_s = _cell("PASS", 8, _ok) if j.passed else _cell("FAIL", 8, _fail)
        a_pass = sum(1 for a in j.assertions if a["passed"])
        a_tot = len(j.assertions)
        v_cnt = sum(
            sum(1 for v in a.violations if v.severity == "error")
            for a in j.audits
        )
        d_cnt = sum(1 for d in j.diffs if d.status == "drift")
        g_info = report.golden_integrity.get(j.vault_id, {})
        g_ok = bool(g_info.get("untouched", False))
        g_s = _cell("OK", 10, _ok, ">") if g_ok else _cell("MODIFIED", 10, _fail, ">")
        v_s = _cell("0", 6, _ok, ">") if v_cnt == 0 else _cell(str(v_cnt), 6, _fail, ">")
        d_s = _cell("0", 6, _ok, ">") if d_cnt == 0 else _cell(str(d_cnt), 6, _fail, ">")
        print(
            f" {j.vault_id:<24} {status_s} {j.duration_s:>5.1f}s "
            f"{f'{a_pass}/{a_tot}':>8} {len(j.audits):>7} {v_s} {d_s} {g_s}"
        )
        for a in j.assertions:
            if not a["passed"]:
                print(f"    {_fail('x')} {a['name']}: {a.get('detail', '')}")
        if j.error:
            print(f"    {_fail('ERROR')} {j.error}")

    print("-" * 92)
    print(f" JSON Report : {json_path}")
    print(f" Contact Sheet: {html_path}")
    print("=" * 92 + "\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="PaperForge 4-Vault Local Preflight & 7-Law UI Fortress"
    )
    parser.add_argument(
        "--suite",
        choices=("all", "vaults", "ui"),
        default="all",
        help="Run full suite, vaults-only (1,2,4), or UI-heavy vault (3).",
    )
    parser.add_argument(
        "--vaults",
        default=None,
        help="Comma-separated vault numbers to run (e.g. 1,2,3,4). Overrides --suite.",
    )
    parser.add_argument(
        "--update-baselines",
        action="store_true",
        help="Overwrite visual baseline PNGs with current screenshots.",
    )
    parser.add_argument(
        "--rebuild-golden",
        action="store_true",
        help="Force rebuild of all 4 persistent golden vaults before running.",
    )
    parser.add_argument(
        "--shadow-vault",
        default=None,
        help="Optional real vault path to clone as an ephemeral WAL-safe shadow vault.",
    )
    parser.add_argument(
        "--report-dir",
        default=str(REPO_ROOT / "target" / "preflight-report"),
        help="Output directory for report.json, index.html, shots/, diffs/.",
    )
    parser.add_argument(
        "--keep-sandbox",
        action="store_true",
        help="Keep ephemeral sandbox dirs after run for debugging.",
    )
    args = parser.parse_args(argv)

    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    report_dir = Path(args.report_dir)
    if not report_dir.is_absolute():
        report_dir = (REPO_ROOT / report_dir).resolve()
    report_dir.mkdir(parents=True, exist_ok=True)
    baselines_dir = REPO_ROOT / ".pf-qa-vaults" / "baselines"

    print(_dim(f"[preflight] Ensuring golden vaults (rebuild={args.rebuild_golden})..."))
    ensure_golden_vaults(rebuild=args.rebuild_golden)

    if not verify_pixel_diff_detector(report_dir / "_selftest"):
        print(_fail("[preflight] Pixel-diff detector self-test FAILED!"))
        return 2
    print(_ok("[preflight] Pixel-diff detector self-test: PASS (synthetic 6px shift detected)"))

    shadow_path: Path | None = None
    if args.shadow_vault:
        src = Path(args.shadow_vault)
        if not src.is_dir():
            print(_fail(f"[preflight] --shadow-vault path does not exist: {src}"))
            return 2
        dest = REPO_ROOT / "target" / "_preflight_run" / f"{run_id}_shadow"
        print(_dim(f"[preflight] Cloning WAL-safe lightweight shadow vault {src} -> {dest / 'vault'}..."))
        build_shadow_vault(src, dest / "vault", lightweight=True)
        (dest / "zotero").mkdir(parents=True, exist_ok=True)
        (dest / "pf_home").mkdir(parents=True, exist_ok=True)
        shadow_path = dest
        print(_ok(f"[preflight] Shadow vault ready at {shadow_path}"))

    if args.vaults:
        selected_ids = _parse_vault_ids(args.vaults)
    elif args.suite == "ui":
        selected_ids = ["3"]
    elif args.suite == "vaults":
        selected_ids = ["1", "2", "4"]
    else:
        selected_ids = ["1", "2", "3", "4"]

    # Ignore only benign Obsidian startup chatter that doesn't represent plugin crashes
    auditor = UIAuditor(
        output_dir=report_dir,
        baselines_dir=baselines_dir,
        update_baselines=args.update_baselines,
        diff_threshold_pct=0.25,
    )

    journeys: list[JourneyResult] = []
    golden_integrity: dict[str, dict[str, Any]] = {}

    for vid in selected_ids:
        vault_name, runner = JOURNEY_REGISTRY[vid]
        print(f"\n{_warn(f'>>> Running Vault {vid}: {vault_name}')}")
        try:
            with VaultSandbox(
                vault_name,
                keep_sandbox=args.keep_sandbox,
                run_id=f"{run_id}_{vid}",
            ) as sb:
                j_res = runner(sb, auditor)
                journeys.append(j_res)
            golden_integrity[vault_name] = {
                "pre_sha": sb.pre_sha,
                "post_sha": sb.post_sha,
                "untouched": bool(sb.integrity_ok),
            }
        except AssertionError as exc:
            # Raised if golden vault integrity SHA changed during run
            golden_integrity[vault_name] = {
                "pre_sha": "",
                "post_sha": "",
                "untouched": False,
                "error": str(exc),
            }
            journeys.append(
                JourneyResult(
                    vault_id=vault_name,
                    passed=False,
                    duration_s=0.0,
                    error=f"Golden integrity check failed: {exc}",
                )
            )
        except Exception as exc:  # noqa: BLE001
            journeys.append(
                JourneyResult(
                    vault_id=vault_name,
                    passed=False,
                    duration_s=0.0,
                    error=f"Sandbox failure: {type(exc).__name__}: {exc}",
                )
            )

    if shadow_path is not None:
        print(f"\n{_warn('>>> Running Shadow Vault Smoke (Read-Only Clone + Minimal CSS Stress)')}")
        try:
            with VaultSandbox(
                shadow_path,
                keep_sandbox=args.keep_sandbox,
                run_id=f"{run_id}_shadow",
            ) as sb:
                s_res = run_shadow_vault_smoke(sb, auditor)
                journeys.append(s_res)
            golden_integrity["shadow-vault"] = {
                "pre_sha": sb.pre_sha,
                "post_sha": sb.post_sha,
                "untouched": bool(sb.integrity_ok),
            }
        except Exception as exc:  # noqa: BLE001
            journeys.append(
                JourneyResult(
                    vault_id="shadow-vault",
                    passed=False,
                    duration_s=0.0,
                    error=f"Shadow sandbox failure: {type(exc).__name__}: {exc}",
                )
            )
        finally:
            if not args.keep_sandbox:
                import shutil as _shutil
                _shutil.rmtree(shadow_path, ignore_errors=True)

    total_violations = sum(
        sum(1 for v in a.violations if v.severity == "error")
        for j in journeys
        for a in j.audits
    )
    total_drifts = sum(
        1 for j in journeys for d in j.diffs if d.status == "drift"
    )
    expected_golden_count = len(selected_ids) + (1 if shadow_path is not None else 0)
    all_golden_ok = all(
        info.get("untouched", False) for info in golden_integrity.values()
    ) and len(golden_integrity) == expected_golden_count

    overall_passed = (
        all(j.passed for j in journeys)
        and total_violations == 0
        and total_drifts == 0
        and all_golden_ok
    )

    report = PreflightReport(
        run_id=run_id,
        timestamp=datetime.now(timezone.utc).isoformat(),
        suite=args.suite,
        passed=overall_passed,
        golden_integrity=golden_integrity,
        journeys=journeys,
        summary={
            "selected_vaults": [JOURNEY_REGISTRY[i][0] for i in selected_ids],
            "total_vaults_available": len(VAULT_SPECS),
            "journeys_passed": sum(1 for j in journeys if j.passed),
            "journeys_total": len(journeys),
            "panels_audited": sum(len(j.audits) for j in journeys),
            "violations": total_violations,
            "visual_drifts": total_drifts,
            "golden_untouched": all_golden_ok,
            "shadow_vault": str(shadow_path) if shadow_path else None,
        },
    )

    json_path = report_dir / "report.json"
    html_path = report_dir / "index.html"
    json_path.write_text(
        json.dumps(report.to_dict(), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    generate_html_report(report, html_path)
    _print_summary_table(report, html_path, json_path)

    return 0 if overall_passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
