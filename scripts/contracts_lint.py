#!/usr/bin/env python3
"""L0 gate for the Product Behavior Contract ledger.

Checks:
  * contract ID format/uniqueness and fixed domain set;
  * Priority / Required Evidence / Status enums and gap requirements;
  * per-entry evidence parsing, traceability, and Required Evidence satisfaction
    (history evidence never counts as active evidence; L0 does not prove semantic
    coverage — it only checks structure, references and declared evidence levels);
  * auto-generated summary matches the detail tables;
  * referenced repo paths exist (reference integrity only, NOT coverage proof);
  * impact-mapping mentions only existing contract IDs;
  * ratchet local consistency plus optional cross-revision transition against a
    base git revision (no silent deletion/downgrade/requirement weakening);
  * optional PR declaration validation (syntax, duplicate fields, Evidence
    command+result, changed-files scope guard, ratchet exception declarations).

This script is intentionally stdlib-only and fast (<1s), suitable for preflight
and the L0 static CI job.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as _dt
import json
import os
import re
import subprocess
import sys
import tempfile
from collections import Counter
from dataclasses import dataclass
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
PRIORITY_STRENGTH = {"P0": 3, "P1": 2, "P2": 1}
STATUSES = ("COVERED", "PARTIAL", "MISSING", "DEFECT", "RULE")
STATUS_RANK = {"MISSING": 1, "PARTIAL": 2, "COVERED": 3}
REQUIRED_RE = re.compile(
    r"^(?:L[0-4](?:/L[0-4])*(?:\+(?:语料|故障注入|benchmark|人工验收))?|RULE)$"
)
REQUIRED_MODIFIERS = ("语料", "故障注入", "benchmark", "人工验收")
EVIDENCE_ENTRY_RE = re.compile(
    r"^(?P<kind>auto|bench|run|manual)\((?P<level>L[0-4])(?P<modifier>\+[^)]+)?\)\s+(?P<details>.+)$"
)
HISTORY_RE = re.compile(r"^history:\s+(?P<details>.+)$")
COMMIT_RE = re.compile(r"\bcommit\s+([0-9a-f]{7,40})\b", re.I)
WORKFLOW_RE = re.compile(r"\bworkflow\s*#?\d+", re.I)
DATE_RE = re.compile(r"\b20\d{2}-\d{2}-\d{2}\b")
REPO_PATH_RE = re.compile(
    r"(?<![\w./-])((?:\.github|paperforge|scripts|tests|docs|crates)/[A-Za-z0-9_./-]+)"
)

# Candidate high-risk production paths (per docs/PRODUCT-BEHAVIOR-CONTRACT.md §3).
HIGH_RISK_PREFIXES = (
    "paperforge/plugin/styles.css",
    "paperforge/plugin/src/",
    "paperforge/memory/",
    "paperforge/journal_metrics.py",
    "crates/paperforge-daemon/src/",
)
PRODUCTION_PREFIXES = ("paperforge/", "crates/")


@dataclass(frozen=True)
class EvidenceEntry:
    raw: str
    kind: str
    level: str | None
    modifier: str
    details: str
    paths: tuple[str, ...]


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


def _is_test_entry_file(path: str) -> bool:
    full = REPO_ROOT / path
    if not full.is_file():
        return False
    if path.startswith("tests/") or "/tests/" in path:
        return True
    if path.startswith("scripts/") or path.startswith(".github/workflows/"):
        return True
    if path.endswith(".rs"):
        try:
            return "#[cfg(test)]" in full.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            return False
    return False


def _is_history_or_commit_or_workflow(details: str) -> bool:
    if COMMIT_RE.search(details) or WORKFLOW_RE.search(details):
        return True
    return any((REPO_ROOT / p).is_file() for p in _repo_path_tokens(details))


def parse_evidence_entries(evidence: str, cid: str, errors: list[str]) -> list[EvidenceEntry]:
    if evidence.strip() in ("", "—"):
        return []
    entries: list[EvidenceEntry] = []
    for raw_part in re.split(r"[；;]", evidence):
        raw = raw_part.strip()
        if not raw:
            continue
        m = EVIDENCE_ENTRY_RE.match(raw)
        if m:
            entry = EvidenceEntry(
                raw=raw,
                kind=m.group("kind"),
                level=m.group("level"),
                modifier=m.group("modifier") or "",
                details=m.group("details").strip(),
                paths=tuple(_repo_path_tokens(m.group("details"))),
            )
            entries.append(entry)
            continue
        hm = HISTORY_RE.match(raw)
        if hm:
            entries.append(
                EvidenceEntry(
                    raw=raw,
                    kind="history",
                    level=None,
                    modifier="",
                    details=hm.group("details").strip(),
                    paths=tuple(_repo_path_tokens(hm.group("details"))),
                )
            )
            continue
        errors.append(
            f"{cid}: evidence entry must start with auto/bench/run/manual(Lx) or history: — got {raw!r}"
        )
    return entries


def _validate_evidence_entry(entry: EvidenceEntry, cid: str, errors: list[str]) -> None:
    for path in entry.paths:
        _validate_path_exists(path, f"{cid} evidence", errors)

    if entry.kind == "auto":
        if not entry.paths:
            errors.append(f"{cid}: auto evidence must cite a concrete test/check file: {entry.raw!r}")
            return
        bad = [p for p in entry.paths if not _is_test_entry_file(p)]
        if bad:
            errors.append(
                f"{cid}: auto evidence must cite test/check entry files "
                f"(tests/, scripts/, workflow, or Rust cfg(test)); invalid: {', '.join(bad)}"
            )
    elif entry.kind in ("bench", "run"):
        if not _is_history_or_commit_or_workflow(entry.details):
            errors.append(
                f"{cid}: {entry.kind} evidence needs a commit/workflow run or existing repo artifact: "
                f"{entry.raw!r}"
            )
        bad_dirs = [p for p in entry.paths if not (REPO_ROOT / p).is_file()]
        if bad_dirs:
            errors.append(
                f"{cid}: {entry.kind} evidence path must be a file, not directory: {', '.join(bad_dirs)}"
            )
    elif entry.kind == "manual":
        if not DATE_RE.search(entry.details):
            errors.append(f"{cid}: manual evidence needs a date (YYYY-MM-DD): {entry.raw!r}")
        if not _is_history_or_commit_or_workflow(entry.details):
            errors.append(
                f"{cid}: manual evidence needs a report location/commit/workflow: {entry.raw!r}"
            )
    elif entry.kind == "history":
        if not _is_history_or_commit_or_workflow(entry.details):
            errors.append(
                f"{cid}: history evidence needs a traceable commit/workflow/report location: {entry.raw!r}"
            )


def _parse_required(required: str) -> tuple[list[str], str]:
    base, _, modifier = required.partition("+")
    alternatives = [part.strip() for part in base.split("/") if part.strip()]
    return alternatives, modifier


def _min_level(alternatives: list[str]) -> int:
    return min(int(alt[1:]) for alt in alternatives if re.fullmatch(r"L[0-4]", alt))


def _satisfies_modifier(entry: EvidenceEntry, modifier: str, min_level: int) -> bool:
    if entry.kind == "history" or entry.level is None:
        return False
    level_num = int(entry.level[1:])
    if level_num < min_level:
        return False
    if modifier in entry.modifier:
        return True
    if modifier == "benchmark":
        return entry.kind == "bench"
    if modifier == "故障注入":
        return any(
            p == "tests/chaos"
            or p.startswith("tests/chaos/")
            for p in entry.paths
        )
    if modifier == "语料":
        return any(
            p.startswith("tests/corpus/")
            or "/corpus/" in p
            or p.startswith("tests/fixtures/corpus/")
            for p in entry.paths
        )
    if modifier == "人工验收":
        return entry.kind in ("manual", "run") and entry.level == "L4"
    return False


def validate_evidence_and_levels(row: dict[str, str], errors: list[str]) -> None:
    cid = row["id"]
    evidence = row["evidence"]
    status = row["status"]
    required = row["required_evidence"]

    entries = parse_evidence_entries(evidence, cid, errors)
    for entry in entries:
        _validate_evidence_entry(entry, cid, errors)
    active = [e for e in entries if e.kind != "history"]

    if status in ("COVERED", "PARTIAL") and not evidence.strip():
        errors.append(f"{cid}: status {status} requires non-empty evidence")
        return
    if status == "COVERED":
        if required == "RULE":
            errors.append(f"{cid}: RULE required evidence is only valid for RULE status")
            return
        if not active:
            errors.append(f"{cid}: COVERED cannot rely on history-only or empty evidence")
            return
        alternatives, modifier = _parse_required(required)
        if not any(e.level in alternatives for e in active):
            errors.append(
                f"{cid}: COVERED active evidence levels "
                f"{sorted({str(e.level) for e in active})} do not satisfy Required Evidence {required!r}"
            )
            return
        if modifier:
            min_lvl = _min_level(alternatives)
            if not any(_satisfies_modifier(e, modifier, min_lvl) for e in active):
                errors.append(
                    f"{cid}: COVERED evidence does not structurally satisfy required '+{modifier}' "
                    "(tag modifier, tests/chaos path, bench entry, corpus path, or L4 manual/run)"
                )


def validate_contracts(rows: list[dict[str, str]], errors: list[str]) -> None:
    if not rows:
        errors.append("no contract rows parsed from document")
        return
    seen: set[str] = set()
    for row in rows:
        cid = row["id"]
        if cid in seen:
            errors.append(f"duplicate contract ID: {cid}")
        seen.add(cid)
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


def parse_impact_table(doc_text: str) -> list[dict[str, Any]]:
    start = doc_text.find("## 3. 变更影响映射")
    end = doc_text.find("\n## 4.", start)
    if start == -1 or end == -1:
        return []
    section = doc_text[start:end]
    rows: list[dict[str, Any]] = []
    for raw in section.splitlines():
        line = raw.strip()
        if not line.startswith("|") or not line.endswith("|"):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if len(cells) != 4:
            continue
        if not cells[0] or cells[0].startswith("---") or "改动位置" in cells[0]:
            continue
        paths = _repo_path_tokens(cells[0])
        direct_ids = ID_RE.findall(cells[1])
        related_ids = ID_RE.findall(cells[2])
        rows.append({"paths": paths, "direct": direct_ids, "related": related_ids})
    return rows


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


# ---------------------------------------------------------------------------
# Ratchet baseline and cross-revision transitions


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


def _read_baseline_file(path: Path, errors: list[str]) -> dict[str, Any] | None:
    if not path.exists():
        errors.append(f"ratchet baseline missing: {path}; run --write-baseline")
        return None
    try:
        baseline = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        errors.append(f"ratchet baseline is not valid JSON: {exc}")
        return None
    return baseline


def validate_baseline_structure(baseline: Any, errors: list[str]) -> bool:
    if not isinstance(baseline, dict) or baseline.get("schema_version") != 1:
        errors.append("ratchet baseline schema_version must be 1")
        return False
    contracts = baseline.get("contracts")
    deprecated = baseline.get("deprecated", {})
    if not isinstance(contracts, dict) or not isinstance(deprecated, dict):
        errors.append("ratchet baseline must contain contracts and deprecated objects")
        return False
    for cid, entry in contracts.items():
        if not isinstance(cid, str) or not ROW_ID_RE.match(cid):
            errors.append(f"ratchet baseline has invalid contract ID: {cid!r}")
            continue
        if not isinstance(entry, dict):
            errors.append(f"ratchet baseline {cid} entry must be an object")
            continue
        if entry.get("priority") not in PRIORITIES:
            errors.append(f"ratchet baseline {cid} has invalid priority: {entry.get('priority')!r}")
        if not isinstance(entry.get("required_evidence"), str) or not REQUIRED_RE.match(
            entry["required_evidence"]
        ):
            errors.append(
                f"ratchet baseline {cid} has invalid required_evidence: {entry.get('required_evidence')!r}"
            )
        if entry.get("status") not in STATUSES:
            errors.append(f"ratchet baseline {cid} has invalid status: {entry.get('status')!r}")
    for cid, reason in deprecated.items():
        if not isinstance(cid, str) or not ROW_ID_RE.match(cid):
            errors.append(f"ratchet deprecated has invalid contract ID: {cid!r}")
        if not isinstance(reason, str) or not reason.strip():
            errors.append(f"ratchet deprecated entry {cid} needs a reason")
    return True


def validate_ratchet(rows: list[dict[str, str]], baseline_path: Path, errors: list[str]) -> None:
    baseline = _read_baseline_file(baseline_path, errors)
    if baseline is None:
        return
    if not validate_baseline_structure(baseline, errors):
        return
    base_contracts: dict[str, Any] = baseline["contracts"]
    deprecated: dict[str, Any] = baseline.get("deprecated", {})
    current = {r["id"]: r for r in rows}

    for cid in deprecated:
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


def _git(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(root), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )


def load_base_baseline(
    base_rev: str, baseline_path: Path, errors: list[str], *, root: Path = REPO_ROOT
) -> dict[str, Any] | None:
    verify = _git(root, "rev-parse", "--verify", f"{base_rev}^{{commit}}")
    if verify.returncode != 0:
        errors.append(f"base revision not found in git history: {base_rev!r}")
        return None
    try:
        rel = baseline_path.resolve().relative_to(root.resolve()).as_posix()
    except ValueError:
        errors.append(f"baseline path is outside repository root: {baseline_path}")
        return None
    exists = _git(root, "cat-file", "-e", f"{base_rev}:{rel}")
    if exists.returncode != 0:
        return None
    show = _git(root, "show", f"{base_rev}:{rel}")
    if show.returncode != 0:
        errors.append(f"failed to read baseline from base revision {base_rev}: {show.stderr.strip()}")
        return None
    try:
        return json.loads(show.stdout)
    except Exception as exc:  # noqa: BLE001
        errors.append(f"base baseline is not valid JSON: {exc}")
        return None


def git_changed_files(
    base_rev: str, *, root: Path = REPO_ROOT, errors: list[str] | None = None
) -> list[str]:
    res = _git(root, "diff", "--name-only", f"{base_rev}...HEAD")
    if res.returncode != 0:
        res = _git(root, "diff", "--name-only", base_rev, "HEAD")
    if res.returncode != 0:
        if errors is not None:
            errors.append(f"failed to compute changed files against {base_rev}: {res.stderr.strip()}")
        return []
    return [line.strip().replace("\\", "/") for line in res.stdout.splitlines() if line.strip()]



def _required_is_strengthened(old: str, new: str) -> bool:
    old_alts, old_mod = _parse_required(old)
    new_alts, new_mod = _parse_required(new)
    if not set(new_alts).issubset(set(old_alts)):
        return False
    if old_mod:
        # Different modifiers are not ordered: only an identical modifier is preserved.
        return new_mod == old_mod
    return True if new_mod else set(new_alts) < set(old_alts)


def _status_is_downgraded(old: str, new: str) -> bool:
    if old == new:
        return False
    if old == "DEFECT":
        return False
    if new == "DEFECT":
        return False
    if old == "RULE" or new == "RULE":
        return True
    return STATUS_RANK.get(new, 0) < STATUS_RANK.get(old, 0)


def extract_exception_declarations(text: str) -> dict[str, str]:
    """Parse `- ID: reason` (or `- ID — reason`) lines into ID -> reason."""
    declarations: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip().lstrip("-*").strip()
        m = ID_RE.match(line)
        if not m:
            continue
        cid = m.group(1)
        rest = line[m.end() :].strip()
        rest = re.sub(r"^[:：\-—–]+\s*", "", rest).strip()
        if rest and not re.fullmatch(r"(?i)(none|n/a|id:)", rest):
            declarations[cid] = rest
    return declarations


def _require_exception(
    cid: str, transition: str, exceptions: dict[str, str], errors: list[str]
) -> None:
    if cid in exceptions and exceptions[cid].strip():
        return
    errors.append(
        f"ratchet transition needs PR declaration with ID and reason in "
        f"Not applicable / Exceptions: {cid} ({transition})"
    )


def validate_transition(
    base_baseline: dict[str, Any],
    rows: list[dict[str, str]],
    current_deprecated: dict[str, str],
    exceptions: dict[str, str],
    errors: list[str],
) -> None:
    if not validate_baseline_structure(base_baseline, errors):
        return
    base_contracts: dict[str, Any] = base_baseline["contracts"]
    base_deprecated: dict[str, str] = base_baseline.get("deprecated", {})
    current = {r["id"]: r for r in rows}

    # Deprecated history is permanent: never removed, never reused.
    for cid in base_deprecated:
        if cid not in current_deprecated:
            errors.append(f"ratchet deprecated history removed: {cid}")
        elif not str(current_deprecated[cid]).strip():
            errors.append(f"ratchet deprecated entry {cid} needs a reason")
        if cid in current:
            errors.append(f"ratchet ID {cid} is deprecated and must not be reused")
    for cid in current_deprecated:
        if cid in current:
            errors.append(f"ratchet ID {cid} is deprecated and must not be reused")
        if cid not in base_deprecated:
            _require_exception(cid, "new deprecation", exceptions, errors)

    for cid, base_entry in base_contracts.items():
        if cid not in current:
            if cid not in current_deprecated:
                errors.append(
                    f"ratchet: contract {cid} removed without deprecation "
                    "(add it to deprecated with reason)"
                )
            _require_exception(cid, "contract removal/deprecation", exceptions, errors)
            continue
        if cid in current_deprecated:
            errors.append(f"ratchet ID {cid} is deprecated and must not be reused")
            continue
        row = current[cid]
        old_priority = base_entry.get("priority")
        new_priority = row["priority"]
        if (
            old_priority in PRIORITY_STRENGTH
            and new_priority in PRIORITY_STRENGTH
            and PRIORITY_STRENGTH[new_priority] < PRIORITY_STRENGTH[old_priority]
        ):
            _require_exception(
                cid, f"priority downgraded {old_priority} -> {new_priority}", exceptions, errors
            )
        old_req = base_entry.get("required_evidence")
        new_req = row["required_evidence"]
        if old_req != new_req and (
            not isinstance(old_req, str) or not _required_is_strengthened(old_req, new_req)
        ):
            _require_exception(
                cid,
                f"required evidence changed {old_req!r} -> {new_req!r}",
                exceptions,
                errors,
            )
        old_status = base_entry.get("status")
        new_status = row["status"]
        if _status_is_downgraded(str(old_status), new_status):
            _require_exception(
                cid, f"status downgraded {old_status} -> {new_status}", exceptions, errors
            )

    # New contracts must enter with evidence or an explicit PR exception.
    for cid, row in current.items():
        if cid in base_contracts or cid in base_deprecated or cid in current_deprecated:
            continue
        if row["status"] == "RULE" or row["status"] == "COVERED":
            continue
        _require_exception(
            cid,
            f"new contract added with status {row['status']} (needs COVERED unless declared)",
            exceptions,
            errors,
        )


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            with contextlib.suppress(OSError):
                tmp.unlink()


def update_baseline(
    path: Path,
    rows: list[dict[str, str]],
    *,
    base_rev: str | None = None,
    exceptions: dict[str, str] | None = None,
    allow_bootstrap: bool = False,
    root: Path = REPO_ROOT,
) -> list[str]:
    """Validate candidate baseline first, then write atomically. Never corrupts old baseline."""
    errors: list[str] = []
    validate_contracts(rows, errors)
    old_deprecated: dict[str, str] = {}
    old_baseline: dict[str, Any] | None = None
    if path.exists():
        old = _read_baseline_file(path, errors)
        if isinstance(old, dict):
            if validate_baseline_structure(old, errors):
                old_baseline = old
            if isinstance(old.get("deprecated"), dict):
                old_deprecated = {str(k): str(v) for k, v in old["deprecated"].items()}
    current_ids = {r["id"] for r in rows}
    for cid in current_ids:
        if cid in old_deprecated:
            errors.append(f"ratchet ID {cid} is deprecated and must not be reused")
    if errors:
        return errors

    candidate = build_baseline(rows, old_deprecated)
    validate_baseline_structure(candidate, errors)
    if errors:
        return errors

    # Validate transition against the existing working baseline before replacing it.
    if old_baseline is not None:
        validate_transition(old_baseline, rows, old_deprecated, exceptions or {}, errors)
        if errors:
            return errors

    if base_rev:
        base_baseline = load_base_baseline(base_rev, path, errors, root=root)
        if base_baseline is None:
            if errors and any("failed to read baseline" in e or "base revision" in e for e in errors):
                return errors
            if not allow_bootstrap:
                return [
                    f"baseline does not exist at base revision {base_rev}; "
                    "pass --allow-baseline-bootstrap for the first baseline introduction"
                ]
        else:
            validate_transition(
                base_baseline, rows, old_deprecated, exceptions or {}, errors
            )
            if errors:
                return errors

    _atomic_write_text(
        path, json.dumps(candidate, ensure_ascii=False, indent=2) + "\n"
    )
    return []


# ---------------------------------------------------------------------------
# Changed-file scope guard and PR body declaration


def _is_test_file(path: str) -> bool:
    normalized = path.replace("\\", "/")
    return (
        normalized.startswith("tests/")
        or "/tests/" in normalized
        or normalized.startswith("paperforge/plugin/test/")
        or "/__tests__/" in normalized
        or normalized.endswith((".test.ts", ".spec.ts", ".test.tsx", ".spec.tsx"))
    )


def is_production_file(path: str) -> bool:
    p = path.replace("\\", "/")
    return p.startswith(PRODUCTION_PREFIXES) and not _is_test_file(p)


def is_high_risk_file(path: str) -> bool:
    p = path.replace("\\", "/")
    return any(p == prefix or p.startswith(prefix) for prefix in HIGH_RISK_PREFIXES)


def _path_matches_token(changed: str, token: str) -> bool:
    c = changed.replace("\\", "/").strip("/")
    t = token.replace("\\", "/").strip("/")
    if c == t or c.startswith(t + "/"):
        return True
    cp, tp = Path(c), Path(t)
    return bool(cp.suffix and tp.suffix and cp.parent == tp.parent)


def candidate_contracts_for_files(
    doc_text: str, changed_files: list[str]
) -> set[str]:
    candidates: set[str] = set()
    for row in parse_impact_table(doc_text):
        if any(
            _path_matches_token(changed, token)
            for changed in changed_files
            for token in row["paths"]
        ):
            candidates.update(row["direct"])
            candidates.update(row["related"])
    return candidates


def _strip_comments(text: str) -> str:
    return re.sub(r"<!--.*?-->", "", text, flags=re.S)


def _field_value(block: str, label: str) -> str | None:
    pattern = re.compile(
        rf"^\s*(?:[-*]\s*)?{re.escape(label)}\s*:\s*(.*)$", flags=re.M
    )
    m = pattern.search(block)
    if not m:
        return None
    return m.group(1).strip()


def _has_meaningful_text(content: str) -> bool:
    for line in content.splitlines():
        s = line.strip().lstrip("-*").strip()
        if not s:
            continue
        s = re.sub(r"^(?:Reason|Command / test / artifact|Result)\s*:\s*", "", s).strip()
        if s and s.lower() not in {"none", "n/a", "id:"}:
            return True
    return False


def parse_pr_declaration(text: str, errors: list[str]) -> dict[str, Any]:
    cleaned = _strip_comments(text or "")
    header = re.search(r"^##\s+Product Behavior Contracts\s*$", cleaned, flags=re.M)
    if not header:
        errors.append(
            "PR body missing '## Product Behavior Contracts' section "
            "(use .github/PULL_REQUEST_TEMPLATE.md)"
        )
        return {}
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
    order: list[str] = []
    for i, m in enumerate(labels):
        label = m.group(1)
        key = (
            "not_applicable"
            if label.startswith("Not applicable") or label == "Exceptions"
            else label.lower()
        )
        if key in blocks:
            errors.append(f"duplicate PR declaration field: {label}")
            continue
        end = labels[i + 1].start() if i + 1 < len(labels) else len(section)
        first = m.group(2).strip()
        body = section[m.end() : end].strip()
        blocks[key] = (first + "\n" + body).strip()
        order.append(key)

    for required in ("direct", "related", "evidence", "not_applicable"):
        if required not in blocks:
            errors.append(f"PR declaration missing '{required}' field")
    if any(required not in blocks for required in ("direct", "related", "evidence", "not_applicable")):
        return {"blocks": blocks}

    command = _field_value(blocks["evidence"], "Command / test / artifact")
    result = _field_value(blocks["evidence"], "Result")
    if not command:
        errors.append(
            "PR declaration Evidence must have a non-empty 'Command / test / artifact:' line"
        )
    if not result:
        errors.append("PR declaration Evidence must have a non-empty 'Result:' line")

    direct_text = blocks["direct"]
    related_text = blocks["related"]
    direct_ids = ID_RE.findall(direct_text)
    related_ids = ID_RE.findall(related_text)
    direct_none = bool(
        re.search(r"^\s*(?:Touched contracts\s*:\s*)?none\s*$", direct_text, flags=re.I | re.M)
        or re.search(r"Touched contracts\s*:\s*none", cleaned, flags=re.I)
    ) or ("none" in direct_text.lower() and not direct_ids)
    related_none = "none" in related_text.lower() and not related_ids
    if not direct_ids and not direct_none:
        errors.append(
            "PR declaration Direct must list contract IDs or declare 'Direct: none'"
        )
    if not related_ids and not related_none:
        errors.append(
            "PR declaration Related must list contract IDs or declare 'Related: none'"
        )
    if not direct_ids and not related_ids:
        if "none" not in direct_text.lower() and "none" not in related_text.lower():
            errors.append(
                "PR declaration must list Direct/Related contract IDs, "
                "or declare 'Direct: none' / 'Touched contracts: none'"
            )
        if not _has_meaningful_text(blocks["not_applicable"]):
            errors.append(
                "PR declaration with no touched contracts requires a non-empty reason under Not applicable / Exceptions"
            )
    elif not blocks["not_applicable"].strip():
        errors.append(
            "PR declaration requires a non-empty Not applicable / Exceptions note "
            "(write 'Reason: none' if not applicable)"
        )

    if re.search(r"^\s*-\s*ID:\s*$", section, flags=re.M):
        errors.append("PR declaration still contains template placeholder '- ID:'")
    if re.search(r"^\s*-\s*Command / test / artifact:\s*$", section, flags=re.M):
        errors.append(
            "PR declaration still contains template placeholder for "
            "'Command / test / artifact' evidence"
        )
    if re.search(r"^\s*-\s*Result:\s*$", section, flags=re.M):
        errors.append("PR declaration still contains template placeholder for 'Result' evidence")
    if re.search(r"^\s*-\s*Reason:\s*$", section, flags=re.M):
        errors.append("PR declaration still contains template placeholder Reason")

    return {
        "blocks": blocks,
        "direct_ids": direct_ids,
        "related_ids": related_ids,
        "direct_none": direct_none,
        "related_none": related_none,
        "exception_text": blocks["not_applicable"],
        "exceptions": extract_exception_declarations(blocks["not_applicable"]),
        "command": command,
        "result": result,
    }


def validate_pr_body(
    text: str,
    valid_ids: set[str],
    errors: list[str],
    *,
    doc_text: str | None = None,
    changed_files: list[str] | None = None,
) -> dict[str, Any]:
    parsed = parse_pr_declaration(text, errors)
    if not parsed or "direct_ids" not in parsed:
        return parsed

    direct_ids = parsed["direct_ids"]
    related_ids = parsed["related_ids"]
    for cid in sorted({c for c in direct_ids + related_ids if c not in valid_ids}):
        errors.append(f"PR declaration references unknown contract ID: {cid}")
    _validate_pr_scope(parsed, doc_text, changed_files, errors)
    return parsed


# ---------------------------------------------------------------------------


def validate_doc(
    doc_path: Path,
    baseline_path: Path,
    *,
    pr_body: str | None = None,
    base_rev: str | None = None,
    allow_baseline_bootstrap: bool = False,
    changed_files: list[str] | None = None,
    root: Path = REPO_ROOT,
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

    baseline_obj = None
    if baseline_path.exists():
        try:
            baseline_obj = json.loads(baseline_path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            baseline_obj = None
    current_deprecated = (
        {str(k): str(v) for k, v in baseline_obj.get("deprecated", {}).items()}
        if isinstance(baseline_obj, dict) and isinstance(baseline_obj.get("deprecated"), dict)
        else {}
    )

    parsed_decl: dict[str, Any] = {}
    if pr_body is not None:
        # Parse first so transition checks can use declared exceptions.
        parsed_decl = parse_pr_declaration(pr_body, errors)

    exceptions = parsed_decl.get("exceptions", {}) if parsed_decl else {}
    files = changed_files
    if files is None and base_rev:
        files = git_changed_files(base_rev, root=root, errors=errors)

    if base_rev:
        base_baseline = load_base_baseline(base_rev, baseline_path, errors, root=root)
        if base_baseline is None:
            if errors and any(
                "failed to read baseline" in e or "base revision" in e or "not valid JSON" in e
                for e in errors
            ):
                pass
            elif not allow_baseline_bootstrap:
                errors.append(
                    f"baseline does not exist at base revision {base_rev}; "
                    "pass --allow-baseline-bootstrap for the first baseline introduction"
                )
        else:
            validate_transition(
                base_baseline, rows, current_deprecated, exceptions, errors
            )

    if pr_body is not None and "direct_ids" in parsed_decl:
        valid_ids = {r["id"] for r in rows}
        for cid in sorted(
            {
                c
                for c in parsed_decl.get("direct_ids", []) + parsed_decl.get("related_ids", [])
                if c not in valid_ids
            }
        ):
            errors.append(f"PR declaration references unknown contract ID: {cid}")
        _validate_pr_scope(parsed_decl, doc_text, files, errors)
    return rows, errors


def _validate_pr_scope(
    parsed: dict[str, Any],
    doc_text: str,
    changed_files: list[str] | None,
    errors: list[str],
) -> None:
    if changed_files is None:
        return
    direct_ids = parsed.get("direct_ids", [])
    related_ids = parsed.get("related_ids", [])
    exception_text = parsed.get("exception_text", "")
    production = [f for f in changed_files if is_production_file(f)]
    high_risk = [f for f in production if is_high_risk_file(f)]
    if production and not direct_ids:
        if not _has_meaningful_text(exception_text):
            errors.append(
                "production code changes require Direct contract IDs or a non-empty "
                "non-behavioral reason under Not applicable / Exceptions"
            )
        elif not related_ids and not re.search(
            r"不改变.*行为|无行为|行为不变|non[- ]?behavio|no behavior|仅重构|pure refactor",
            exception_text,
            flags=re.I,
        ):
            errors.append(
                "production code changes with Direct: none must explicitly state the "
                "non-behavioral reason (or list Related contract IDs)"
            )
    if high_risk:
        candidates = candidate_contracts_for_files(doc_text, high_risk)
        declared_scope = (
            set(direct_ids)
            | set(related_ids)
            | set(ID_RE.findall(exception_text))
        )
        if candidates:
            if not (declared_scope & candidates):
                errors.append(
                    "high-risk code change must declare candidate contract scope in "
                    f"Direct, Related or Exceptions (candidates: {', '.join(sorted(candidates))})"
                )
        elif not (
            any(f in exception_text for f in high_risk)
            or re.search(r"候选|candidate", exception_text, flags=re.I)
        ):
            errors.append(
                "high-risk code change must explicitly explain candidate contract "
                "scope in Not applicable / Exceptions"
            )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--doc", type=Path, default=DOC_PATH)
    parser.add_argument("--baseline", type=Path, default=BASELINE_PATH)
    parser.add_argument("--write-summary", action="store_true", help="Regenerate the stats block in the doc")
    parser.add_argument("--write-baseline", action="store_true", help="Record current contracts as ratchet baseline")
    parser.add_argument("--pr-body", type=Path, help="Validate a saved PR body file")
    parser.add_argument("--pr-body-env", help="Read PR body from this environment variable (CI)")
    parser.add_argument("--base", help="Base git revision for ratchet transition check (e.g. PR base SHA)")
    parser.add_argument(
        "--allow-baseline-bootstrap",
        action="store_true",
        help="Allow missing baseline at --base (first baseline introduction)",
    )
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
        doc_text = args.doc.read_text(encoding="utf-8")
        rows = parse_detail_rows(doc_text)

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

    if args.write_baseline:
        decl_errors: list[str] = []
        decl: dict[str, Any] = {}
        if pr_body is not None:
            decl = parse_pr_declaration(pr_body, decl_errors)
            if decl_errors:
                print(f"[contracts] FAILED ({len(decl_errors)}):", file=sys.stderr)
                for err in decl_errors:
                    print(f"  - {err}", file=sys.stderr)
                return 1

        pre_errors: list[str] = []
        validate_contracts(rows, pre_errors)
        validate_summary(doc_text, rows, pre_errors)
        validate_all_doc_paths(doc_text, pre_errors)
        valid_ids = {r["id"] for r in rows}
        validate_impact_mapping(doc_text, valid_ids, pre_errors)
        if pr_body is not None and "direct_ids" in decl:
            pre_files = git_changed_files(args.base, errors=pre_errors) if args.base else None
            validate_pr_body(
                pr_body,
                valid_ids,
                pre_errors,
                doc_text=doc_text,
                changed_files=pre_files,
            )
        if pre_errors:
            print(f"[contracts] FAILED ({len(pre_errors)}):", file=sys.stderr)
            for err in pre_errors:
                print(f"  - {err}", file=sys.stderr)
            return 1

        errors = update_baseline(
            args.baseline,
            rows,
            base_rev=args.base,
            exceptions=decl.get("exceptions", {}) if isinstance(decl, dict) else {},
            allow_bootstrap=args.allow_baseline_bootstrap,
        )
        if errors:
            print(f"[contracts] FAILED ({len(errors)}):", file=sys.stderr)
            for err in errors:
                print(f"  - {err}", file=sys.stderr)
            return 1
        print(f"[contracts] ratchet baseline updated ({len(rows)} contracts)")

    _, errors = validate_doc(
        args.doc,
        args.baseline,
        pr_body=pr_body,
        base_rev=args.base,
        allow_baseline_bootstrap=args.allow_baseline_bootstrap,
    )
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
