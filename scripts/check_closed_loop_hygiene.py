#!/usr/bin/env python3
r"""PaperForge Closed-Loop Development, Living RFCs & UI Hygiene Gate.

Enforces the machine-verifiable floor of docs/DEVELOPMENT-WORKFLOW.md:
1. Living RFCs Integrity (docs/rfcs/):
   - All 5 canonical templates exist (`xc-contract.md`, `frontend-rfc.md`,
     `backend-rfc.md`, `fullstack-rfc.md`, `hotfix-card.md`) with valid frontmatter.
   - Every concrete RFC under `docs/rfcs/` matches
     `^(XC|FE|BE|FS|HF)-\d{4}-\d{3}[A-Z]?-[a-z0-9-]+\.md$`, has matching
     `rfc_id`, valid `type`/`tier`/`status`/ISO dates, and is indexed in
     `docs/rfcs/README.md`.
   - **Strict Bidirectional Link Symmetry**: every entry in `related_rfcs` must
     name an existing RFC in `docs/rfcs/`, AND if RFC A lists B in
     `related_rfcs`, B MUST list A in `related_rfcs` (zero one-way or dangling
     cross-references!).
   - Stage-gate discipline: `approved`/`in_progress`/`verifying`/`shipped` RFCs
     cannot leave `TBD` placeholders in the Outer Loop; `in_progress`/`verifying`/
     `shipped` RFCs must include both `## 0. 闭环状态总览` and
     `6 维边缘场景与盲区审查清单`; `shipped` RFCs cannot leave any `TBD` or
     unchecked checklist items (`[ ]`).
2. Defensive CSS Closed-Loop Guards (paperforge/plugin/styles.css):
   - Zero `!important` declarations.
   - Canonical global `.pf-is-hidden` utility remains within the last 40 lines.
   - Zero `@container <name>` self-query bugs.
3. L3 Researcher Copy Hygiene (paperforge/plugin/src/i18n.ts):
   - Blocks internal companion repo names / runtime jargon from regressing into
     user-facing copy.
4. Canonical Status Copy Gate (paperforge/plugin/src/**/*.ts):
   - Scans user-facing string/template literals (excluding comments and
     `release-notes.json`) and fails if drifted `"缺 PDF"` or `"缺少 PDF"`
     appears anywhere, or drifted `"部分解析"` appears in `views/`, `i18n.ts`,
     or `settings*.ts`.
5. Raw `new Notice(` Gate (paperforge/plugin/src/**/*.ts):
   - Scans code outside comments and strings (excluding `services/notify.ts`)
     and fails if any raw `new Notice(` call remains.
6. Permanent Aesthetic & Anti-Regression Gate (styles.css & plugin UI):
   - Enforces `@container pf-settings (max-width: Npx)` has `N <= 480`.
   - Enforces flat `.pf-settings-scope .pf-set-group` (no boxed border/bg/radius).
   - Enforces quiet monochrome `.pf-if-pill.is-top` (no saturated orange/red/blue fills).
   - Enforces monochrome `.pf-storage-seg.*` tonal ramps (no rainbow multi-hue colors).
   - Enforces quiet healthy status pills (`.pf-card-status.is-done`, `.pf-qs-badge-done`).
   - Enforces `box-shadow:` count ratchet (cap aligned with `aesthetic-craft-gate.test.ts`).
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
RFCS_DIR = REPO_ROOT / "docs" / "rfcs"
TEMPLATES_DIR = RFCS_DIR / "templates"
STYLES_CSS = REPO_ROOT / "paperforge" / "plugin" / "styles.css"
PLUGIN_SRC = REPO_ROOT / "paperforge" / "plugin" / "src"
I18N_TS = PLUGIN_SRC / "i18n.ts"
DRIFTED_STATUS_COPY_TERMS = ("缺 PDF", "缺少 PDF")
DRIFTED_PARTIAL_PARSE_TERM = "部分解析"
EXCLUDED_STATUS_COPY_FILES = {"release-notes.json"}
NOTIFY_SERVICE_REL = "services/notify.ts"
RAW_NOTICE_RE = re.compile(r"\bnew\s+Notice\s*\(")

# Shared box-shadow ratchet ceiling for comment-stripped styles.css.
# Keep in sync with paperforge/plugin/tests/aesthetic-craft-gate.test.ts.
# Locked from css-polish final count (reduced from 417 -> 331).
MAX_BOX_SHADOW_COUNT = 331
MAX_SETTINGS_STACK_BREAKPOINT_PX = 480
REGEX_PREFIX_KEYWORDS = {
    "return",
    "throw",
    "case",
    "typeof",
    "void",
    "delete",
    "in",
    "of",
    "new",
    "yield",
    "await",
    "else",
    "do",
    "instanceof",
}

REQUIRED_TEMPLATES = (
    "xc-contract.md",
    "frontend-rfc.md",
    "backend-rfc.md",
    "fullstack-rfc.md",
    "hotfix-card.md",
)
VALID_TYPES = {"xc", "frontend", "backend", "fullstack", "hotfix"}
PREFIX_TO_TYPE = {
    "XC": "xc",
    "FE": "frontend",
    "BE": "backend",
    "FS": "fullstack",
    "HF": "hotfix",
}
VALID_TIERS = {"T1", "T2", "T3"}
VALID_STATUSES = {"draft", "review", "approved", "in_progress", "verifying", "shipped"}
REQUIRED_FM_KEYS = (
    "rfc_id",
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
RFC_FILENAME_RE = re.compile(r"^(XC|FE|BE|FS|HF)-\d{4}-\d{3}[A-Z]?-[a-z0-9-]+\.md$")
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

FORBIDDEN_L3_TERMS = (
    "PaperForge-trans",
    "PaperForge-fetch",
    "PaperForge-ocr",
    "PaperForge-embed",
    "PaperForge-sdk",
    "PaperForge-Desktop",
    "paperforge-daemon",
    "sqlite-vec",
    "PyInstaller",
    "ChromaDB",
    "margin_fallback",
    "local_query_worker",
)


def parse_frontmatter(text: str) -> tuple[dict[str, str], dict[str, list[str]], str]:
    """Parse flat YAML frontmatter + simple YAML lists without external deps."""
    lines = text.splitlines()
    if len(lines) < 3 or lines[0].strip() != "---":
        return {}, {}, text
    end_idx = -1
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx == -1:
        return {}, {}, text

    meta: dict[str, str] = {}
    lists: dict[str, list[str]] = {}
    current_list_key: str | None = None

    for raw in lines[1:end_idx]:
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("- ") and current_list_key is not None:
            item = stripped[2:].strip()
            if not (item.startswith('"') or item.startswith("'")):
                item = item.split("#", 1)[0].strip()
            item = item.strip().strip('"').strip("'")
            if item:
                lists.setdefault(current_list_key, []).append(item)
            continue
        current_list_key = None
        if ":" not in stripped:
            continue
        key, val = stripped.split(":", 1)
        key = key.strip()
        val = val.strip()
        if not (val.startswith('"') or val.startswith("'")):
            val = val.split("#", 1)[0].strip()
        if val == "":
            lists.setdefault(key, [])
            current_list_key = key
            meta[key] = ""
            continue
        if val.startswith("[") and val.endswith("]"):
            inner = val[1:-1].strip()
            items: list[str] = []
            if inner:
                for tok in inner.split(","):
                    cleaned = tok.strip().strip('"').strip("'")
                    if cleaned:
                        items.append(cleaned)
            lists[key] = items
            meta[key] = val
            continue
        meta[key] = val.strip().strip('"').strip("'")

    body = "\n".join(lines[end_idx + 1 :])
    return meta, lists, body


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


def check_rfcs(errors: list[str]) -> tuple[int, int, int]:
    """Validate templates, registry README, all concrete RFCs, and bidirectional links."""
    if not RFCS_DIR.is_dir():
        errors.append("Missing docs/rfcs/ directory.")
        return 0, 0, 0

    readme_path = RFCS_DIR / "README.md"
    if not readme_path.is_file():
        errors.append("Missing docs/rfcs/README.md registry.")
        readme_text = ""
    else:
        readme_text = readme_path.read_text(encoding="utf-8")

    # 1. Verify required templates
    template_count = 0
    for name in REQUIRED_TEMPLATES:
        tpath = TEMPLATES_DIR / name
        if not tpath.is_file():
            errors.append(f"Missing required RFC template: docs/rfcs/templates/{name}")
            continue
        template_count += 1
        meta, _, _ = parse_frontmatter(tpath.read_text(encoding="utf-8"))
        for key in REQUIRED_FM_KEYS:
            if key not in meta:
                errors.append(f"Template {name} missing YAML frontmatter key `{key}`.")
        if f"templates/{name}" not in readme_text:
            errors.append(f"docs/rfcs/README.md does not reference templates/{name}.")

    # 2. Verify concrete RFCs under docs/rfcs/
    rfc_files = sorted(p for p in RFCS_DIR.glob("*.md") if p.name != "README.md")
    known_ids: set[str] = set()
    rel_map: dict[str, set[str]] = {}

    for rpath in rfc_files:
        rel = rpath.relative_to(REPO_ROOT).as_posix()
        m = RFC_FILENAME_RE.match(rpath.name)
        if not m:
            errors.append(
                f"RFC filename `{rel}` does not match required pattern "
                "(XC|FE|BE|FS|HF)-YYYY-NNN[A-Z]-<kebab-slug>.md."
            )
        prefix = m.group(1) if m else ""
        text = rpath.read_text(encoding="utf-8")
        meta, lists, body = parse_frontmatter(text)
        if not meta:
            errors.append(f"RFC `{rel}` is missing YAML frontmatter.")
            continue
        for key in REQUIRED_FM_KEYS:
            if not meta.get(key):
                errors.append(f"RFC `{rel}` missing or empty frontmatter key `{key}`.")

        expected_id = rpath.stem
        known_ids.add(expected_id)
        if meta.get("rfc_id") and meta["rfc_id"] != expected_id:
            errors.append(
                f"RFC `{rel}` frontmatter rfc_id `{meta['rfc_id']}` != filename stem `{expected_id}`."
            )
        rtype = meta.get("type", "")
        if rtype not in VALID_TYPES:
            errors.append(f"RFC `{rel}` invalid type `{rtype}`.")
        elif prefix and PREFIX_TO_TYPE.get(prefix) != rtype:
            errors.append(
                f"RFC `{rel}` prefix `{prefix}` mismatches frontmatter type `{rtype}`."
            )
        if meta.get("tier") not in VALID_TIERS:
            errors.append(f"RFC `{rel}` invalid tier `{meta.get('tier')}`.")
        status = meta.get("status", "")
        if status not in VALID_STATUSES:
            errors.append(f"RFC `{rel}` invalid status `{status}`.")
        for dk in ("created", "updated"):
            if meta.get(dk) and not ISO_DATE_RE.match(meta[dk]):
                errors.append(f"RFC `{rel}` key `{dk}` must be YYYY-MM-DD (got `{meta[dk]}`).")

        if rpath.name not in readme_text:
            errors.append(f"RFC `{rel}` is not indexed in docs/rfcs/README.md.")

        _validate_optional_status_card(rel, text, errors)

        rel_targets = set(lists.get("related_rfcs", []))
        if expected_id in rel_targets:
            errors.append(f"RFC `{rel}` must not self-reference in `related_rfcs`.")
        rel_map[expected_id] = rel_targets

        plain_body = strip_code_fences(body)

        # Stage-gate checks
        if status in {"approved", "in_progress", "verifying", "shipped"}:
            outer_match = re.search(
                r"^##\s+(?:二、|1\.\s*)外环[^\n]*\n(.*?)(?=^##\s+|\Z)",
                plain_body,
                flags=re.MULTILINE | re.DOTALL,
            )
            if outer_match and re.search(r"\bTBD\b", outer_match.group(1)):
                errors.append(
                    f"RFC `{rel}` has status `{status}` but Outer Loop still contains `TBD`."
                )

        if status in {"in_progress", "verifying", "shipped"}:
            if "## 0. 闭环状态总览" not in plain_body:
                errors.append(
                    f"RFC `{rel}` has status `{status}` but is missing required section `## 0. 闭环状态总览`."
                )
            if "6 维边缘场景与盲区审查清单" not in plain_body:
                errors.append(
                    f"RFC `{rel}` has status `{status}` but is missing required section `6 维边缘场景与盲区审查清单`."
                )

        if status == "shipped":
            if meta.get("pr_or_commit", "").upper() == "TBD":
                errors.append(
                    f"Shipped RFC `{rel}` must replace `pr_or_commit: TBD` with real commit/PR."
                )
            if re.search(r"\bTBD\b", plain_body):
                errors.append(f"Shipped RFC `{rel}` still contains `TBD` placeholders.")
            unchecked = re.findall(
                r"(?:^\s*-\s*\[\s\]|\|\s*`?\[\s\]`?\s*\|)",
                plain_body,
                flags=re.MULTILINE,
            )
            if unchecked:
                errors.append(
                    f"Shipped RFC `{rel}` still has {len(unchecked)} unchecked checklist item(s) (`[ ]`)."
                )

    # 3. Strict Bidirectional Link Symmetry across all RFCs
    edge_count = 0
    for src, targets in sorted(rel_map.items()):
        for dst in sorted(targets):
            if dst not in known_ids:
                errors.append(
                    f"RFC `{src}` references unknown `related_rfcs` target `{dst}` (file not found in docs/rfcs/)."
                )
                continue
            edge_count += 1
            if src not in rel_map.get(dst, set()):
                errors.append(
                    f"Asymmetric `related_rfcs` link: `{src}` -> `{dst}` exists, "
                    f"but `{dst}` does not link back to `{src}`."
                )

    return template_count, len(rfc_files), edge_count // 2


RFC_STATUS_BLOCK_RE = re.compile(
    r"```yaml[ \t]+rfc-status[ \t]*\r?\n(.*?)```", re.DOTALL
)
VALID_STAGES = {"draft", "approved", "built", "ci_green", "beta_verified", "shipped"}
REQUIRED_RELEASE_GATE_KEYS = ("cuj_e2e", "perf_budget", "upgrade_compat", "rollback_safe")


def _validate_optional_status_card(rel: str, text: str, errors: list[str]) -> None:
    """Validate stage / release_gates syntax when present in an rfc-status block."""
    m = RFC_STATUS_BLOCK_RE.search(text)
    if not m:
        return
    block = m.group(1)
    stage_m = re.search(r"^stage:\s*(.+)$", block, flags=re.MULTILINE)
    if stage_m:
        raw_stage = stage_m.group(1).split("#", 1)[0].strip().strip('"').strip("'")
        if raw_stage not in VALID_STAGES:
            errors.append(
                f"RFC `{rel}` rfc-status invalid `stage` `{raw_stage}` "
                f"(expected one of {sorted(VALID_STAGES)})."
            )
    if re.search(r"^release_gates:\s*$", block, flags=re.MULTILINE):
        rg_match = re.search(
            r"^release_gates:\s*\r?\n((?:[ \t]+.*\r?\n?)*)",
            block,
            flags=re.MULTILINE,
        )
        rg_body = rg_match.group(1) if rg_match else ""
        for key in REQUIRED_RELEASE_GATE_KEYS:
            if not re.search(rf"^[ \t]+{key}:", rg_body, flags=re.MULTILINE):
                errors.append(
                    f"RFC `{rel}` rfc-status `release_gates` missing `{key}`."
                )


def _strip_css_comments(css: str) -> str:
    return re.sub(r"/\*.*?\*/", "", css, flags=re.DOTALL)


def check_css_closed_loop(errors: list[str]) -> None:
    """Enforce defensive CSS closed-loop invariants in styles.css."""
    if not STYLES_CSS.is_file():
        errors.append("Missing paperforge/plugin/styles.css.")
        return

    raw = STYLES_CSS.read_text(encoding="utf-8")
    lines = raw.splitlines()

    imp_lines = [i + 1 for i, line in enumerate(lines) if "!important" in line]
    if imp_lines:
        errors.append(f"styles.css contains !important at line(s): {imp_lines[:10]}")

    tail_text = "\n".join(lines[-40:])
    canonical_marker = '[class*="pf-"].pf-is-hidden.pf-is-hidden.pf-is-hidden.pf-is-hidden'
    if canonical_marker not in tail_text:
        errors.append(
            "styles.css canonical global `.pf-is-hidden` rule must remain within the last 40 lines "
            "so no component display rule appended after it can silently override hidden states."
        )

    clean = _strip_css_comments(raw)

    # Disallow `transition: all` (causes layout thrash & janky transitions)
    for m in re.finditer(r"(?:^|[;\s{])transition\s*:\s*all\b", clean):
        lineno = clean[: m.start()].count("\n") + 1
        errors.append(
            f"styles.css:~{lineno} uses forbidden `transition: all`; transition explicit properties instead."
        )

    # Enforce 3-tier border-radius discipline (no ad-hoc 5px/7px/8px/9px literals)
    for m in re.finditer(r"border-radius\s*:[^;{}]*\b(?:5|7|8|9)px\b", clean):
        lineno = clean[: m.start()].count("\n") + 1
        errors.append(
            f"styles.css:~{lineno} uses non-3-tier border-radius `{m.group(0).strip()}` (use radius tokens)."
        )

    container_owners: dict[str, set[str]] = {}
    for m in re.finditer(r"([^{};]+)\{([^{}]*)\}", clean):
        sel_block = m.group(1).strip()
        decl_block = m.group(2)
        cnames: set[str] = set()
        for nm in re.finditer(r"container-name\s*:\s*([a-zA-Z0-9_-]+)", decl_block):
            cnames.add(nm.group(1).strip())
        for sm in re.finditer(
            r"(?<![a-zA-Z0-9_-])container\s*:\s*([a-zA-Z0-9_-]+)\s*(?:/|;|$)",
            decl_block,
        ):
            cand = sm.group(1).strip()
            if cand not in {"none", "normal", "inline-size", "size", "initial", "inherit", "unset"}:
                cnames.add(cand)
        if not cnames:
            continue
        for sel in sel_block.split(","):
            subject = sel.strip().split()[-1] if sel.strip() else ""
            subject = subject.split(":", 1)[0]
            if subject.startswith("."):
                for cname in cnames:
                    container_owners.setdefault(cname, set()).add(subject)

    at_re = re.compile(r"@container\s+([a-zA-Z0-9_-]+)\s*\([^)]*\)\s*\{")
    for m in at_re.finditer(clean):
        cname = m.group(1)
        owners = container_owners.get(cname)
        if not owners:
            continue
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


def _scan_ts_source(text: str) -> tuple[str, list[tuple[int, str]]]:
    """Scan TypeScript source into (code_without_comments_or_strings, string_literals).

    Preserves all newlines in `code_without_comments_or_strings` so regex match
    offsets map directly to 1-based source line numbers. Each tuple in
    `string_literals` is `(start_lineno, literal_text)` for single-quoted,
    double-quoted, and template-literal static segments.
    """
    n = len(text)
    i = 0
    line = 1
    code_out: list[str] = []
    strings: list[tuple[int, str]] = []
    # Tracks brace depth inside `${ ... }` template expressions.
    template_brace_stack: list[int] = []
    in_template_text = False
    last_sig_char = ""
    last_word = ""

    def emit_blank(ch: str) -> None:
        code_out.append("\n" if ch == "\n" else " ")

    while i < n:
        ch = text[i]

        # Static text inside a template literal `...`
        if in_template_text:
            start_line = line
            buf: list[str] = []
            while i < n:
                tc = text[i]
                if tc == "\\" and i + 1 < n:
                    nxt = text[i + 1]
                    buf.append(tc)
                    buf.append(nxt)
                    emit_blank(tc)
                    emit_blank(nxt)
                    if nxt == "\n":
                        line += 1
                    i += 2
                    continue
                if tc == "`":
                    emit_blank(tc)
                    i += 1
                    in_template_text = False
                    last_sig_char = "`"
                    last_word = ""
                    break
                if tc == "$" and i + 1 < n and text[i + 1] == "{":
                    emit_blank(tc)
                    emit_blank("{")
                    i += 2
                    in_template_text = False
                    template_brace_stack.append(1)
                    last_sig_char = "{"
                    last_word = ""
                    break
                buf.append(tc)
                emit_blank(tc)
                if tc == "\n":
                    line += 1
                i += 1
            if buf:
                strings.append((start_line, "".join(buf)))
            continue

        # Line comment //
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            emit_blank(ch)
            emit_blank(text[i + 1])
            i += 2
            while i < n and text[i] != "\n":
                emit_blank(text[i])
                i += 1
            continue

        # Block comment /* ... */
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            emit_blank(ch)
            emit_blank(text[i + 1])
            i += 2
            while i < n:
                bc = text[i]
                emit_blank(bc)
                if bc == "\n":
                    line += 1
                if bc == "*" and i + 1 < n and text[i + 1] == "/":
                    emit_blank(text[i + 1])
                    i += 2
                    break
                i += 1
            continue

        # Single- or double-quoted string literal
        if ch in ("'", '"'):
            quote = ch
            start_line = line
            buf = []
            emit_blank(ch)
            i += 1
            while i < n:
                sc = text[i]
                if sc == "\\" and i + 1 < n:
                    nxt = text[i + 1]
                    buf.append(sc)
                    buf.append(nxt)
                    emit_blank(sc)
                    emit_blank(nxt)
                    if nxt == "\n":
                        line += 1
                    i += 2
                    continue
                if sc == quote:
                    emit_blank(sc)
                    i += 1
                    break
                buf.append(sc)
                emit_blank(sc)
                if sc == "\n":
                    line += 1
                i += 1
            strings.append((start_line, "".join(buf)))
            last_sig_char = quote
            last_word = ""
            continue

        # Template literal start
        if ch == "`":
            emit_blank(ch)
            i += 1
            in_template_text = True
            continue

        # Regex literal heuristic (prevents quotes inside /.../ from starting strings)
        if ch == "/" and (
            last_sig_char == ""
            or last_sig_char in "([{,;:!&|?+-*%^~<>="
            or last_word in REGEX_PREFIX_KEYWORDS
        ):
            j = i + 1
            in_class = False
            closed = False
            while j < n:
                rc = text[j]
                if rc == "\n":
                    break
                if rc == "\\" and j + 1 < n:
                    j += 2
                    continue
                if rc == "[":
                    in_class = True
                elif rc == "]":
                    in_class = False
                elif rc == "/" and not in_class:
                    closed = True
                    j += 1
                    while j < n and text[j].isalpha():
                        j += 1
                    break
                j += 1
            if closed:
                while i < j:
                    emit_blank(text[i])
                    i += 1
                last_sig_char = "/"
                last_word = ""
                continue

        # Track braces inside template literal `${...}` expressions
        if template_brace_stack:
            if ch == "{":
                template_brace_stack[-1] += 1
            elif ch == "}":
                template_brace_stack[-1] -= 1
                if template_brace_stack[-1] == 0:
                    template_brace_stack.pop()
                    emit_blank(ch)
                    i += 1
                    in_template_text = True
                    continue

        code_out.append(ch)
        if ch == "\n":
            line += 1
        elif ch.isalnum() or ch in ("_", "$"):
            if last_sig_char and not (last_sig_char.isalnum() or last_sig_char in ("_", "$")):
                last_word = ch
            else:
                last_word += ch
            last_sig_char = ch
        elif not ch.isspace():
            last_sig_char = ch
            last_word = ""
        i += 1

    return "".join(code_out), strings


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


def check_canonical_status_copy(errors: list[str]) -> int:
    """Check 4: Fail if drifted '缺 PDF', '缺少 PDF', or UI '部分解析' appears."""
    if not PLUGIN_SRC.is_dir():
        errors.append("Missing paperforge/plugin/src/ directory.")
        return 0

    violations = 0
    for ts_path in sorted(PLUGIN_SRC.rglob("*.ts")):
        if ts_path.name in EXCLUDED_STATUS_COPY_FILES:
            continue
        rel = ts_path.relative_to(REPO_ROOT).as_posix()
        src_rel = ts_path.relative_to(PLUGIN_SRC).as_posix()
        in_partial_scope = (
            src_rel.startswith("views/")
            or src_rel == "i18n.ts"
            or re.match(r"^settings.*\.ts$", src_rel) is not None
        )
        text = ts_path.read_text(encoding="utf-8")
        _, strings = _scan_ts_source(text)
        for start_line, lit in strings:
            for term in DRIFTED_STATUS_COPY_TERMS:
                pos = 0
                while True:
                    idx = lit.find(term, pos)
                    if idx == -1:
                        break
                    lineno = start_line + lit[:idx].count("\n")
                    errors.append(
                        f"{rel}:{lineno} contains drifted status copy `{term}` (use canonical `无 PDF`)."
                    )
                    violations += 1
                    pos = idx + len(term)
            if in_partial_scope:
                pos = 0
                while True:
                    idx = lit.find(DRIFTED_PARTIAL_PARSE_TERM, pos)
                    if idx == -1:
                        break
                    lineno = start_line + lit[:idx].count("\n")
                    errors.append(
                        f"{rel}:{lineno} contains drifted status copy `{DRIFTED_PARTIAL_PARSE_TERM}` (use canonical `待修复`)."
                    )
                    violations += 1
                    pos = idx + len(DRIFTED_PARTIAL_PARSE_TERM)
    return violations


def _iter_css_rule_blocks(clean_css: str) -> list[tuple[list[str], str]]:
    """Return (selectors_list, declaration_body) for non-empty flat CSS rules."""
    blocks: list[tuple[list[str], str]] = []
    for m in re.finditer(r"([^{};]+)\{([^{}]*)\}", clean_css):
        raw_sel = m.group(1).strip()
        body = m.group(2)
        sels = [re.sub(r"\s+", " ", s).strip() for s in raw_sel.split(",") if s.strip()]
        if sels:
            blocks.append((sels, body))
    return blocks


def _css_decls(body: str, prop_re: str) -> list[str]:
    vals: list[str] = []
    for part in body.split(";"):
        if ":" not in part:
            continue
        prop, val = part.split(":", 1)
        prop = prop.strip().lower()
        val = val.strip()
        if re.fullmatch(prop_re, prop) and val:
            vals.append(val)
    return vals


def check_aesthetic_anti_regression(errors: list[str]) -> int:
    """Check 6: Permanent Aesthetic & Anti-Regression Gate for styles.css."""
    if not STYLES_CSS.is_file():
        errors.append("Missing paperforge/plugin/styles.css.")
        return 0

    raw = STYLES_CSS.read_text(encoding="utf-8")
    clean = _strip_css_comments(raw)
    blocks = _iter_css_rule_blocks(clean)

    # 6a. @container pf-settings (max-width: Npx) must have N <= 480
    bp_matches = re.findall(r"@container\s+pf-settings\s*\(\s*max-width\s*:\s*(\d+)px\s*\)", clean)
    if not bp_matches:
        errors.append(
            "Check 6: Missing `@container pf-settings (max-width: ...px)` breakpoint rule in styles.css."
        )
    else:
        for bp_str in bp_matches:
            bp = int(bp_str)
            if bp > MAX_SETTINGS_STACK_BREAKPOINT_PX:
                errors.append(
                    f"Check 6: `@container pf-settings (max-width: {bp}px)` exceeds {MAX_SETTINGS_STACK_BREAKPOINT_PX}px "
                    "(breaks Obsidian's ~660px settings pane)."
                )

    # 6b. Flat .pf-settings-scope .pf-set-group (no boxed card chrome)
    set_group_found = False
    for sels, body in blocks:
        if any(s == ".pf-settings-scope .pf-set-group" for s in sels):
            set_group_found = True
            for val in _css_decls(body, r"border"):
                if not re.fullmatch(r"(?:none|0|0px)", val, flags=re.IGNORECASE):
                    errors.append(
                        f"Check 6: `.pf-settings-scope .pf-set-group` must stay flat without boxed border (got `{val}`)."
                    )
            for val in _css_decls(body, r"background(?:-color)?"):
                if not re.fullmatch(r"(?:transparent|none)", val, flags=re.IGNORECASE):
                    errors.append(
                        f"Check 6: `.pf-settings-scope .pf-set-group` must stay flat without boxed background (got `{val}`)."
                    )
            for val in _css_decls(body, r"border-radius"):
                if not re.fullmatch(r"(?:0|0px)", val, flags=re.IGNORECASE):
                    errors.append(
                        f"Check 6: `.pf-settings-scope .pf-set-group` must stay flat without boxed border-radius (got `{val}`)."
                    )
    if not set_group_found:
        errors.append("Check 6: Missing `.pf-settings-scope .pf-set-group` rule in styles.css.")

    # 6c. Quiet monochrome .pf-if-pill.is-top
    if_top_found = False
    forbidden_if_re = re.compile(
        r"(?:rgba\(\s*(?:234|245|249|220|239|217)\b|#"
        r"(?:ea580c|dc2626|f97316|ef4444|d97706|c87010|f5b951|3b82f6|2563eb)\b|"
        r"--pf-warning|--pf-danger|--pf-accent)",
        flags=re.IGNORECASE,
    )
    for sels, body in blocks:
        if any(re.search(r"\.pf-if-pill\.is-top$", s) for s in sels):
            if_top_found = True
            for val in _css_decls(body, r"background|background-color|border|border-color"):
                if forbidden_if_re.search(val):
                    errors.append(
                        f"Check 6: `{', '.join(sels)}` uses saturated fill/border (`{val}`); keep IF monochrome."
                    )
    if not if_top_found:
        errors.append("Check 6: Missing `.pf-if-pill.is-top` rule in styles.css.")

    # 6d. Monochrome .pf-storage-seg.* tonal ramp
    seg_hits: set[str] = set()
    forbidden_seg_re = re.compile(
        r"(?:#(?:7c3aed|92400e|0d9488|e11d48|3b6fd8|c47f17|2b9d8f|c94a5a)\b|"
        r"--pf-(?:accent|warning|danger|cat-))",
        flags=re.IGNORECASE,
    )
    for sels, body in blocks:
        for s in sels:
            sm = re.search(r"\.pf-storage-seg\.(is-library|is-cache|is-backups|is-trash)$", s)
            if sm:
                seg_hits.add(sm.group(1))
                for val in _css_decls(body, r"background(?:-color)?"):
                    if forbidden_seg_re.search(val):
                        errors.append(
                            f"Check 6: `{s}` uses rainbow hue (`{val}`); use monochrome tonal ramp."
                        )
    missing_segs = {"is-library", "is-cache", "is-backups", "is-trash"} - seg_hits
    if missing_segs:
        errors.append(
            f"Check 6: Missing `.pf-storage-seg` rule(s) in styles.css: {sorted(missing_segs)}."
        )

    # 6e. Quiet healthy status pills (.pf-card-status.is-done, .pf-qs-badge-done)
    status_found = False
    forbidden_green_re = re.compile(
        r"(?:--pf-success|--color-green|rgba\(\s*(?:47|22|34)\b|#"
        r"(?:2f7a4f|16a34a|22c55e|15803d)\b)",
        flags=re.IGNORECASE,
    )
    for sels, body in blocks:
        matched = [s for s in sels if re.search(r"\.(?:pf-card-status\.is-done|pf-qs-badge-done)$", s)]
        if matched:
            status_found = True
            for val in _css_decls(body, r"background|background-color|border|border-color"):
                if forbidden_green_re.search(val):
                    errors.append(
                        f"Check 6: `{', '.join(matched)}` uses saturated green chrome (`{val}`); keep healthy state quiet."
                    )
    if not status_found:
        errors.append(
            "Check 6: Missing healthy status pill rules (`.pf-card-status.is-done` / `.pf-qs-badge-done`)."
        )

    # 6f. box-shadow count ratchet
    box_shadow_count = len(re.findall(r"\bbox-shadow\s*:", clean))
    if box_shadow_count > MAX_BOX_SHADOW_COUNT:
        errors.append(
            f"Check 6: styles.css has {box_shadow_count} `box-shadow:` declarations "
            f"(ratchet cap: {MAX_BOX_SHADOW_COUNT})."
        )
    return box_shadow_count


def check_raw_notice_calls(errors: list[str]) -> int:
    """Check 5: Fail if any raw `new Notice(` exists outside services/notify.ts."""
    if not PLUGIN_SRC.is_dir():
        errors.append("Missing paperforge/plugin/src/ directory.")
        return 0

    violations = 0
    for ts_path in sorted(PLUGIN_SRC.rglob("*.ts")):
        src_rel = ts_path.relative_to(PLUGIN_SRC).as_posix()
        if src_rel == NOTIFY_SERVICE_REL:
            continue
        rel = ts_path.relative_to(REPO_ROOT).as_posix()
        text = ts_path.read_text(encoding="utf-8")
        code_only, _ = _scan_ts_source(text)
        for m in RAW_NOTICE_RE.finditer(code_only):
            lineno = code_only[: m.start()].count("\n") + 1
            errors.append(
                f"{rel}:{lineno} contains raw `new Notice(` (use `pfNotify(...)` from `services/notify.ts`)."
            )
            violations += 1
    return violations


def main() -> int:
    errors: list[str] = []
    template_count, rfc_count, link_pairs = check_rfcs(errors)
    check_css_closed_loop(errors)
    check_i18n_jargon(errors)
    drifted_copy = check_canonical_status_copy(errors)
    raw_notices = check_raw_notice_calls(errors)
    box_shadow_count = check_aesthetic_anti_regression(errors)

    if errors:
        print("Closed-loop hygiene gate FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        f"Closed-loop hygiene gate passed "
        f"(templates={template_count}/{len(REQUIRED_TEMPLATES)}, rfcs={rfc_count}, "
        f"bidirectional_links={link_pairs}, css=0-important/tail-hidden/0-self-container, "
        f"i18n=0-jargon, status_copy={drifted_copy}-drifted, raw_notice={raw_notices}, "
        f"aesthetic=ok/box-shadow={box_shadow_count}<={MAX_BOX_SHADOW_COUNT})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
