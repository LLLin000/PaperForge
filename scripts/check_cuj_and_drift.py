#!/usr/bin/env python3
"""PaperForge CUJ Matrix, rfc-status Release Gates & Spec-Code Drift Gate.

Stdlib-only Python 3.11+ validator (no PyYAML required).

Always validates:
  1. All 12 Core User Journeys (CUJ-01..CUJ-12) exist in docs/CUJ-MATRIX.yaml,
     reference valid RFC IDs under docs/rfcs/, and point to real anchor files
     containing the exact specified substring.
  2. All concrete living RFCs under docs/rfcs/*.md (excluding README.md) carry
     a valid ````yaml rfc-status` block containing `stage`, `owned_paths`, and
     `release_gates` (`cuj_e2e`, `perf_budget`, `upgrade_compat`, `rollback_safe`).

Optional flags:
  --check-readme          Verify docs/rfcs/README.md summary counts & status cells.
  --sync-readme           Deterministically update docs/rfcs/README.md summary & status cells.
  --base <git_sha>        Check spec-code drift across `git diff --name-only <base>...HEAD`.
  --strict-drift          Fail (exit 1) when --base reports spec-code drift warnings.
  --require-stable-ready  Extra Stable release gate for publish.yml (zero open_gaps,
                          all CUJ anchors intact, release_gates complete on all RFCs).
"""

from __future__ import annotations

import argparse
import fnmatch
import re
import subprocess
import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
RFCS_DIR = REPO_ROOT / "docs" / "rfcs"
README_PATH = RFCS_DIR / "README.md"
CUJ_MATRIX_PATH = REPO_ROOT / "docs" / "CUJ-MATRIX.yaml"

EXPECTED_CUJ_IDS = tuple(f"CUJ-{i:02d}" for i in range(1, 13))
VALID_STAGES = frozenset(
    {"draft", "approved", "built", "ci_green", "beta_verified", "shipped"}
)
VALID_STATUSES = frozenset(
    {"draft", "review", "approved", "in_progress", "verifying", "shipped"}
)
REQUIRED_RELEASE_GATE_KEYS = (
    "cuj_e2e",
    "perf_budget",
    "upgrade_compat",
    "rollback_safe",
)
AUTO_SUMMARY_START = "<!-- AUTO-SUMMARY:START -->"
AUTO_SUMMARY_END = "<!-- AUTO-SUMMARY:END -->"
RFC_STATUS_BLOCK_RE = re.compile(
    r"```yaml[ \t]+rfc-status[ \t]*\r?\n(.*?)```", re.DOTALL
)
TABLE_ID_RE = re.compile(r"^\s*`([A-Z]{2}-\d{4}-\d{3}[A-Z]?-[a-z0-9-]+)`\s*$")


def _strip_comment(line: str) -> str:
    """Strip inline YAML comment outside single/double quotes."""
    in_quote: str | None = None
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_quote == '"':
            escaped = True
            continue
        if ch in ('"', "'"):
            if in_quote is None:
                in_quote = ch
            elif in_quote == ch:
                in_quote = None
            continue
        if ch == "#" and in_quote is None:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx].rstrip()
    return line.rstrip()


def _parse_scalar(raw: str) -> Any:
    val = raw.strip()
    if val == "":
        return ""
    if (val.startswith('"') and val.endswith('"')) or (
        val.startswith("'") and val.endswith("'")
    ):
        if len(val) >= 2:
            inner = val[1:-1]
            if val[0] == '"':
                inner = inner.replace('\\"', '"').replace("\\\\", "\\")
            return inner
    low = val.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    if low in {"null", "~"}:
        return None
    if re.fullmatch(r"-?\d+", val):
        return int(val)
    if val.startswith("[") and val.endswith("]"):
        inner = val[1:-1].strip()
        if not inner:
            return []
        items: list[Any] = []
        buf = ""
        in_quote: str | None = None
        escaped = False
        for ch in inner:
            if escaped:
                buf += ch
                escaped = False
                continue
            if ch == "\\" and in_quote == '"':
                buf += ch
                escaped = True
                continue
            if ch in ('"', "'"):
                if in_quote is None:
                    in_quote = ch
                elif in_quote == ch:
                    in_quote = None
                buf += ch
                continue
            if ch == "," and in_quote is None:
                items.append(_parse_scalar(buf))
                buf = ""
                continue
            buf += ch
        if buf.strip():
            items.append(_parse_scalar(buf))
        return items
    return val


def parse_simple_yaml(text: str) -> Any:
    """Parse the structured YAML subset used by CUJ-MATRIX.yaml and rfc-status."""
    raw_lines: list[tuple[int, str]] = []
    for line in text.splitlines():
        cleaned = _strip_comment(line)
        if not cleaned.strip():
            continue
        indent = len(cleaned) - len(cleaned.lstrip(" "))
        raw_lines.append((indent, cleaned.lstrip(" ")))

    if not raw_lines:
        return {}

    def parse_block(idx: int, min_indent: int) -> tuple[Any, int]:
        if idx >= len(raw_lines):
            return None, idx
        cur_indent, cur_text = raw_lines[idx]
        if cur_text.startswith("- "):
            return parse_list(idx, cur_indent)
        return parse_dict(idx, cur_indent)

    def parse_list(idx: int, list_indent: int) -> tuple[list[Any], int]:
        out: list[Any] = []
        while idx < len(raw_lines):
            indent, text = raw_lines[idx]
            if indent < list_indent:
                break
            if indent > list_indent:
                raise ValueError(f"Unexpected indentation in YAML list near: {text}")
            if not (text.startswith("- ") or text == "-"):
                break
            item_text = text[2:].strip() if text.startswith("- ") else ""
            idx += 1
            if not item_text:
                if idx < len(raw_lines) and raw_lines[idx][0] > list_indent:
                    val, idx = parse_block(idx, list_indent + 1)
                    out.append(val)
                else:
                    out.append(None)
                continue
            # Inline dict entry starting on the `- ` line (e.g. `- id: CUJ-01`)
            kv = _split_kv(item_text)
            if kv is not None:
                k, v = kv
                entry: dict[str, Any] = {}
                item_content_indent = list_indent + 2
                if v == "":
                    if idx < len(raw_lines) and raw_lines[idx][0] > list_indent:
                        nested, idx = parse_block(idx, list_indent + 1)
                        entry[k] = nested
                    else:
                        entry[k] = []
                else:
                    entry[k] = _parse_scalar(v)
                while idx < len(raw_lines) and raw_lines[idx][0] >= item_content_indent:
                    sub_indent, sub_text = raw_lines[idx]
                    if sub_indent == list_indent:
                        break
                    if sub_indent > item_content_indent:
                        raise ValueError(
                            f"Unexpected nested indentation in list dict near: {sub_text}"
                        )
                    sub_kv = _split_kv(sub_text)
                    if sub_kv is None:
                        raise ValueError(f"Expected key: value in YAML near: {sub_text}")
                    sk, sv = sub_kv
                    idx += 1
                    if sv == "":
                        if idx < len(raw_lines) and raw_lines[idx][0] > sub_indent:
                            nested, idx = parse_block(idx, sub_indent + 1)
                            entry[sk] = nested
                        else:
                            entry[sk] = []
                    else:
                        entry[sk] = _parse_scalar(sv)
                out.append(entry)
                continue
            out.append(_parse_scalar(item_text))
        return out, idx

    def parse_dict(idx: int, dict_indent: int) -> tuple[dict[str, Any], int]:
        out: dict[str, Any] = {}
        while idx < len(raw_lines):
            indent, text = raw_lines[idx]
            if indent < dict_indent:
                break
            if indent > dict_indent:
                raise ValueError(f"Unexpected indentation in YAML dict near: {text}")
            if text.startswith("- "):
                break
            kv = _split_kv(text)
            if kv is None:
                raise ValueError(f"Expected key: value in YAML near: {text}")
            key, val = kv
            idx += 1
            if val == "":
                if idx < len(raw_lines) and raw_lines[idx][0] > dict_indent:
                    nested, idx = parse_block(idx, dict_indent + 1)
                    out[key] = nested
                else:
                    out[key] = []
            else:
                out[key] = _parse_scalar(val)
        return out, idx

    result, _ = parse_block(0, raw_lines[0][0])
    return result


def _split_kv(text: str) -> tuple[str, str] | None:
    in_quote: str | None = None
    for idx, ch in enumerate(text):
        if ch in ('"', "'"):
            if in_quote is None:
                in_quote = ch
            elif in_quote == ch:
                in_quote = None
            continue
        if ch == ":" and in_quote is None:
            if idx + 1 == len(text) or text[idx + 1].isspace():
                key = text[:idx].strip().strip('"').strip("'")
                val = text[idx + 1 :].strip()
                return key, val
    return None


def parse_frontmatter_flat(text: str) -> dict[str, str]:
    lines = text.splitlines()
    if len(lines) < 3 or lines[0].strip() != "---":
        return {}
    end_idx = -1
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx == -1:
        return {}
    out: dict[str, str] = {}
    for raw in lines[1:end_idx]:
        stripped = _strip_comment(raw).strip()
        if not stripped or stripped.startswith("- "):
            continue
        kv = _split_kv(stripped)
        if kv is None:
            continue
        k, v = kv
        val = _parse_scalar(v)
        out[k] = val if isinstance(val, str) else str(val)
    return out


@dataclass
class RfcRecord:
    rfc_id: str
    path: Path
    status: str
    stage: str | None
    open_gaps: int
    owned_paths: list[str] = field(default_factory=list)
    release_gates: dict[str, Any] = field(default_factory=dict)
    has_status_card: bool = False
    status_card_error: str | None = None


@dataclass
class CujRecord:
    cuj_id: str
    title: str
    summary: str
    rfc_ids: list[str]
    anchors: list[dict[str, str]]
    perf_budget: str
    fault_injection: str


def load_rfcs(errors: list[str]) -> dict[str, RfcRecord]:
    if not RFCS_DIR.is_dir():
        errors.append("Missing docs/rfcs/ directory.")
        return {}
    records: dict[str, RfcRecord] = {}
    for rpath in sorted(p for p in RFCS_DIR.glob("*.md") if p.name != "README.md"):
        rel = rpath.relative_to(REPO_ROOT).as_posix()
        text = rpath.read_text(encoding="utf-8")
        fm = parse_frontmatter_flat(text)
        rfc_id = rpath.stem
        status = fm.get("status", "")
        if status not in VALID_STATUSES:
            errors.append(f"RFC `{rel}` has invalid frontmatter status `{status}`.")

        m = RFC_STATUS_BLOCK_RE.search(text)
        if not m:
            errors.append(f"RFC `{rel}` is missing ```yaml rfc-status``` block.")
            records[rfc_id] = RfcRecord(
                rfc_id=rfc_id,
                path=rpath,
                status=status,
                stage=None,
                open_gaps=0,
                has_status_card=False,
                status_card_error="missing block",
            )
            continue

        try:
            card = parse_simple_yaml(m.group(1))
        except ValueError as exc:
            errors.append(f"RFC `{rel}` has invalid yaml rfc-status block: {exc}")
            records[rfc_id] = RfcRecord(
                rfc_id=rfc_id,
                path=rpath,
                status=status,
                stage=None,
                open_gaps=0,
                has_status_card=False,
                status_card_error=str(exc),
            )
            continue

        if not isinstance(card, dict):
            errors.append(f"RFC `{rel}` yaml rfc-status block must be a mapping.")
            continue

        stage = card.get("stage")
        if stage is None or not isinstance(stage, str) or stage not in VALID_STAGES:
            errors.append(
                f"RFC `{rel}` rfc-status missing or invalid `stage` (got {stage!r}; "
                f"expected one of {sorted(VALID_STAGES)})."
            )

        owned_paths = card.get("owned_paths")
        if (
            not isinstance(owned_paths, list)
            or not owned_paths
            or not all(isinstance(p, str) and p.strip() for p in owned_paths)
        ):
            errors.append(
                f"RFC `{rel}` rfc-status must define non-empty string list `owned_paths`."
            )
            owned_paths_clean: list[str] = []
        else:
            owned_paths_clean = [p.strip() for p in owned_paths]

        rg = card.get("release_gates")
        rg_clean: dict[str, Any] = {}
        if not isinstance(rg, dict):
            errors.append(
                f"RFC `{rel}` rfc-status must define `release_gates` mapping "
                f"with {list(REQUIRED_RELEASE_GATE_KEYS)}."
            )
        else:
            rg_clean = rg
            for key in REQUIRED_RELEASE_GATE_KEYS:
                if key not in rg:
                    errors.append(
                        f"RFC `{rel}` rfc-status `release_gates` missing required key `{key}`."
                    )
            cuj_e2e = rg.get("cuj_e2e")
            if not isinstance(cuj_e2e, list) or not all(
                isinstance(x, str) and x.strip() for x in cuj_e2e
            ):
                errors.append(
                    f"RFC `{rel}` rfc-status `release_gates.cuj_e2e` must be a list of strings."
                )
            for str_key in ("perf_budget", "upgrade_compat"):
                val = rg.get(str_key)
                if not isinstance(val, str) or not val.strip():
                    errors.append(
                        f"RFC `{rel}` rfc-status `release_gates.{str_key}` must be a non-empty string."
                    )
            if not isinstance(rg.get("rollback_safe"), bool):
                errors.append(
                    f"RFC `{rel}` rfc-status `release_gates.rollback_safe` must be a boolean."
                )

        open_gaps_raw = card.get("open_gaps", 0)
        open_gaps = open_gaps_raw if isinstance(open_gaps_raw, int) else 0

        records[rfc_id] = RfcRecord(
            rfc_id=rfc_id,
            path=rpath,
            status=status,
            stage=stage if isinstance(stage, str) else None,
            open_gaps=open_gaps,
            owned_paths=owned_paths_clean,
            release_gates=rg_clean,
            has_status_card=True,
        )

    return records


def load_and_check_cujs(
    rfcs: dict[str, RfcRecord], errors: list[str]
) -> dict[str, CujRecord]:
    if not CUJ_MATRIX_PATH.is_file():
        errors.append("Missing docs/CUJ-MATRIX.yaml.")
        return {}

    try:
        data = parse_simple_yaml(CUJ_MATRIX_PATH.read_text(encoding="utf-8"))
    except ValueError as exc:
        errors.append(f"Invalid YAML in docs/CUJ-MATRIX.yaml: {exc}")
        return {}

    if not isinstance(data, dict) or not isinstance(data.get("cujs"), list):
        errors.append("docs/CUJ-MATRIX.yaml must contain top-level `cujs` list.")
        return {}

    cujs: dict[str, CujRecord] = {}
    file_cache: dict[Path, str] = {}

    for idx, raw in enumerate(data["cujs"]):
        if not isinstance(raw, dict):
            errors.append(f"CUJ entry #{idx + 1} must be a mapping.")
            continue
        cid = raw.get("id")
        if not isinstance(cid, str) or not cid.strip():
            errors.append(f"CUJ entry #{idx + 1} missing `id`.")
            continue
        cid = cid.strip()
        if cid in cujs:
            errors.append(f"Duplicate CUJ id `{cid}` in docs/CUJ-MATRIX.yaml.")
            continue

        title = str(raw.get("title", "")).strip()
        summary = str(raw.get("summary", "")).strip()
        perf_budget = str(raw.get("perf_budget", "")).strip()
        fault_injection = str(raw.get("fault_injection", "")).strip()
        if not title:
            errors.append(f"{cid} missing non-empty `title`.")
        if not summary:
            errors.append(f"{cid} missing non-empty `summary`.")
        if not perf_budget:
            errors.append(f"{cid} missing non-empty `perf_budget`.")
        if not fault_injection:
            errors.append(f"{cid} missing non-empty `fault_injection`.")

        rfc_ids_raw = raw.get("rfc_ids")
        rfc_ids: list[str] = []
        if not isinstance(rfc_ids_raw, list) or not rfc_ids_raw:
            errors.append(f"{cid} must specify non-empty `rfc_ids` list.")
        else:
            for rid in rfc_ids_raw:
                if not isinstance(rid, str) or not rid.strip():
                    errors.append(f"{cid} contains empty entry in `rfc_ids`.")
                    continue
                rid_s = rid.strip()
                rfc_ids.append(rid_s)
                if rid_s not in rfcs:
                    errors.append(
                        f"{cid} references unknown RFC `{rid_s}` (not found in docs/rfcs/)."
                    )

        anchors_raw = raw.get("anchors")
        anchors: list[dict[str, str]] = []
        if not isinstance(anchors_raw, list) or not anchors_raw:
            errors.append(f"{cid} must specify non-empty `anchors` list.")
        else:
            for aidx, anchor in enumerate(anchors_raw):
                if not isinstance(anchor, dict):
                    errors.append(f"{cid} anchor #{aidx + 1} must be a mapping.")
                    continue
                afile = str(anchor.get("file", "")).strip()
                contains = str(anchor.get("contains", ""))
                if not afile or not contains:
                    errors.append(
                        f"{cid} anchor #{aidx + 1} requires non-empty `file` and `contains`."
                    )
                    continue
                if afile.startswith("/") or ".." in Path(afile).parts:
                    errors.append(
                        f"{cid} anchor file `{afile}` must be a safe repo-relative path."
                    )
                    continue
                full_path = REPO_ROOT / afile
                if not full_path.is_file():
                    errors.append(
                        f"{cid} anchor file `{afile}` does not exist on disk."
                    )
                    continue
                if full_path not in file_cache:
                    file_cache[full_path] = full_path.read_text(
                        encoding="utf-8", errors="replace"
                    )
                if contains not in file_cache[full_path]:
                    errors.append(
                        f"{cid} anchor `{afile}` missing expected substring `{contains}`."
                    )
                    continue
                anchors.append({"file": afile, "contains": contains})

        cujs[cid] = CujRecord(
            cuj_id=cid,
            title=title,
            summary=summary,
            rfc_ids=rfc_ids,
            anchors=anchors,
            perf_budget=perf_budget,
            fault_injection=fault_injection,
        )

    missing = [cid for cid in EXPECTED_CUJ_IDS if cid not in cujs]
    extra = sorted(cid for cid in cujs if cid not in EXPECTED_CUJ_IDS)
    if missing:
        errors.append(
            f"docs/CUJ-MATRIX.yaml missing required CUJ IDs: {', '.join(missing)}"
        )
    if extra:
        errors.append(
            f"docs/CUJ-MATRIX.yaml contains unexpected CUJ IDs: {', '.join(extra)}"
        )

    # Validate any CUJ IDs listed inside RFC release_gates.cuj_e2e
    for rfc in rfcs.values():
        cuj_e2e = rfc.release_gates.get("cuj_e2e")
        if not isinstance(cuj_e2e, list):
            continue
        for ref in cuj_e2e:
            if not isinstance(ref, str):
                continue
            if re.fullmatch(r"CUJ-\d{2}", ref) and ref not in cujs:
                errors.append(
                    f"RFC `{rfc.rfc_id}` release_gates.cuj_e2e references unknown `{ref}`."
                )

    return cujs


def build_readme_summary(
    rfcs: dict[str, RfcRecord], cujs: dict[str, CujRecord]
) -> str:
    total = len(rfcs)
    xc_count = sum(1 for r in rfcs if r.startswith("XC-"))
    other_count = total - xc_count
    status_counts = Counter(rec.status for rec in rfcs.values())
    stage_counts = Counter(rec.stage or "missing" for rec in rfcs.values())
    rg_ready = sum(
        1
        for rec in rfcs.values()
        if all(k in rec.release_gates for k in REQUIRED_RELEASE_GATE_KEYS)
    )
    open_gaps_total = sum(rec.open_gaps for rec in rfcs.values())
    anchor_total = sum(len(c.anchors) for c in cujs.values())

    status_parts = ", ".join(
        f"`{st}={status_counts[st]}`"
        for st in ("draft", "review", "approved", "in_progress", "verifying", "shipped")
        if status_counts[st]
    )
    stage_parts = ", ".join(
        f"`{st}={stage_counts[st]}`"
        for st in ("draft", "approved", "built", "ci_green", "beta_verified", "shipped")
        if stage_counts[st]
    )
    return (
        f"{AUTO_SUMMARY_START}\n"
        f"> **自动同步台账快照（由 `scripts/check_cuj_and_drift.py --sync-readme` 生成，禁手改）**："
        f"共 **`{total}`** 份活 RFC（`XC` **`{xc_count}`** + `FE/BE/FS` **`{other_count}`**）· "
        f"`release_gates` **`{rg_ready}/{total}`** · "
        f"`open_gaps` **`{open_gaps_total}`** · "
        f"核心用户旅程 **`{len(cujs)}/{len(EXPECTED_CUJ_IDS)}`**（**`{anchor_total}`** 条实存锚点） · "
        f"frontmatter 状态：{status_parts} · "
        f"发布阶段 `stage`：{stage_parts}\n"
        f"{AUTO_SUMMARY_END}"
    )


def _rewrite_readme(
    readme_text: str, rfcs: dict[str, RfcRecord], cujs: dict[str, CujRecord]
) -> tuple[str, list[str]]:
    """Return (synced_text, drift_messages)."""
    drifts: list[str] = []
    expected_summary = build_readme_summary(rfcs, cujs)

    summary_re = re.compile(
        re.escape(AUTO_SUMMARY_START) + r".*?" + re.escape(AUTO_SUMMARY_END),
        re.DOTALL,
    )
    if summary_re.search(readme_text):
        current_summary = summary_re.search(readme_text).group(0)
        if current_summary != expected_summary:
            drifts.append(
                "docs/rfcs/README.md auto-summary block is out of sync with RFCs/CUJ matrix."
            )
            readme_text = summary_re.sub(lambda _: expected_summary, readme_text, count=1)
    else:
        drifts.append(
            "docs/rfcs/README.md is missing AUTO-SUMMARY markers (run --sync-readme)."
        )
        lines = readme_text.splitlines()
        insert_at = 1 if lines and lines[0].startswith("# ") else 0
        new_lines = lines[:insert_at] + ["", expected_summary] + lines[insert_at:]
        readme_text = "\n".join(new_lines) + ("\n" if readme_text.endswith("\n") else "")

    # Sync Table A / Table B status column dynamically from header
    out_lines: list[str] = []
    status_col: int | None = None
    for line in readme_text.splitlines():
        stripped = line.strip()
        if stripped.startswith("|") and stripped.endswith("|"):
            cells = line.split("|")
            # cells[0] and cells[-1] are empty strings around outer pipes
            inner = [c.strip() for c in cells[1:-1]]
            if "RFC ID" in inner and "当前状态" in inner:
                status_col = inner.index("当前状态")
                out_lines.append(line)
                continue
            if status_col is not None and inner and all(
                re.fullmatch(r":?-+:?", c) for c in inner
            ):
                out_lines.append(line)
                continue
            if status_col is not None and len(inner) > status_col:
                id_match = TABLE_ID_RE.match(inner[0])
                if id_match:
                    rid = id_match.group(1)
                    if rid in rfcs:
                        expected_cell = f"`{rfcs[rid].status}`"
                        if inner[status_col] != expected_cell:
                            drifts.append(
                                f"docs/rfcs/README.md row `{rid}` status cell "
                                f"`{inner[status_col]}` != frontmatter `{expected_cell}`."
                            )
                            cells[status_col + 1] = f" {expected_cell} "
                            line = "|".join(cells)
        else:
            status_col = None
        out_lines.append(line)

    synced = "\n".join(out_lines) + ("\n" if readme_text.endswith("\n") else "")
    return synced, drifts


def _path_matches_pattern(changed_path: str, pattern: str) -> bool:
    norm_changed = changed_path.replace("\\", "/").lstrip("./")
    norm_pat = pattern.replace("\\", "/").lstrip("./")
    if norm_pat.endswith("/"):
        return norm_changed.startswith(norm_pat)
    if any(ch in norm_pat for ch in ("*", "?", "[")):
        return fnmatch.fnmatchcase(norm_changed, norm_pat)
    return norm_changed == norm_pat


def check_spec_code_drift(
    base_sha: str,
    rfcs: dict[str, RfcRecord],
    cujs: dict[str, CujRecord],
) -> list[str]:
    proc = subprocess.run(
        ["git", "-C", str(REPO_ROOT), "diff", "--name-only", f"{base_sha}...HEAD"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip()
        raise RuntimeError(f"git diff --name-only {base_sha}...HEAD failed: {detail}")

    changed = {
        line.strip().replace("\\", "/")
        for line in proc.stdout.splitlines()
        if line.strip()
    }
    if not changed:
        return []

    rfc_to_anchor_files: dict[str, set[str]] = {}
    for cuj in cujs.values():
        afiles = {a["file"].replace("\\", "/") for a in cuj.anchors}
        for rid in cuj.rfc_ids:
            rfc_to_anchor_files.setdefault(rid, set()).update(afiles)

    matrix_changed = "docs/CUJ-MATRIX.yaml" in changed
    warnings: list[str] = []
    for rid in sorted(rfcs):
        rfc = rfcs[rid]
        hit_files = sorted(
            f
            for f in changed
            if any(_path_matches_pattern(f, pat) for pat in rfc.owned_paths)
        )
        if not hit_files:
            continue
        rfc_rel = rfc.path.relative_to(REPO_ROOT).as_posix()
        rfc_updated = rfc_rel in changed
        anchor_updated = bool(rfc_to_anchor_files.get(rid, set()) & changed)
        if rfc_updated or anchor_updated or matrix_changed:
            continue
        preview = ", ".join(hit_files[:4]) + ("..." if len(hit_files) > 4 else "")
        warnings.append(
            f"Drift warning: `{rid}` owned_paths changed ({preview}) "
            f"without updating `{rfc_rel}`, its linked CUJ test anchors, or docs/CUJ-MATRIX.yaml."
        )
    return warnings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument(
        "--check-readme",
        action="store_true",
        help="Verify docs/rfcs/README.md auto-summary block and table status cells.",
    )
    parser.add_argument(
        "--sync-readme",
        action="store_true",
        help="Deterministically update docs/rfcs/README.md auto-summary and status cells.",
    )
    parser.add_argument(
        "--base",
        help="Base git SHA/ref for Spec-Code Drift Gate (`git diff --name-only <base>...HEAD`).",
    )
    parser.add_argument(
        "--strict-drift",
        action="store_true",
        help="Treat Spec-Code Drift Gate warnings as hard failures (exit 1).",
    )
    parser.add_argument(
        "--require-stable-ready",
        action="store_true",
        help="Fail if any active RFC has open_gaps > 0 or lacks release_gates / CUJ anchors.",
    )
    args = parser.parse_args(argv)

    errors: list[str] = []
    rfcs = load_rfcs(errors)
    cujs = load_and_check_cujs(rfcs, errors)

    if args.sync_readme and README_PATH.is_file():
        old_text = README_PATH.read_text(encoding="utf-8")
        synced_text, drifts = _rewrite_readme(old_text, rfcs, cujs)
        if synced_text != old_text:
            README_PATH.write_text(synced_text, encoding="utf-8")
            print(f"Synced docs/rfcs/README.md ({len(drifts)} update(s) applied).")
        else:
            print("docs/rfcs/README.md is already in sync.")
    elif args.check_readme:
        if not README_PATH.is_file():
            errors.append("Missing docs/rfcs/README.md.")
        else:
            _, drifts = _rewrite_readme(
                README_PATH.read_text(encoding="utf-8"), rfcs, cujs
            )
            errors.extend(drifts)

    if args.require_stable_ready:
        for rid in sorted(rfcs):
            rec = rfcs[rid]
            if rec.open_gaps > 0:
                errors.append(
                    f"Stable gate: RFC `{rid}` still has open_gaps={rec.open_gaps}."
                )

    drift_warnings: list[str] = []
    if args.base:
        try:
            drift_warnings = check_spec_code_drift(args.base, rfcs, cujs)
        except RuntimeError as exc:
            errors.append(str(exc))
        else:
            for w in drift_warnings:
                stream = sys.stderr if args.strict_drift else sys.stdout
                print(w, file=stream)
            if args.strict_drift:
                errors.extend(drift_warnings)

    if errors:
        print("CUJ & RFC drift gate FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    anchor_total = sum(len(c.anchors) for c in cujs.values())
    drift_note = (
        f", drift_warnings={len(drift_warnings)}" if args.base else ""
    )
    print(
        f"CUJ & RFC drift gate passed "
        f"(rfcs={len(rfcs)}, cujs={len(cujs)}/{len(EXPECTED_CUJ_IDS)}, "
        f"anchors={anchor_total}{drift_note})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
