#!/usr/bin/env python3
"""PaperForge Closed-Loop Development & UI Hygiene Gate.

Enforces the machine-verifiable floor of docs/DEVELOPMENT-WORKFLOW.md:
1. Living Specs Integrity (docs/specs/):
   - All 4 canonical templates exist and carry valid frontmatter.
   - Every concrete spec (docs/specs/PF-*.md) has valid metadata, matches its
     filename, and is indexed in docs/specs/README.md.
   - Stage-gate discipline: `approved`/`in_progress`/`verifying`/`shipped` specs
     cannot leave TBD placeholders in the Outer Loop; `shipped` specs cannot
     leave any TBD or unchecked checklist items (`[ ]`) in Middle/Inner Loops.
2. Defensive CSS Closed-Loop Guards (paperforge/plugin/styles.css):
   - Zero `!important` declarations.
   - Canonical global `.pf-is-hidden` utility remains at the tail of styles.css
     so newly added component display rules can never silently override hiding.
   - Zero `@container <name>` self-query bugs (a selector declaring
     `container-name: X` must never be targeted directly as the subject inside
     `@container X`).
3. L3 Researcher Copy Hygiene (paperforge/plugin/src/i18n.ts):
   - Blocks internal companion repo names / runtime jargon (`PaperForge-trans`,
     `PaperForge-fetch`, `PaperForge-ocr`, `margin_fallback`, `local_query_worker`)
     from regressing into user-facing copy.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SPECS_DIR = REPO_ROOT / "docs" / "specs"
TEMPLATES_DIR = SPECS_DIR / "templates"
STYLES_CSS = REPO_ROOT / "paperforge" / "plugin" / "styles.css"
I18N_TS = REPO_ROOT / "paperforge" / "plugin" / "src" / "i18n.ts"

REQUIRED_TEMPLATES = (
    "frontend-spec.md",
    "backend-spec.md",
    "fullstack-spec.md",
    "hotfix-card.md",
)
VALID_TYPES = {"frontend", "backend", "fullstack", "hotfix"}
VALID_TIERS = {"T1", "T2", "T3"}
VALID_STATUSES = {"draft", "review", "approved", "in_progress", "verifying", "shipped"}
REQUIRED_FM_KEYS = (
    "spec_id",
    "title",
    "type",
    "tier",
    "status",
    "owner",
    "created",
    "updated",
    "target_version",
    "pr_or_commit",
)
SPEC_FILENAME_RE = re.compile(r"^PF-\d{8}-[a-z0-9-]+\.md$")
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

FORBIDDEN_L3_TERMS = (
    "PaperForge-trans",
    "PaperForge-fetch",
    "PaperForge-ocr",
    "margin_fallback",
    "local_query_worker",
)


def parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Parse minimal flat YAML frontmatter without external dependencies."""
    lines = text.splitlines()
    if len(lines) < 3 or lines[0].strip() != "---":
        return {}, text
    end_idx = -1
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx == -1:
        return {}, text

    meta: dict[str, str] = {}
    for raw in lines[1:end_idx]:
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if ":" not in stripped:
            continue
        key, val = stripped.split(":", 1)
        # Strip inline comments unless quoted
        val = val.strip()
        if not (val.startswith('"') or val.startswith("'")):
            val = val.split("#", 1)[0].strip()
        val = val.strip().strip('"').strip("'")
        meta[key.strip()] = val
    body = "\n".join(lines[end_idx + 1 :])
    return meta, body


def strip_code_fences(markdown: str) -> str:
    out: list[str] = []
    in_fence = False
    for line in markdown.splitlines():
        if line.strip().startswith("```"):
            in_fence = not in_fence
            continue
        if not in_fence:
            out.append(line)
    return "\n".join(out)


def check_specs(errors: list[str]) -> tuple[int, int]:
    """Validate templates, registry README, and all concrete PF-*.md specs."""
    if not SPECS_DIR.is_dir():
        errors.append("Missing docs/specs/ directory.")
        return 0, 0

    readme_path = SPECS_DIR / "README.md"
    if not readme_path.is_file():
        errors.append("Missing docs/specs/README.md registry.")
        readme_text = ""
    else:
        readme_text = readme_path.read_text(encoding="utf-8")

    # 1. Verify required templates
    template_count = 0
    for name in REQUIRED_TEMPLATES:
        tpath = TEMPLATES_DIR / name
        if not tpath.is_file():
            errors.append(f"Missing required spec template: docs/specs/templates/{name}")
            continue
        template_count += 1
        meta, _ = parse_frontmatter(tpath.read_text(encoding="utf-8"))
        for key in REQUIRED_FM_KEYS:
            if key not in meta:
                errors.append(f"Template {name} missing YAML frontmatter key `{key}`.")
        if f"templates/{name}" not in readme_text:
            errors.append(f"docs/specs/README.md does not reference templates/{name}.")

    # 2. Verify concrete specs (docs/specs/PF-*.md)
    spec_files = sorted(p for p in SPECS_DIR.glob("*.md") if p.name != "README.md")
    for spath in spec_files:
        rel = spath.relative_to(REPO_ROOT).as_posix()
        if not SPEC_FILENAME_RE.match(spath.name):
            errors.append(
                f"Spec filename `{rel}` does not match required pattern PF-YYYYMMDD-<kebab-slug>.md."
            )
        text = spath.read_text(encoding="utf-8")
        meta, body = parse_frontmatter(text)
        if not meta:
            errors.append(f"Spec `{rel}` is missing YAML frontmatter.")
            continue
        for key in REQUIRED_FM_KEYS:
            if not meta.get(key):
                errors.append(f"Spec `{rel}` missing or empty frontmatter key `{key}`.")

        expected_id = spath.stem
        if meta.get("spec_id") and meta["spec_id"] != expected_id:
            errors.append(
                f"Spec `{rel}` frontmatter spec_id `{meta['spec_id']}` != filename stem `{expected_id}`."
            )
        if meta.get("type") not in VALID_TYPES:
            errors.append(f"Spec `{rel}` invalid type `{meta.get('type')}`.")
        if meta.get("tier") not in VALID_TIERS:
            errors.append(f"Spec `{rel}` invalid tier `{meta.get('tier')}`.")
        status = meta.get("status", "")
        if status not in VALID_STATUSES:
            errors.append(f"Spec `{rel}` invalid status `{status}`.")
        for dk in ("created", "updated"):
            if meta.get(dk) and not ISO_DATE_RE.match(meta[dk]):
                errors.append(f"Spec `{rel}` key `{dk}` must be YYYY-MM-DD (got `{meta[dk]}`).")

        if spath.name not in readme_text:
            errors.append(f"Spec `{rel}` is not indexed in docs/specs/README.md.")

        plain_body = strip_code_fences(body)

        # Stage-gate checks
        if status in {"approved", "in_progress", "verifying", "shipped"}:
            # Extract Outer Loop section (between "## 二、外环" or "## 1. 外环" and next "## ")
            outer_match = re.search(
                r"^##\s+(?:二、|1\.\s*)外环[^\n]*\n(.*?)(?=^##\s+|\Z)",
                plain_body,
                flags=re.MULTILINE | re.DOTALL,
            )
            if outer_match and re.search(r"\bTBD\b", outer_match.group(1)):
                errors.append(
                    f"Spec `{rel}` has status `{status}` but Outer Loop still contains `TBD`."
                )

        if status == "shipped":
            if meta.get("pr_or_commit", "").upper() == "TBD":
                errors.append(f"Shipped spec `{rel}` must replace `pr_or_commit: TBD` with real commit/PR.")
            if re.search(r"\bTBD\b", plain_body):
                errors.append(f"Shipped spec `{rel}` still contains `TBD` placeholders.")
            unchecked = re.findall(r"(?:^\s*-\s*\[\s\]|\|\s*`?\[\s\]`?\s*\|)", plain_body, flags=re.MULTILINE)
            if unchecked:
                errors.append(
                    f"Shipped spec `{rel}` still has {len(unchecked)} unchecked checklist item(s) (`[ ]`)."
                )

    return template_count, len(spec_files)


def _strip_css_comments(css: str) -> str:
    return re.sub(r"/\*.*?\*/", "", css, flags=re.DOTALL)


def check_css_closed_loop(errors: list[str]) -> None:
    """Enforce defensive CSS closed-loop invariants in styles.css."""
    if not STYLES_CSS.is_file():
        errors.append("Missing paperforge/plugin/styles.css.")
        return

    raw = STYLES_CSS.read_text(encoding="utf-8")
    lines = raw.splitlines()

    # 1. Zero !important
    imp_lines = [i + 1 for i, line in enumerate(lines) if "!important" in line]
    if imp_lines:
        errors.append(f"styles.css contains !important at line(s): {imp_lines[:10]}")

    # 2. Canonical global .pf-is-hidden must stay in the tail of styles.css
    tail_text = "\n".join(lines[-40:])
    canonical_marker = '[class*="pf-"].pf-is-hidden.pf-is-hidden.pf-is-hidden.pf-is-hidden'
    if canonical_marker not in tail_text:
        errors.append(
            "styles.css canonical global `.pf-is-hidden` rule must remain within the last 40 lines "
            "so no component display rule appended after it can silently override hidden states."
        )

    # 3. Detect @container <name> self-query regressions
    # Find selectors declaring `container-name: <name>;`
    clean = _strip_css_comments(raw)
    container_owners: dict[str, set[str]] = {}
    for m in re.finditer(r"([^{};]+)\{([^{}]*container-name\s*:\s*([a-zA-Z0-9_-]+)[^{}]*)\}", clean):
        sel_block = m.group(1).strip()
        cname = m.group(3).strip()
        for sel in sel_block.split(","):
            subject = sel.strip().split()[-1] if sel.strip() else ""
            # Strip pseudo-classes like :hover
            subject = subject.split(":", 1)[0]
            if subject.startswith("."):
                container_owners.setdefault(cname, set()).add(subject)

    # Scan each `@container <name> (...) { ... }` block
    at_re = re.compile(r"@container\s+([a-zA-Z0-9_-]+)\s*\([^)]*\)\s*\{")
    for m in at_re.finditer(clean):
        cname = m.group(1)
        owners = container_owners.get(cname)
        if not owners:
            continue
        # Brace-match the @container block
        start = m.end()
        depth = 1
        idx = start
        while idx < len(clean) and depth > 0:
            ch = clean[idx]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
            idx += 1
        block_body = clean[start : idx - 1]
        for rule_m in re.finditer(r"([^{}]+)\{[^{}]*\}", block_body):
            sel_list = rule_m.group(1).strip()
            for sel in sel_list.split(","):
                tokens = sel.strip().split()
                if not tokens:
                    continue
                subject = tokens[-1].split(":", 1)[0]
                if subject in owners:
                    errors.append(
                        f"CSS @container self-query bug: `{subject}` declares `container-name: {cname}` "
                        f"and cannot query `@container {cname}` on itself (wrap in an outer container)."
                    )


def check_i18n_jargon(errors: list[str]) -> None:
    """Prevent regression of banned internal jargon in researcher-facing L3 copy."""
    if not I18N_TS.is_file():
        errors.append("Missing paperforge/plugin/src/i18n.ts.")
        return

    text = I18N_TS.read_text(encoding="utf-8")
    for lineno, line in enumerate(text.splitlines(), start=1):
        for term in FORBIDDEN_L3_TERMS:
            if term in line:
                errors.append(
                    f"paperforge/plugin/src/i18n.ts:{lineno} contains forbidden internal jargon `{term}`."
                )


def main() -> int:
    errors: list[str] = []
    template_count, spec_count = check_specs(errors)
    check_css_closed_loop(errors)
    check_i18n_jargon(errors)

    if errors:
        print("Closed-loop hygiene gate FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        f"Closed-loop hygiene gate passed "
        f"(templates={template_count}/{len(REQUIRED_TEMPLATES)}, specs={spec_count}, "
        f"css=0-important/tail-hidden/0-self-container, i18n=0-jargon)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
