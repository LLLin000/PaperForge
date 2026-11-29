from __future__ import annotations

import logging
import os
import re
from pathlib import Path

from paperforge.worker._utils import (
    slugify_filename,
)

logger = logging.getLogger(__name__)


def load_simple_env(env_path: Path) -> None:
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if not key or key in os.environ:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and (value[0] in {'"', "'"}):
            value = value[1:-1]
        os.environ[key] = value


def base_markdown_filter(path: Path, vault: Path) -> str:
    try:
        return str(path.relative_to(vault)).replace("\\", "/")
    except ValueError:
        return str(path).replace("\\", "/")


PAPERFORGE_VIEW_PREFIX = "# PAPERFORGE_VIEW: "

RETIRED_PF_VIEWS = frozenset(
    {
        "控制面板",
        "待 OCR",
        "待深度阅读",
        "重做OCR",
        "推荐分析",
        "OCR 完成",
        "深度阅读完成",
        "正式卡片",
        "全记录",
    }
)


def build_base_views(domain: str) -> list[dict]:
    """Build the streamlined PaperForge Base view (`文献库`) for a domain or hub Base file."""
    return [
        {
            "type": "paperforge-table",
            "name": "文献库",
            "order": [
                "title",
                "first_author",
                "year",
                "journal",
                "impact_factor",
                "domain",
                "ocr_status",
            ],
            "filter": None,
        },
    ]


def substitute_config_placeholders(content: str, paths: dict[str, Path]) -> str:
    """Replace ${SCREAMING_SNAKE_CASE} path placeholders with vault-relative paths.

    Args:
        content: The Base file content string with ${PLACEHOLDER} tokens.
        paths: dict of path key -> Path objects (from paperforge_paths()).

    Returns:
        Content with placeholders replaced by vault-relative paths.
        Unrecognized placeholders are left unchanged.
    """
    substitutions = {
        "LITERATURE": paths.get("literature"),
        "CONTROL_DIR": paths.get("control"),
    }
    result = content
    for key, path in substitutions.items():
        if path is not None:
            vault = paths.get("vault")
            if vault is not None:
                try:
                    rel = path.relative_to(vault)
                    result = result.replace(f"${{{key}}}", str(rel).replace(chr(92), "/"))
                except ValueError:
                    result = result.replace(f"${{{key}}}", str(path).replace(chr(92), "/"))
    return result


def _render_views_section(views: list[dict]) -> str:
    """Render a list of view dicts to YAML views: section."""
    lines = []
    for v in views:
        vtype = str(v.get("type") or "paperforge-table")
        lines.append(f"  - type: {vtype}")
        lines.append(f'    name: "{v["name"]}"')
        lines.append("    order:")
        for col in v["order"]:
            lines.append(f"      - {col}")
        v_filters = v.get("filters") or v.get("filter")
        if v_filters:
            if isinstance(v_filters, str):
                lines.append("    filters:")
                lines.append("      and:")
                lines.append(f"        - '{v_filters}'")
            else:
                lines.append(f"    filter: '{v_filters}'")
        if v.get("sort"):
            lines.append("    sort:")
            for sort_item in v["sort"]:
                prop = sort_item.get("property") or sort_item.get("field") or ""
                lines.append(f"      - property: {prop}")
                lines.append(f"        direction: {sort_item['direction']}")
    return "\n".join(lines)


def _extract_widths_from_block(text: str) -> tuple[str, dict[str, int]] | None:
    """Extract column widths (``columnSize:`` or legacy ``widths:``) from a view block.

    Returns:
        Tuple of (key_name, dict of column_name -> width_pixels), or None if absent.
    """
    in_widths = False
    key_name = "columnSize"
    widths: dict[str, int] = {}
    for line in text.split("\n"):
        stripped = line.strip()
        if not in_widths and stripped in {"columnSize:", "widths:"}:
            in_widths = True
            key_name = stripped[:-1]
            continue
        if in_widths:
            if not stripped or ":" not in stripped:
                break
            key, _, val = stripped.partition(":")
            try:
                widths[key.strip()] = int(val.strip())
            except ValueError:
                pass
    return (key_name, widths) if widths else None


def _inject_widths_into_block(
    text: str, widths_info: tuple[str, dict[str, int]] | dict[str, int]
) -> str:
    """Inject column widths section into a fresh PF view block after the name: line."""
    if isinstance(widths_info, tuple):
        key_name, widths = widths_info
    else:
        key_name, widths = "columnSize", widths_info
    lines = text.split("\n")
    result = []
    injected = False
    for line in lines:
        result.append(line)
        if not injected and line.strip().startswith("name:"):
            result.append(f"    {key_name}:")
            for col, w in sorted(widths.items()):
                result.append(f"      {col}: {w}")
            injected = True
    return "\n".join(result)


def merge_base_views(existing_content: str | None, new_views: list[dict], folder_filter: str = "") -> str:
    """Incrementally merge standard PaperForge views into an existing .base file.

    Strategy:
    - PaperForge generates exactly 4 views with known names.
    - Any OTHER views in the existing file are user-defined and MUST be preserved.
    - Each PaperForge view is preceded by a PAPERFORGE_VIEW_PREFIX comment marker.
    - On refresh: replace ALL PaperForge views (identified by prefix) with fresh ones.
    - User views (no prefix) are left completely untouched.
    - User-adjusted column widths are preserved across refreshes.

    Args:
        existing_content: Raw text of existing .base file (or None/empty for fresh generation).
        new_views: List of 4 view dicts from build_base_views().
        folder_filter: Vault-relative folder path for file.inFolder() (used for fresh generation).

    Returns:
        Merged .base file content with PaperForge views updated, user views preserved.
    """

    PROPERTIES_YAML = """properties:
  zotero_key:
    displayName: "Zotero Key"
  title:
    displayName: "标题"
  year:
    displayName: "年份"
  first_author:
    displayName: "第一作者"
  journal:
    displayName: "期刊"
  impact_factor:
    displayName: "IF"
  domain:
    displayName: "领域"
  has_pdf:
    displayName: "附件"
  do_ocr:
    displayName: "OCR"
  analyze:
    displayName: "精读"
  ocr_status:
    displayName: "状态"
  ocr_redo:
    displayName: "重做OCR"
  ocr_time:
    displayName: "解析时间"
  deep_reading_status:
    displayName: "精读状态"
  pdf_path:
    displayName: "PDF 路径"
"""

    if not existing_content or not existing_content.strip():
        fresh_views_yaml = _render_views_section(new_views)
        return f"""filters:
  and:
    - file.inFolder("{folder_filter}")
    - file.ext == "md"
    - "!zotero_key.isEmpty()"
{PROPERTIES_YAML}
views:
{fresh_views_yaml}"""

    lines = existing_content.split("\n")
    views_start_idx = None
    for i, line in enumerate(lines):
        if line.strip().startswith("views:"):
            views_start_idx = i
            break

    if views_start_idx is None:
        fresh_views_yaml = _render_views_section(new_views)
        return f"""{existing_content}

# --- PaperForge views regenerated (views: section was missing) ---
{PROPERTIES_YAML}
views:
{fresh_views_yaml}"""

    header_lines = lines[: views_start_idx + 1]

    new_pf_blocks = []
    for v in new_views:
        vtype = str(v.get("type") or "paperforge-table")
        rendered = f"{PAPERFORGE_VIEW_PREFIX}{v['name']}\n"
        rendered += f"  - type: {vtype}\n"
        rendered += f'    name: "{v["name"]}"\n'
        rendered += "    order:\n"
        for col in v["order"]:
            rendered += f"      - {col}\n"
        v_filters = v.get("filters") or v["filter"]
        if v_filters:
            if isinstance(v_filters, str):
                rendered += "    filters:\n      and:\n"
                rendered += f"        - '{v_filters}'\n"
            else:
                rendered += f"    filter: '{v_filters}'\n"
        else:
            rendered += "\n"
        if v.get("sort"):
            rendered += "    sort:\n"
            for sort_item in v["sort"]:
                prop = sort_item.get("property") or sort_item.get("field") or ""
                rendered += f"      - property: {prop}\n"
                rendered += f"        direction: {sort_item['direction']}\n"
        new_pf_blocks.append((v["name"], rendered))

    rebuilt_views_lines = []
    pf_names_seen = set()
    pf_view_names = {name for name, _ in new_pf_blocks}
    i = views_start_idx + 1
    while i < len(lines):
        line = lines[i]

        if line.startswith(PAPERFORGE_VIEW_PREFIX):
            view_name = line[len(PAPERFORGE_VIEW_PREFIX) :].strip()
            pf_names_seen.add(view_name)
            # Collect the full existing PF view block (PF prefix + all its indented lines)
            old_block_lines = [line]
            i += 1
            type_view_count = 0
            while i < len(lines):
                next_line = lines[i]
                if next_line.strip().startswith(PAPERFORGE_VIEW_PREFIX):
                    break
                if next_line.strip().startswith("- type:"):
                    if type_view_count >= 1:
                        break
                    type_view_count += 1
                old_block_lines.append(next_line)
                i += 1
            # Get fresh block and inject preserved column widths
            pf_block = next((b for n, b in new_pf_blocks if n == view_name), None)
            if pf_block:
                old_text = "\n".join(old_block_lines)
                widths = _extract_widths_from_block(old_text)
                if widths:
                    pf_block = _inject_widths_into_block(pf_block, widths)
                rebuilt_views_lines.append(pf_block)
            continue

        elif line.strip().startswith("- type:"):
            view_block_lines = [line]
            i += 1
            while i < len(lines):
                next_line = lines[i]
                if next_line.strip().startswith(PAPERFORGE_VIEW_PREFIX):
                    break
                if next_line.strip().startswith("- type:"):
                    break
                if next_line.strip() and not next_line.startswith(" ") and not next_line.startswith("\t"):
                    break
                view_block_lines.append(next_line)
                i += 1
            block_text = "\n".join(view_block_lines)
            name_match = re.search(r'name:\s*"([^"]*)"', block_text)
            if name_match and (name_match.group(1) in pf_view_names or name_match.group(1) in RETIRED_PF_VIEWS):
                continue
            rebuilt_views_lines.append(block_text)
            continue

        else:
            i += 1

    for view_name, pf_block in new_pf_blocks:
        if view_name not in pf_names_seen:
            rebuilt_views_lines.append(pf_block)

    result_lines = header_lines + rebuilt_views_lines
    return "\n".join(result_lines)


def _build_base_yaml(folder_filter: str, views: list[dict]) -> str:
    """Build complete .base YAML with PAPERFORGE_VIEW_PREFIX markers on each view."""
    views_yaml = ""
    for v in views:
        vtype = str(v.get("type") or "paperforge-table")
        views_yaml += f"{PAPERFORGE_VIEW_PREFIX}{v['name']}\n"
        views_yaml += f"  - type: {vtype}\n"
        views_yaml += f'    name: "{v["name"]}"\n'
        views_yaml += "    order:\n"
        for col in v["order"]:
            views_yaml += f"      - {col}\n"
        v_filters = v.get("filters") or v["filter"]
        if v_filters:
            if isinstance(v_filters, str):
                views_yaml += "    filters:\n      and:\n"
                views_yaml += f"        - '{v_filters}'\n"
            else:
                views_yaml += f"    filter: '{v_filters}'\n"
        else:
            views_yaml += "\n"
        if v.get("sort"):
            views_yaml += "    sort:\n"
            for sort_item in v["sort"]:
                prop = sort_item.get("property") or sort_item.get("field") or ""
                views_yaml += f"      - property: {prop}\n"
                views_yaml += f"        direction: {sort_item['direction']}\n"
    views_yaml = views_yaml.rstrip("\n")
    return f"""filters:
  and:
    - file.inFolder("{folder_filter}")
    - file.ext == "md"
    - "!zotero_key.isEmpty()"
properties:
  zotero_key:
    displayName: "Zotero Key"
  title:
    displayName: "标题"
  year:
    displayName: "年份"
  first_author:
    displayName: "第一作者"
  journal:
    displayName: "期刊"
  impact_factor:
    displayName: "IF"
  domain:
    displayName: "领域"
  has_pdf:
    displayName: "附件"
  do_ocr:
    displayName: "OCR"
  analyze:
    displayName: "精读"
  ocr_status:
    displayName: "状态"
  ocr_time:
    displayName: "解析时间"
  deep_reading_status:
    displayName: "精读状态"
  pdf_path:
    displayName: "PDF 路径"
views:
{views_yaml}"""


_UNQUOTED_BANG_FILTER_RE = re.compile(
    r"^(\s*(?:-\s+)?)(!(?!\!)[^\n\"']+?)\s*$",
    re.MULTILINE,
)


def _quote_unquoted_bang_filters(text: str) -> str:
    """Quote unquoted `!`-prefixed filter expressions so YAML never reads them as tags."""
    return _UNQUOTED_BANG_FILTER_RE.sub(lambda m: f'{m.group(1)}"{m.group(2)}"', text)


def _sanitize_base_file(content: str, views: list[dict], folder_filter: str) -> str:
    """Minimally sanitize a .base file: deduplicate views, fix syntax, ensure standard views exist.

    This function does NOT modify existing view content (columns, filters, widths, sort).
    It only:
    1. Removes duplicate views with the same name (keeps PF-prefixed, then first occurrence).
    2. Fixes common syntax issues (quoted !zotero_key.isEmpty(), broken ocr_redo placement).
    3. Updates the folder filter for file.inFolder().
    4. Ensures the 4 standard views exist (appends missing ones with PAPERFORGE_VIEW_PREFIX).
    5. Ensures ocr_redo property exists at the correct position in properties section.
    6. Other views are left completely untouched.
    """
    STANDARD_NAMES = {v["name"] for v in views}

    # --- Phase 1: split into header (pre-views:) and view blocks ---
    lines = content.split("\n")
    views_start_idx = None
    for i, line in enumerate(lines):
        if line.strip().startswith("views:"):
            views_start_idx = i
            break

    if views_start_idx is None:
        # Missing views: section — treat whole file as header, append views
        header = content.rstrip("\n")
        if not header.endswith("\n"):
            header += "\n"
        fresh_views_yaml = _render_views_section(views)
        return f"{header}\nviews:\n{fresh_views_yaml}\n"

    header_lines = lines[: views_start_idx + 1]
    view_body_lines = lines[views_start_idx + 1 :]

    # --- Phase 2: parse view blocks ---
    # A view block is either: PAPERFORGE_VIEW_PREFIX + indented block, or - type: table + indented block
    view_blocks = []  # list of (is_pf: bool, view_name: str, block_text: str)
    i = 0
    while i < len(view_body_lines):
        line = view_body_lines[i]
        if not line.strip():
            i += 1
            continue

        if line.startswith(PAPERFORGE_VIEW_PREFIX):
            view_name = line[len(PAPERFORGE_VIEW_PREFIX):].strip()
            block_lines = [line]
            i += 1
            type_view_count = 0
            while i < len(view_body_lines):
                next_line = view_body_lines[i]
                if next_line.strip().startswith(PAPERFORGE_VIEW_PREFIX):
                    break
                if next_line.strip().startswith("- type:"):
                    if type_view_count >= 1:
                        break
                    type_view_count += 1
                if next_line.strip() and not next_line.startswith(" ") and not next_line.startswith("\t"):
                    break
                block_lines.append(next_line)
                i += 1
            while block_lines and not block_lines[-1].strip():
                block_lines.pop()
            view_blocks.append((True, view_name, "\n".join(block_lines)))
            continue

        elif line.strip().startswith("- type:"):
            block_lines = [line]
            i += 1
            while i < len(view_body_lines):
                next_line = view_body_lines[i]
                if next_line.strip().startswith(PAPERFORGE_VIEW_PREFIX):
                    break
                if next_line.strip().startswith("- type:"):
                    break
                if next_line.strip() and not next_line.startswith(" ") and not next_line.startswith("\t"):
                    break
                block_lines.append(next_line)
                i += 1
            while block_lines and not block_lines[-1].strip():
                block_lines.pop()
            block_text = "\n".join(block_lines)
            name_match = re.search(r'name:\s*"?([^"\n]*)"?', block_text)
            view_name = name_match.group(1).strip() if name_match else ""
            view_blocks.append((False, view_name, block_text))
            continue
        else:
            i += 1

    # --- Phase 3: deduplicate & retire legacy pipeline-clutter views ---
    # Keep user custom views untouched; retire legacy PF views in RETIRED_PF_VIEWS.
    deduped: dict[str, str] = {}
    for is_pf, view_name, block_text in view_blocks:
        if not view_name:
            continue
        if (is_pf and view_name not in STANDARD_NAMES) or (view_name in RETIRED_PF_VIEWS):
            continue
        if view_name in deduped:
            if is_pf:
                # PF block wins over user block
                deduped[view_name] = block_text
        else:
            deduped[view_name] = block_text

    # --- Phase 4: ensure standard views exist & upgrade legacy `- type: table` ---
    for v in views:
        vname = v["name"]
        vtype = str(v.get("type") or "paperforge-table")
        if vname in deduped:
            deduped[vname] = re.sub(
                r"^(\s*-\s*type:\s*)table\s*$",
                rf"\1{vtype}",
                deduped[vname],
                count=1,
                flags=re.MULTILINE,
            )
        else:
            block = f"{PAPERFORGE_VIEW_PREFIX}{vname}\n"
            block += f"  - type: {vtype}\n"
            block += f'    name: "{vname}"\n'
            block += "    order:\n"
            for col in v["order"]:
                block += f"      - {col}\n"
            if v["filter"]:
                block += f"    filter: '{v['filter']}'\n"
            deduped[vname] = block

    # --- Phase 5: fix properties section ---
    header_text = _quote_unquoted_bang_filters("\n".join(header_lines))
    header_lines_fixed = header_text.split("\n")

    # 5b: Remove legacy ocr_redo blocks (no longer used)
    cleaned = []
    skip_next = False
    for j, line in enumerate(header_lines_fixed):
        if skip_next:
            skip_next = False
            continue
        if line.strip() == "ocr_redo:" and (j + 1 < len(header_lines_fixed)):
            next_stripped = header_lines_fixed[j + 1].strip()
            if "displayName" in next_stripped or next_stripped.startswith("displayName"):
                skip_next = True
                continue
        cleaned.append(line)
    header_lines_fixed = cleaned

    # 5c: Update folder filter
    for j in range(len(header_lines_fixed)):
        if 'file.inFolder(' in header_lines_fixed[j]:
            header_lines_fixed[j] = re.sub(
                r'file\.inFolder\("[^"]*"\)',
                f'file.inFolder("{folder_filter}")',
                header_lines_fixed[j],
            )
            break

    # --- Phase 6: rebuild ---
    rebuilt = "\n".join(header_lines_fixed).rstrip("\r\n") + "\n"
    # Rebuild view blocks in order: standard views first, then non-standard (preserve original order)
    view_order = []
    seen = set()
    for v in views:
        if v["name"] in deduped and v["name"] not in seen:
            view_order.append(v["name"])
            seen.add(v["name"])
    for view_name in deduped:
        if view_name not in seen:
            view_order.append(view_name)
            seen.add(view_name)

    for view_name in view_order:
        rebuilt += _quote_unquoted_bang_filters(deduped[view_name]).rstrip("\r\n") + "\n"

    return rebuilt.rstrip("\r\n") + "\n"


def ensure_base_views(vault: Path, paths: dict[str, Path], config: dict, force: bool = False) -> None:
    """Generate and minimally sanitize domain Base files.

    For existing files (force=False): sanitizes — dedups views, fixes syntax,
    ensures 4 standard views exist. Does NOT modify existing view content.
    For new files or force=True: generates fresh from template.
    """
    paths["bases"].mkdir(parents=True, exist_ok=True)

    def refresh_base(base_path: Path, folder_filter: str, views: list[dict]) -> None:
        from paperforge.core.io import write_text_atomic

        resolved_filter = substitute_config_placeholders(folder_filter, paths)
        if base_path.exists() and not force:
            existing = base_path.read_text(encoding="utf-8")
            sanitized = _sanitize_base_file(existing, views, folder_filter=resolved_filter)
            if not sanitized.startswith("# paperforge-base-schema:"):
                sanitized = "# paperforge-base-schema: 2\n" + sanitized
            if sanitized != existing:
                write_text_atomic(base_path, sanitized)
            return
        merged = _build_base_yaml(resolved_filter, views)
        merged = substitute_config_placeholders(merged, paths)
        if not merged.startswith("# paperforge-base-schema:"):
            merged = "# paperforge-base-schema: 2\n" + merged
        write_text_atomic(base_path, merged)

    seen_domains = set()
    for entry in config.get("domains", []):
        domain = str(entry.get("domain", "") or "").strip()
        if not domain or domain in seen_domains:
            continue
        seen_domains.add(domain)

        domain_views = build_base_views(domain)
        folder_filter = f"${{LITERATURE}}/{domain}"
        base_path = paths["bases"] / f"{slugify_filename(domain)}.base"
        refresh_base(base_path, folder_filter, domain_views)

    hub_views = build_base_views("Literature Hub")
    hub_path = paths["bases"] / "Literature Hub.base"
    refresh_base(hub_path, "${LITERATURE}", hub_views)

    # PaperForge.base intentionally removed (v1.4.1) — duplicates Literature Hub
