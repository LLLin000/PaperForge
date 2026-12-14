#!/usr/bin/env python3
"""L0 gate for the Product Behavior Contract ledger.

Checks:
  * contract ID format/uniqueness and fixed domain set;
  * Priority / Required Evidence / Status enums;
  * Status/evidence consistency (COVERED must meet Required Evidence; no history-only);
  * auto-generated summary matches the detail tables;
  * referenced repo paths exist (reference integrity only, NOT coverage proof);
  * impact-mapping mentions only existing contract IDs;
  * ratchet baseline: IDs stable, deprecated IDs never reused, changes declared
    via an updated baseline;
  * optional PR body declaration (`--pr-body` / `--pr-body-env`) syntax + IDs.

This script is intentionally stdlib-only and fast (<1s), suitable for preflight
and the L0 static CI job.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DOC_PATH = REPO_ROOT / "docs" / "PRODUCT-BEHAVIOR-CONTRACT.md"
BASELINE_PATH = REPO_ROOT / "tests" / "contracts_ratchet.json"

SUMMARY_START = "<!-- CONTRACT-SUMMARY:START -->"
SUMMARY_END = "<!-- CONTRACT-SUMMARY:END -->"

DOMAINS: tuple[tuple[str, str], ...] = (
    ("RT", "运行时、安装与升级"),
    ("CFG", "配置、凭据与设置"),
    ("LIB", "文献库同步、索引与 Base"),
    ("UI", "Companion、搜索与导航 UI"),
    ("CITE", "引用与写作"),
    ("PDF", "PDF 阅读器与无损批注"),
    ("READ", "深读、Living Memory 与研究记录"),
    ("OCR", "OCR 管线、对象与渲染"),
    ("MEM", "Memory DB、Embedding 与检索"),
    ("AGT", "Agent / MCP / Skills"),
    ("STO", "存储、归属、迁移与恢复"),
    ("STATE", "跨进程状态、可靠性与并发"),
    ("A11Y", "UI 规范、无障碍、主题与 i18n"),
    ("PERF", "性能与资源预算"),
    ("REL", "打包、发布与跨平台"),
)
DOMAIN_CODES = {code for code, _ in DOMAINS}
DOMAIN_TITLES = dict(DOMAINS)

ID_RE = re.compile(r"\b([A-Z][A-Z0-9]*-\d{3})\b")
ROW_ID_RE = re.compile(r"^[A-Z][A-Z0-9]*-\d{3}$")
PRIORITIES = ("P0", "P1", "P2")
STATUSES = ("COVERED", "PARTIAL", "MISSING", "DEFECT", "RULE")
REQUIRED_RE = re.compile(
    r"^(?:L[0-4](?:/L[0-4])*(?:\+(?:语料|故障注入|benchmark|人工验收))?|RULE)$"
)
EVIDENCE_TAG_RE = re.compile(
    r"\b(auto|bench|run|manual)\((L[0-4])(?:\+([^)]+))?\)"
)
REPO_PATH_RE = re.compile(
    r"(?<![\w./-])((?:\.github|paperforge|scripts|tests|docs|crates)/[A-Za-z0-9_./-]+)"
)


def parse_detail_rows(doc_text: str) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for raw in doc_text.splitlines():
        line = raw.strip()
        if not line.startswith("|") or not line.endswith("|"):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if len(cells) != 7:
            continue
        if not ROW_ID_RE.match(cells[0]):
            continue
        rows.append(
            {
                "id": cells[0],
                "summary": cells[1],
                "priority": cells[2],
                "required_evidence": cells[3],
                "evidence": cells[4],
                "status": cells[5],
                "gap": cells[6],
            }
        )
    return rows


def _repo_path_tokens(text: str) -> list[str]:
    paths: list[str] = []
    for match in REPO_PATH_RE.finditer(text):
        path = match.group(1).rstrip(".,;:)`")
        path = path.split("::", 1)[0]
        if path.endswith("/"):
            path = path.rstrip("/")
        if path and path not in paths:
            paths.append(path)
    return paths


def _validate_path_exists(path: str, context: str, errors: list[str]) -> None:
    if not (REPO_ROOT / path).exists():
        errors.append(f"{context}: referenced repo path does not exist: {path}")


def validate_evidence_and_levels(row: dict[str, str], errors: list[str]) -> None:
    cid = row["id"]
    evidence = row["evidence"]
    status = row["status"]
    required = row["required_evidence"]

    for path in _repo_path_tokens(evidence):
        _validate_path_exists(path, f"{cid} evidence", errors)

    if evidence == "—":
        if status in ("COVERED", "PARTIAL"):
            errors.append(f"{cid}: status {status} requires non-empty evidence")
        return

    tags = EVIDENCE_TAG_RE.findall(evidence)
    if not tags and not evidence.startswith("history:"):
        errors.append(
            f"{cid}: evidence must be typed: auto(Lx)/bench(Lx)/run(Lx)/manual(Lx) or history:"
        )

    if status != "COVERED":
        return

    # COVERED must be backed by active evidence, never history-only.
    if not tags:
        errors.append(f"{cid}: COVERED cannot rely on history-only evidence")
        return

    levels = {lvl for _, lvl, _ in tags}
    alternatives = [part.strip() for part in required.split("+")[0].split("/") if part.strip()]
    if required == "RULE":
        errors.append(f"{cid}: RULE required evidence is only valid for RULE status")
        return
    if not any(alt in levels for alt in alternatives):
        errors.append(
            f"{cid}: COVERED evidence levels {sorted(levels)} do not satisfy Required Evidence {required!r}"
        )

    modifier = required.split("+", 1)[1] if "+" in required else ""
    if modifier == "语料" and not any(k in evidence for k in ("语料", "corpus", "代表")):
        errors.append(f"{cid}: required '+语料' not evidenced in evidence column")
    elif modifier == "故障注入" and not any(
        k in evidence for k in ("故障注入", "tests/chaos", "fault", "failure")
    ):
        errors.append(f"{cid}: required '+故障注入' not evidenced in evidence column")
    elif modifier == "benchmark" and not (
        any(kind == "bench" for kind, _, _ in tags)
        or "benchmark" in evidence
        or "perf-" in evidence
    ):
        errors.append(f"{cid}: required '+benchmark' not evidenced in evidence column")
    elif modifier == "人工验收" and not (
        any(kind in ("run", "manual") and lvl == "L4" for kind, lvl, _ in tags)
        or "人工" in evidence
    ):
        errors.append(f"{cid}: required '+人工验收' not evidenced in evidence column")

    # A directory-only auto() path is reference completeness, not proof of coverage.
    auto_paths: list[str] = []
    for part in re.split(r"[；;]", evidence):
        if "auto(" in part:
            auto_paths.extend(_repo_path_tokens(part))
    if auto_paths and all((REPO_ROOT / p).is_dir() for p in auto_paths):
        errors.append(f"{cid}: COVERED auto evidence must cite a test/artifact file, not directories only")


def validate_contracts(rows: list[dict[str, str]], errors: list[str]) -> None:
    if not rows:
        errors.append("no contract rows parsed from document")
        return
    seen: dict[str, dict[str, str]] = {}
    for row in rows:
        cid = row["id"]
        if cid in seen:
            errors.append(f"duplicate contract ID: {cid}")
        seen[cid] = row
        domain = cid.split("-", 1)[0]
        if domain not in DOMAIN_CODES:
            errors.append(f"{cid}: unknown domain code {domain!r}")
        if not row["summary"]:
            errors.append(f"{cid}: empty contract description")
        if row["priority"] not in PRIORITIES:
            errors.append(f"{cid}: invalid priority {row['priority']!r}")
        if row["status"] not in STATUSES:
            errors.append(f"{cid}: invalid status {row['status']!r} (mixed statuses forbidden)")
        if not REQUIRED_RE.match(row["required_evidence"]):
            errors.append(f"{cid}: invalid required evidence {row['required_evidence']!r}")
        if row["status"] == "RULE":
            if row["required_evidence"] != "RULE":
                errors.append(f"{cid}: RULE status requires Required Evidence=RULE")
        elif row["required_evidence"] == "RULE":
            errors.append(f"{cid}: Required Evidence=RULE only valid with RULE status")
        if row["status"] in ("PARTIAL", "MISSING", "DEFECT") and (
            not row["gap"] or row["gap"] == "—"
        ):
            errors.append(f"{cid}: status {row['status']} requires a non-empty Gap / 说明")
        if row["status"] == "COVERED" and row["gap"] != "—":
            errors.append(f"{cid}: COVERED must have Gap=— (move caveats to PARTIAL/gap)")
        validate_evidence_and_levels(row, errors)

    # The three special known defect entries are explicitly recorded, and
    # mixed-status markers must never reappear anywhere in a table.
    for cid in ("CITE-008", "STATE-014", "UI-012"):
        row = seen.get(cid)
        if row and row["status"] != "DEFECT":
            errors.append(
                f"{cid}: known confirmed behavior gap must remain DEFECT until fixed (got {row['status']})"
            )


def build_summary(rows: list[dict[str, str]]) -> str:
    total = len(rows)
    priorities = Counter(r["priority"] for r in rows)
    statuses = Counter(r["status"] for r in rows)
    lines = [
        "| 指标 | 值 |",
        "| --- | --- |",
        f"| 契约总数 | {total} |",
        f"| 领域数 | {len(DOMAINS)} |",
        f"| Priority P0 / P1 / P2 | {priorities['P0']} / {priorities['P1']} / {priorities['P2']} |",
        "| Status COVERED / PARTIAL / MISSING / DEFECT / RULE | "
        + " / ".join(str(statuses[s]) for s in STATUSES)
        + " |",
        "",
        "| 领域 | 代码 | 契约数 | COVERED | PARTIAL | MISSING | DEFECT | RULE |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for code, title in DOMAINS:
        domain_rows = [r for r in rows if r["id"].startswith(code + "-")]
        c = Counter(r["status"] for r in domain_rows)
        lines.append(
            f"| {title} | `{code}` | {len(domain_rows)} | {c['COVERED']} | {c['PARTIAL']} | "
            f"{c['MISSING']} | {c['DEFECT']} | {c['RULE']} |"
        )
    return "\n".join(lines)


def extract_summary_block(doc_text: str) -> str | None:
    start = doc_text.find(SUMMARY_START)
    end = doc_text.find(SUMMARY_END)
    if start == -1 or end == -1 or end < start:
        return None
    return doc_text[start + len(SUMMARY_START) : end].strip()


def validate_summary(doc_text: str, rows: list[dict[str, str]], errors: list[str]) -> None:
    expected = build_summary(rows)
    actual = extract_summary_block(doc_text)
    if actual is None:
        errors.append("document missing CONTRACT-SUMMARY markers")
    elif actual != expected:
        errors.append(
            "generated summary block is out of date; run "
            "`python scripts/contracts_lint.py --write-summary`"
        )


def update_summary_block(doc_text: str, rows: list[dict[str, str]]) -> str:
    expected = build_summary(rows)
    start = doc_text.find(SUMMARY_START)
    end = doc_text.find(SUMMARY_END)
    if start == -1 or end == -1 or end < start:
        raise ValueError("document missing CONTRACT-SUMMARY markers")
    before = doc_text[: start + len(SUMMARY_START)]
    after = doc_text[end:]
    return before + "\n" + expected + "\n" + after


def validate_impact_mapping(doc_text: str, valid_ids: set[str], errors: list[str]) -> None:
    start = doc_text.find("## 3. 变更影响映射")
    end = doc_text.find("\n## 4.", start)
    if start == -1 or end == -1:
        errors.append("document missing impact-mapping section (## 3 / ## 4)")
        return
    section = doc_text[start:end]
    for m in ID_RE.finditer(section):
        cid = m.group(1)
        if cid not in valid_ids:
            errors.append(f"impact mapping references unknown contract ID: {cid}")
    for path in _repo_path_tokens(section):
        _validate_path_exists(path, "impact mapping", errors)
    for label in ("Direct", "Related", "Release"):
        if label not in section:
            errors.append(f"impact mapping missing {label} tier")


def validate_all_doc_paths(doc_text: str, errors: list[str]) -> None:
    """Every repo-relative path written in the document must exist."""
    for path in _repo_path_tokens(doc_text):
        _validate_path_exists(path, "document", errors)


def build_baseline(rows: list[dict[str, str]], deprecated: dict[str, str]) -> dict[str, Any]:
    return {
        "schema_version": 1,
        "updated": _dt.date.today().isoformat(),
        "contracts": {
            r["id"]: {
                "priority": r["priority"],
                "required_evidence": r["required_evidence"],
                "status": r["status"],
            }
            for r in rows
        },
        "deprecated": dict(sorted(deprecated.items())),
    }


def validate_ratchet(rows: list[dict[str, str]], baseline_path: Path, errors: list[str]) -> None:
    if not baseline_path.exists():
        errors.append(f"ratchet baseline missing: {baseline_path}; run --write-baseline")
        return
    try:
        baseline = json.loads(baseline_path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        errors.append(f"ratchet baseline is not valid JSON: {exc}")
        return
    if not isinstance(baseline, dict) or baseline.get("schema_version") != 1:
        errors.append("ratchet baseline schema_version must be 1")
        return
    base_contracts = baseline.get("contracts")
    deprecated = baseline.get("deprecated", {})
    if not isinstance(base_contracts, dict) or not isinstance(deprecated, dict):
        errors.append("ratchet baseline must contain contracts and deprecated objects")
        return

    current = {r["id"]: r for r in rows}
    for cid in deprecated:
        if not isinstance(deprecated[cid], str) or not deprecated[cid].strip():
            errors.append(f"ratchet deprecated entry {cid} needs a reason")
        if cid in current:
            errors.append(f"ratchet ID {cid} is deprecated and must not be reused")
    for cid in base_contracts:
        if cid not in current and cid not in deprecated:
            errors.append(
                f"ratchet: contract {cid} removed without deprecation "
                "(add it to deprecated with reason)"
            )
    for cid, row in current.items():
        if cid not in base_contracts:
            errors.append(f"ratchet: new contract {cid} not declared in baseline; run --write-baseline")
            continue
        base = base_contracts[cid]
        for key in ("priority", "required_evidence", "status"):
            expected = base.get(key)
            actual = row[key]
            if expected != actual:
                errors.append(
                    f"ratchet: {cid}.{key} changed {expected!r} -> {actual!r} without updated baseline; "
                    "review the transition, then run --write-baseline"
                )


def update_baseline(path: Path, rows: list[dict[str, str]]) -> None:
    old_deprecated: dict[str, str] = {}
    if path.exists():
        try:
            old = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(old, dict) and isinstance(old.get("deprecated"), dict):
                old_deprecated = {str(k): str(v) for k, v in old["deprecated"].items()}
        except Exception:  # noqa: BLE001
            old_deprecated = {}
    current_ids = {r["id"] for r in rows}
    old_deprecated = {k: v for k, v in old_deprecated.items() if k not in current_ids}
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(build_baseline(rows, old_deprecated), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


# ---------------------------------------------------------------------------
# PR body declaration


def _strip_comments(text: str) -> str:
    return re.sub(r"<!--.*?-->", "", text, flags=re.S)


def validate_pr_body(text: str, valid_ids: set[str], errors: list[str]) -> None:
    cleaned = _strip_comments(text or "")
    header = re.search(r"^##\s+Product Behavior Contracts\s*$", cleaned, flags=re.M)
    if not header:
        errors.append(
            "PR body missing '## Product Behavior Contracts' section "
            "(use .github/PULL_REQUEST_TEMPLATE.md)"
        )
        return
    rest = cleaned[header.end() :]
    next_h2 = re.search(r"^##\s+", rest, flags=re.M)
    section = rest[: next_h2.start()] if next_h2 else rest

    labels = list(
        re.finditer(
            r"^\s*(Direct|Related|Evidence|Not applicable(?:\s*/\s*Exceptions)?|Exceptions)\s*:\s*(.*)$",
            section,
            flags=re.M,
        )
    )
    blocks: dict[str, str] = {}
    for i, m in enumerate(labels):
        label = m.group(1)
        key = "not_applicable" if label.startswith("Not applicable") or label == "Exceptions" else label.lower()
        end = labels[i + 1].start() if i + 1 < len(labels) else len(section)
        first = m.group(2).strip()
        body = section[m.end() : end].strip()
        blocks[key] = (first + "\n" + body).strip()

    for required in ("direct", "related", "evidence", "not_applicable"):
        if required not in blocks:
            errors.append(f"PR declaration missing '{required}' field")
    if errors:
        return

    def _meaningful(content: str) -> bool:
        lines = []
        for line in content.splitlines():
            s = line.strip().lstrip("-*").strip()
            for prefix in ("Command / test / artifact:", "Result:", "Reason:"):
                if s.startswith(prefix):
                    s = s[len(prefix) :].strip()
                    break
            if not s or s in {"ID:", "none", "None", "N/A"}:
                continue
            lines.append(s)
        return bool(lines)

    direct_ids = ID_RE.findall(blocks["direct"])
    related_ids = ID_RE.findall(blocks["related"])
    bad = sorted({cid for cid in direct_ids + related_ids if cid not in valid_ids})
    for cid in bad:
        errors.append(f"PR declaration references unknown contract ID: {cid}")

    touched_none = bool(
        re.search(r"^\s*(?:Touched contracts\s*:\s*)?none\s*$", blocks["direct"], flags=re.I | re.M)
        or re.search(r"Touched contracts\s*:\s*none", cleaned, flags=re.I)
    )
    if not direct_ids and not related_ids:
        if "none" not in blocks["direct"].lower() and not touched_none:
            errors.append(
                "PR declaration must list Direct/Related contract IDs, "
                "or declare 'Direct: none' / 'Touched contracts: none'"
            )
        if not _meaningful(blocks["not_applicable"]):
            errors.append(
                "PR declaration with no touched contracts requires a non-empty reason under Not applicable / Exceptions"
            )
    elif not blocks["not_applicable"].strip():
        errors.append("PR declaration missing exception/reason notes field content (write 'none' if not applicable)")

    if not _meaningful(blocks["evidence"]):
        errors.append(
            "PR declaration Evidence is empty or still the template placeholder; "
            "record command/test/artifact and result"
        )

    # Placeholder lines left unedited are rejected.
    if re.search(r"^\s*-\s*ID:\s*$", section, flags=re.M):
        errors.append("PR declaration still contains template placeholder '- ID:'")


# ---------------------------------------------------------------------------


def validate_doc(
    doc_path: Path,
    baseline_path: Path,
    *,
    pr_body: str | None = None,
) -> tuple[list[dict[str, str]], list[str]]:
    errors: list[str] = []
    if not doc_path.exists():
        return [], [f"contract document missing: {doc_path}"]
    doc_text = doc_path.read_text(encoding="utf-8")
    rows = parse_detail_rows(doc_text)
    validate_contracts(rows, errors)
    validate_summary(doc_text, rows, errors)
    validate_all_doc_paths(doc_text, errors)
    validate_impact_mapping(doc_text, {r["id"] for r in rows}, errors)
    validate_ratchet(rows, baseline_path, errors)
    if pr_body is not None:
        validate_pr_body(pr_body, {r["id"] for r in rows}, errors)
    return rows, errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--doc", type=Path, default=DOC_PATH)
    parser.add_argument("--baseline", type=Path, default=BASELINE_PATH)
    parser.add_argument("--write-summary", action="store_true", help="Regenerate the stats block in the doc")
    parser.add_argument("--write-baseline", action="store_true", help="Record current contracts as ratchet baseline")
    parser.add_argument("--pr-body", type=Path, help="Validate a saved PR body file")
    parser.add_argument("--pr-body-env", help="Read PR body from this environment variable (CI)")
    args = parser.parse_args(argv)

    if not args.doc.exists():
        print(f"[contracts] missing document: {args.doc}", file=sys.stderr)
        return 1
    doc_text = args.doc.read_text(encoding="utf-8")
    rows = parse_detail_rows(doc_text)

    if args.write_summary:
        updated = update_summary_block(doc_text, rows)
        args.doc.write_text(updated, encoding="utf-8")
        print(f"[contracts] summary updated ({len(rows)} contracts)")

    if args.write_baseline:
        update_baseline(args.baseline, rows)
        print(f"[contracts] ratchet baseline updated ({len(rows)} contracts)")

    pr_body: str | None = None
    if args.pr_body is not None:
        if not args.pr_body.exists():
            print(f"[contracts] PR body file missing: {args.pr_body}", file=sys.stderr)
            return 1
        pr_body = args.pr_body.read_text(encoding="utf-8")
    elif args.pr_body_env:
        if args.pr_body_env not in os.environ:
            print(f"[contracts] PR body env var not set: {args.pr_body_env}", file=sys.stderr)
            return 1
        pr_body = os.environ[args.pr_body_env]

    _, errors = validate_doc(args.doc, args.baseline, pr_body=pr_body)
    if errors:
        print(f"[contracts] FAILED ({len(errors)}):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    status_counts = Counter(r["status"] for r in rows)
    print(
        f"[contracts] OK: {len(rows)} contracts, {len(DOMAINS)} domains, "
        + ", ".join(f"{s}={status_counts[s]}" for s in STATUSES)
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
