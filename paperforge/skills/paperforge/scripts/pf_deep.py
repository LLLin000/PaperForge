#!/usr/bin/env python3
"""Helpers for /pf-deep literature sessions (zero-dependency stdlib)."""

from __future__ import annotations

import argparse
import contextlib
import json
import logging
import os
import re
import shutil
import sys
import tempfile
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import TypeVar

logger = logging.getLogger(__name__)

_VAULT_DEFAULTS: dict[str, str] = {
    "system_dir": ".paperforge",
    "resources_dir": "Resources",
    "literature_dir": "Literature",
    "control_dir": "LiteratureControl",
    "base_dir": "Bases",
    "skill_dir": ".agents/skills",
    "command_dir": ".opencode/command",
}

_VAULT_ENV_OVERRIDES: dict[str, str] = {
    "system_dir": "PAPERFORGE_SYSTEM_DIR",
    "resources_dir": "PAPERFORGE_RESOURCES_DIR",
    "literature_dir": "PAPERFORGE_LITERATURE_DIR",
    "control_dir": "PAPERFORGE_CONTROL_DIR",
    "base_dir": "PAPERFORGE_BASE_DIR",
    "skill_dir": "PAPERFORGE_SKILL_DIR",
    "command_dir": "PAPERFORGE_COMMAND_DIR",
}

_WIN_RESERVED_NAMES = frozenset(
    {
        "con",
        "prn",
        "aux",
        "nul",
        *(f"com{i}" for i in range(1, 10)),
        *(f"lpt{i}" for i in range(1, 10)),
    }
)

_LITERATURE_SKIP_DIRS = frozenset(
    {".obsidian", ".trash", ".git", "node_modules", "assets", "ai", "render", "figures", "tables"}
)


def _is_windows_reserved_name(name: str) -> bool:
    cleaned = str(name or "").rstrip(". ").strip()
    if not cleaned:
        return False
    return cleaned.split(".", 1)[0].lower() in _WIN_RESERVED_NAMES


def _validate_zotero_key(zotero_key: str) -> str | None:
    """Reject empty, reserved, or path-traversal zotero_key values."""
    key = str(zotero_key or "").strip()
    if not key or key in (".", "..") or "\x00" in key:
        return None
    if "/" in key or "\\" in key or ".." in key:
        return None
    if _is_windows_reserved_name(key):
        return None
    return key


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    """Atomically replace *path* via a same-directory temp file and os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent),
        prefix=f".{path.name}.",
        suffix=".tmp",
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            with contextlib.suppress(OSError):
                os.fsync(fh.fileno())
        os.replace(str(tmp_path), str(path))
    except BaseException:
        with contextlib.suppress(OSError):
            tmp_path.unlink()
        raise


def _atomic_write_text(path: Path, content: str, encoding: str = "utf-8") -> None:
    """Atomically write UTF-8 text via a same-directory temp file and os.replace."""
    _atomic_write_bytes(path, content.encode(encoding))


def _safe_rglob_md(root: Path) -> list[Path]:
    """Recursively collect .md files under *root*, skipping system/asset dirs and reserved names."""
    if not root or _is_windows_reserved_name(root.name):
        return []
    try:
        if not root.is_dir():
            return []
    except OSError:
        return []
    matched: list[Path] = []
    try:
        for dirpath_str, dirnames, filenames in os.walk(str(root), followlinks=False):
            dirnames[:] = [
                d
                for d in sorted(dirnames)
                if d not in _LITERATURE_SKIP_DIRS and not _is_windows_reserved_name(d)
            ]
            base = Path(dirpath_str)
            for fname in sorted(filenames):
                if _is_windows_reserved_name(fname):
                    continue
                if fname.lower().endswith(".md"):
                    matched.append(base / fname)
    except OSError:
        return sorted(matched)
    matched.sort()
    return matched


def _resolve_vault(start: Path | None = None) -> Path:
    """Resolve vault path: PAPERFORGE_VAULT env -> nearest ancestor with paperforge.json/.paperforge -> start/cwd."""
    env_vault = os.environ.get("PAPERFORGE_VAULT", "").strip()
    if env_vault:
        return Path(env_vault).expanduser().resolve()
    origin = Path(start).expanduser().resolve() if start is not None else Path.cwd().resolve()
    search = origin
    while True:
        if (search / "paperforge.json").exists():
            return search
        if search == search.parent:
            break
        search = search.parent
    search = origin
    while True:
        if (search / ".paperforge").is_dir():
            return search
        if search == search.parent:
            break
        search = search.parent
    return origin


def _load_vault_config(vault: Path) -> dict[str, str]:
    """Load vault directory configuration from ``paperforge.json`` (stdlib-only).

    Supports schema-v2 nested ``vault_config``, legacy flat keys, minimal v2
    ``.paperforge`` vaults without ``paperforge.json``, and ``PAPERFORGE_*``
    environment overrides.
    """
    vault_root = Path(vault).expanduser().resolve()
    cfg = dict(_VAULT_DEFAULTS)
    has_explicit_system_dir = False
    pf_json = vault_root / "paperforge.json"
    if pf_json.exists():
        try:
            raw = json.loads(pf_json.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            raw = {}
        if isinstance(raw, dict):
            nested = raw.get("vault_config")
            if isinstance(nested, dict):
                for key in _VAULT_DEFAULTS:
                    val = nested.get(key)
                    if isinstance(val, str) and val.strip():
                        cfg[key] = val.strip()
                        if key == "system_dir":
                            has_explicit_system_dir = True
            for key in _VAULT_DEFAULTS:
                val = raw.get(key)
                if isinstance(val, str) and val.strip():
                    cfg[key] = val.strip()
                    if key == "system_dir":
                        has_explicit_system_dir = True

    if not has_explicit_system_dir:
        if (vault_root / ".paperforge").exists():
            cfg["system_dir"] = ".paperforge"
        elif (vault_root / "System" / "PaperForge").exists():
            cfg["system_dir"] = "System"
        else:
            cfg["system_dir"] = ".paperforge"

    for key, env_name in _VAULT_ENV_OVERRIDES.items():
        env_val = os.environ.get(env_name, "").strip()
        if env_val:
            cfg[key] = env_val
    return cfg


def _paperforge_paths(vault: Path) -> dict[str, Path]:
    """Build PaperForge path inventory for /pf-deep (stdlib-only).

    Returns ``ocr``, ``literature``, ``paperforge``, and ``index`` paths.
    """
    vault_root = Path(vault).expanduser().resolve()
    cfg = _load_vault_config(vault_root)
    sys_rel = cfg.get("system_dir", ".paperforge").strip() or ".paperforge"
    sys_path = vault_root / sys_rel
    pf_root = sys_path if Path(sys_rel).name == ".paperforge" else sys_path / "PaperForge"
    resources = vault_root / cfg.get("resources_dir", "Resources")
    literature = resources / cfg.get("literature_dir", "Literature")
    return {
        "paperforge": pf_root,
        "ocr": pf_root / "ocr",
        "literature": literature,
        "index": pf_root / "indexes" / "formal-library.json",
    }


def _get_ocr_root(vault: Path) -> Path:
    """Get OCR root path dynamically from config."""
    return _paperforge_paths(vault)["ocr"]


def _read_frontmatter_bool(note_path: Path, key: str, default: bool = False) -> bool:
    """Read a boolean field from a formal note's YAML frontmatter."""
    if not note_path or not note_path.exists():
        return default
    try:
        text = note_path.read_text(encoding="utf-8")
    except OSError:
        return default
    match = re.search(
        rf"^{re.escape(key)}:\s*(?:[\"'])?(true|false)(?:[\"'])?\s*$",
        text,
        re.MULTILINE | re.IGNORECASE,
    )
    if not match:
        return default
    return match.group(1).lower() == "true"


def _sync_workspace_visual_assets(
    ocr_paper_dir: Path,
    workspace_dir: Path,
    zotero_key: str,
) -> list[str]:
    """Copy cropped figure/table JPGs from OCR assets into ``<workspace>/assets/<KEY>_*.jpg``."""
    assets_src = ocr_paper_dir / "assets"
    if not assets_src.exists() or not zotero_key:
        return []
    dst_dir = workspace_dir / "assets"
    materialized: list[str] = []
    for subdir in ("figures", "tables"):
        src_folder = assets_src / subdir
        if not src_folder.exists():
            continue
        for img_path in sorted(src_folder.glob("*.jpg")):
            target_name = f"{zotero_key}_{img_path.name}"
            dst_path = dst_dir / target_name
            try:
                src_st = img_path.stat()
                dst_st = dst_path.stat() if dst_path.exists() else None
            except OSError:
                src_st = None
                dst_st = None
            changed = (
                dst_st is None
                or src_st is None
                or src_st.st_size != dst_st.st_size
                or src_st.st_mtime_ns != dst_st.st_mtime_ns
            )
            if changed:
                dst_dir.mkdir(parents=True, exist_ok=True)
                shutil.copy2(str(img_path), str(dst_path))
            materialized.append(target_name)
    return materialized


def get_analyze_queue(vault: Path) -> list[dict]:
    """Scan formal literature notes for ``analyze: true`` entries (stdlib-only)."""
    paths = _paperforge_paths(vault)
    lit_root = paths.get("literature")
    if not lit_root or not lit_root.exists():
        return []

    results: list[dict] = []
    for note_file in _safe_rglob_md(lit_root):
        if note_file.name in ("fulltext.md", "deep-reading.md", "discussion.md"):
            continue
        try:
            text = note_file.read_text(encoding="utf-8")
        except OSError:
            continue

        analyze_match = re.search(
            r"^analyze:\s*(?:[\"'])?(true|false)(?:[\"'])?\s*$",
            text,
            re.MULTILINE | re.IGNORECASE,
        )
        if not analyze_match or analyze_match.group(1).lower() != "true":
            continue

        key_match = re.search(r'^zotero_key:\s*"?(.+?)"?\s*$', text, re.MULTILINE)
        zotero_key = key_match.group(1).strip() if key_match else ""

        domain_match = re.search(r'^domain:\s*"?(.+?)"?\s*$', text, re.MULTILINE)
        domain = domain_match.group(1).strip() if domain_match else ""

        title_match = re.search(r'^title:\s*"?(.+?)"?\s*$', text, re.MULTILINE)
        title = title_match.group(1).strip() if title_match else ""

        do_ocr_match = re.search(
            r"^do_ocr:\s*(?:[\"'])?(true|false)(?:[\"'])?\s*$",
            text,
            re.MULTILINE | re.IGNORECASE,
        )
        do_ocr = bool(do_ocr_match and do_ocr_match.group(1).lower() == "true")

        ocr_match = re.search(r'^ocr_status:\s*"?(.+?)"?\s*$', text, re.MULTILINE)
        ocr_status = ocr_match.group(1).strip() if ocr_match else "pending"

        dr_match = re.search(r'^deep_reading_status:\s*"?(.+?)"?\s*$', text, re.MULTILINE)
        dr_status = dr_match.group(1).strip() if dr_match else "pending"

        results.append(
            {
                "zotero_key": zotero_key,
                "domain": domain,
                "title": title,
                "analyze": True,
                "do_ocr": do_ocr,
                "ocr_status": ocr_status,
                "deep_reading_status": dr_status,
                "note_path": note_file,
            }
        )

    results.sort(key=lambda r: (r["domain"], r["zotero_key"]))
    return results


STUDY_HEADER = "## 🔍 精读"
FIGURE_SECTION_HEADER = "#### Figure-by-Figure 解析"
TABLE_SECTION_HEADER = "#### Table-by-Table 解析"

FIGURE_SUBHEADINGS = [
    "图像定位与核心问题",
    "方法与结果",
    "图表质量审查",
    "作者解释",
    "我的理解",
    "疑点 / 局限",
]

TABLE_SUBHEADINGS = [
    "这张表在回答什么问题",
    "关键字段 / 分组",
    "主要结果",
    "我的理解",
    "在全文中的作用",
    "疑点 / 局限",
]


@dataclass
class FigureEntry:
    number: str
    image_id: str
    title: str
    image_link: str
    page: int | None
    caption: str
    is_supplementary: bool
    additional_images: list[dict] = field(default_factory=list)


@dataclass
class TableEntry:
    number: str
    image_link: str
    page: int | None
    image_id: str = ""


def validate_extraction_completeness(
    figures: list[FigureEntry],
    tables: list[TableEntry],
    fulltext: str,
) -> list[str]:
    """Check if figure/table extraction is complete and flag issues.

    Returns a list of warning messages for the agent.
    """
    warnings: list[str] = []

    # Check for unmapped figures (number="?")
    unmapped_figures = [f for f in figures if f.number == "?"]
    if unmapped_figures:
        warnings.append(
            f"[!WARNING] {len(unmapped_figures)} 个 figure 未从 figure-map 解析到编号，"
            f"已标记为 '?'。Agent 需手动核对并补充真实编号（如 Fig 1, Fig 2...）。"
        )

    # Check for low figure count (Nature/Science papers typically have 4-8 figures)
    main_figures = [f for f in figures if not f.is_supplementary]
    if len(main_figures) < 2:
        warnings.append(
            f"[!WARNING] 仅提取到 {len(main_figures)} 个主图，数量异常偏低。"
            f"请检查 OCR 质量或手动从 PDF 补充缺失的 figure。"
        )

    # Check for tables that might have been missed
    # Look for table captions in fulltext that don't have corresponding images
    table_caption_pattern = re.compile(
        r"(?:Table|Extended Data Table|Supplementary Table)\s+(\d+)",
        re.IGNORECASE,
    )
    caption_numbers = set()
    for match in table_caption_pattern.finditer(fulltext):
        caption_numbers.add(match.group(1))

    extracted_numbers = {t.number for t in tables}
    missing_tables = caption_numbers - extracted_numbers
    if missing_tables:
        warnings.append(
            f"[!WARNING] 检测到 {len(missing_tables)} 个表格引用未匹配到图像："
            f"Table {', '.join(sorted(missing_tables))}。"
            f"Agent 需手动从 PDF 提取这些表格。"
        )

    return warnings


EVIDENCE_GUARDRAIL = (
    "**证据边界**：区分三层信息：`论文结果`、`作者解释`、`我的理解/推断`。"
    "不要把样本内观察直接写成普遍规律，不要把相关性写成因果，不要把未进入最终模型的指标写成已被稳定验证的联合诊断结论。"
)

REQUIRED_SECTIONS = [
    "**一句话总览**",
    "**证据边界**",
    "**Figure 导读**",
    "**主要发现**",
    "**较扎实**",
    "**仍存疑**",
]


def extract_figures_from_fulltext(fulltext: str, figure_map: dict | None = None) -> list[FigureEntry]:
    """Extract ALL image blocks from OCR fulltext markdown.

    Priority: use figure_map (from build_figure_map) if available for accurate
    numbering and captions. Fallback to raw OCR image blocks with '?' numbering.

    Returns all images with their page number and image basename.
    The agent reads fulltext to identify which are real figures and their numbers,
    then passes image basenames to ensure-scaffold via --figures.
    """
    figures: list[FigureEntry] = []
    pending_page: int | None = None
    pending_image: str | None = None

    page_pattern = re.compile(r"<!-- page (\d+) -->")
    image_pattern = re.compile(r"!\[\[(.+?)\]\]")

    # Build lookup from figure_map if available
    map_lookup: dict[str, dict] = {}
    if figure_map:
        for entry in figure_map.get("figures", []):
            map_lookup[entry.get("image_id", "")] = entry
        for entry in figure_map.get("supplementary_figures", []):
            map_lookup[entry.get("image_id", "")] = entry

    for raw_line in fulltext.splitlines():
        line = raw_line.strip()

        page_match = page_pattern.match(line)
        if page_match:
            pending_page = int(page_match.group(1))
            pending_image = None
            continue

        image_match = image_pattern.match(line)
        if image_match:
            pending_image = image_match.group(1)
            image_id = Path(pending_image).stem

            # Try figure_map first for accurate metadata
            mapped = map_lookup.get(image_id)
            if mapped:
                figures.append(
                    FigureEntry(
                        number=mapped.get("number", "?"),
                        image_id=image_id,
                        title=mapped.get("caption", "")[:80] + "..."
                        if len(mapped.get("caption", "")) > 80
                        else mapped.get("caption", "[Figure]"),
                        image_link=pending_image,
                        page=mapped.get("page", pending_page),
                        caption=mapped.get("caption", ""),
                        is_supplementary=mapped.get("type", "") == "supplementary_figure",
                        additional_images=mapped.get("additional_images", []),
                    )
                )
            else:
                figures.append(
                    FigureEntry(
                        number="?",
                        image_id=image_id,
                        title="[OCR图像块]",
                        image_link=pending_image,
                        page=pending_page,
                        caption="",
                        is_supplementary=False,
                    )
                )
            continue

    return figures


def build_figure_plan(
    figures: Iterable[FigureEntry],
    important_supplementary: set[str] | None = None,
) -> list[FigureEntry]:
    """Keep all main figures and only requested supplementary figures."""
    important_supplementary = important_supplementary or set()
    planned: list[FigureEntry] = []
    for figure in figures:
        if not figure.is_supplementary or figure.number in important_supplementary:
            planned.append(figure)
    return planned


T = TypeVar("T")

def select_entries_by_numbers(entries: Iterable[T], numbers: set[str], attr: str = "number") -> list[T]:
    """Select entries by their number field while preserving order."""
    if not numbers:
        return []
    selected: list[T] = []
    for entry in entries:
        if getattr(entry, attr) in numbers:
            selected.append(entry)
    return selected


def extract_tables_from_fulltext(fulltext: str, figure_map: dict | None = None) -> list[TableEntry]:
    """Extract OCR table blocks from fulltext markdown.

    Supports multiple naming conventions:
    - page_XXX_table_YYYY... (raw OCR)
    - extended_data_table_N... (extended data)
    - supplementary_table_N... (supplementary)

    Priority: use figure_map if available for accurate numbering.
    """
    tables: list[TableEntry] = []
    pending_page: int | None = None

    page_pattern = re.compile(r"<!-- page (\d+) -->")
    # Relaxed pattern: match any image path containing "table" in the filename
    table_pattern = re.compile(r"!\[\[(.*table[^\]]*\.\w+)\]\]", re.IGNORECASE)

    # Build lookup from figure_map if available
    map_lookup: dict[str, dict] = {}
    if figure_map:
        for entry in figure_map.get("tables", []):
            map_lookup[entry.get("image_id", "")] = entry
        for entry in figure_map.get("supplementary_tables", []):
            map_lookup[entry.get("image_id", "")] = entry

    for raw_line in fulltext.splitlines():
        line = raw_line.strip()
        if not line:
            continue

        page_match = page_pattern.match(line)
        if page_match:
            pending_page = int(page_match.group(1))
            continue

        table_match = table_pattern.match(line)
        if table_match:
            image_link = table_match.group(1)
            image_id = Path(image_link).stem

            # Try figure_map first
            mapped = map_lookup.get(image_id)
            if mapped:
                tables.append(
                    TableEntry(
                        number=mapped.get("number", str(len(tables) + 1)),
                        image_link=image_link,
                        page=mapped.get("page", pending_page),
                    )
                )
            else:
                # Fallback: cannot determine real table number from filename
                # The number in filename (e.g. 75 in page_024_table_75...) is an OCR internal ID, NOT the table number
                tables.append(TableEntry(number="?", image_link=image_link, page=pending_page))

    return tables


# ---------------------------------------------------------------------------
# Chart Type Detection: per-figure subfigure type scanning
# ---------------------------------------------------------------------------

CHART_TYPE_KEYWORDS: dict[str, list[str]] = {
    "条形图与误差棒": [
        "bar",
        "histogram",
        "column",
        "quantification",
        "quantitative",
        "relative expression",
        "mRNA expression",
        "protein level",
        "BMD",
        "BV/TV",
        "Tb.N",
        "Tb.Sp",
        "intensity",
        "score",
        "ratio",
        "percentage",
        "proportion",
        "fold change",
    ],
    "折线图与时间序列": [
        "curve",
        "time",
        "kinetics",
        "release",
        "cyclic",
        "stability",
        "degradation",
        "profile",
        "over time",
        "day",
        "week",
        "duration",
        "period",
        "cycle",
        "repeated",
    ],
    "热图与聚类图": [
        "heatmap",
        "heat map",
        "clustering",
        "cluster",
        "dendrogram",
        "hierarchical",
        "correlation matrix",
        "expression matrix",
    ],
    "火山图与曼哈顿图": [
        "volcano",
        "volcano plot",
        "manhattan",
        "-log10",
        "log2fc",
        "fold change",
        "differential",
        "DEG",
        "DEM",
        "upregulated",
        "downregulated",
    ],
    "免疫荧光定量图": [
        "immunofluorescence",
        "immunofluorescent",
        "confocal",
        "fluorescence",
        "staining",
        "3D reconstruction",
        "overlay",
        "DAPI",
        " Alexa ",
        "FITC",
        "TRITC",
        "Cy3",
        "Cy5",
        "SOX9",
        "COL2A1",
        "Piezo1",
        "positive cells",
        "mean intensity",
        "fluorescent",
    ],
    "组织学半定量图": [
        "H&E",
        "hematoxylin",
        "eosin",
        "Safranin",
        "Fast Green",
        "Masson",
        "trichrome",
        "histology",
        "histological",
        "tissue section",
        "slide",
        "stain",
        "morphology",
        "O'Driscoll",
        "ICRS",
        "Mankin",
        "OARSI",
        "Pineda",
    ],
    "桑基图与弦图": [
        "chord",
        "Sankey",
        "correlation network",
        "interaction network",
        "signaling network",
        "proximity",
        "correlation of metabolic",
        "Spearman",
        "Pearson correlation",
    ],
    "雷达图与漏斗图": [
        "radar",
        "funnel",
        "spider",
        "web chart",
        "polar",
    ],
    "GSEA富集图": [
        "GSEA",
        "MSEA",
        "enrichment",
        "enrichment plot",
        "enrichment score",
        "NES",
        "leading edge",
        "pathway enrichment",
        "metabolic set",
    ],
    "箱式图与小提琴图": [
        "box",
        "boxplot",
        "box plot",
        "violin",
        "whisker",
        "quartile",
        "median",
        "IQR",
        "outlier",
    ],
    "散点图与气泡图": [
        "scatter",
        "bubble",
        "dot plot",
        "correlation plot",
        "regression",
        "linear fit",
        "R²",
        "correlation coefficient",
    ],
    "Western Blot条带图": [
        "Western",
        "blot",
        "WB",
        "gel electrophoresis",
        "SDS-PAGE",
        "band",
        "molecular weight",
        "kDa",
    ],
    "显微照片与SEM图": [
        "SEM",
        "TEM",
        "microscopy",
        "micrograph",
        "morphology",
        "surface",
        "topography",
        "nanostructure",
        "porous",
        "FE-SEM",
        "scanning electron",
        "transmission electron",
    ],
    "降维图(PCA-tSNE-UMAP)": [
        "PCA",
        "t-SNE",
        "tSNE",
        "UMAP",
        "MDS",
        "dimensionality reduction",
        "principal component",
        "clustering plot",
        "embedding",
    ],
    "网络图与通路图": [
        "pathway",
        "network",
        "signaling pathway",
        "KEGG",
        "Reactome",
        "protein-protein interaction",
        "PPI",
        "regulatory network",
    ],
    "蛋白质结构图": [
        "protein structure",
        "crystallography",
        "NMR structure",
        "AlphaFold",
        "3D structure",
        "homology modeling",
        "docking",
    ],
    "森林图与Meta分析": [
        "forest plot",
        "meta-analysis",
        "meta analysis",
        "pooled effect",
        "heterogeneity",
        "I²",
        "Egger",
        "funnel plot",
    ],
    "ROC与PR曲线": [
        "ROC",
        "AUC",
        "receiver operating",
        "sensitivity",
        "specificity",
        "PR curve",
        "precision-recall",
        "diagnostic accuracy",
    ],
    "生存曲线": [
        "survival",
        "Kaplan-Meier",
        "KM curve",
        "log-rank",
        "hazard ratio",
        "HR",
        "OS",
        "PFS",
        "DFS",
        "mortality",
    ],
}


def detect_chart_types(caption: str) -> list[str]:
    """Detect which chart-reading guides are relevant for a figure caption.

    Returns a deduplicated list of chart type names (Chinese) that match
    keywords found in the caption. Matching is case-insensitive.
    """
    caption_lower = caption.lower()
    matched: list[str] = []
    for chart_type, keywords in CHART_TYPE_KEYWORDS.items():
        for kw in keywords:
            if kw.lower() in caption_lower:
                matched.append(chart_type)
                break  # one match per chart type is enough
    return matched


def build_chart_type_map(figure_map: dict) -> dict:
    """Build a per-figure chart-type reference map from figure-map.json.

    Output format:
    {
      "zotero_key": "...",
      "figures": [
        {
          "number": "1",
          "label": "Figure 1",
          "detected_chart_types": ["雷达图与漏斗图"],
          "recommended_guides": ["chart-reading/雷达图与漏斗图.md"]
        },
        ...
      ],
      "tables": [...]
    }
    """
    result: dict = {
        "zotero_key": figure_map.get("zotero_key", ""),
        "figures": [],
        "tables": [],
    }

    for fig in figure_map.get("figures", []):
        caption = fig.get("caption", "")
        types = detect_chart_types(caption)
        entry = {
            "number": fig.get("number", "?"),
            "label": fig.get("label", ""),
            "caption_preview": caption[:200] + "..." if len(caption) > 200 else caption,
            "detected_chart_types": types,
            "recommended_guides": [f"chart-reading/{t}.md" for t in types],
        }
        result["figures"].append(entry)

    for tbl in figure_map.get("tables", []):
        caption = tbl.get("caption", "")
        types = detect_chart_types(caption)
        entry = {
            "number": tbl.get("number", "?"),
            "label": tbl.get("label", ""),
            "caption_preview": caption[:200] + "..." if len(caption) > 200 else caption,
            "detected_chart_types": types,
            "recommended_guides": [f"chart-reading/{t}.md" for t in types],
        }
        result["tables"].append(entry)

    return result


CAPTION_PATTERNS = {
    "main_figure": re.compile(
        r"^(?:Figure|Fig\.?)\s*(\d+[a-zA-Z]?)(?:\s*[\.:|\-]?\s*)(.*?)$",
        re.IGNORECASE,
    ),
    "supplementary_figure": re.compile(
        r"^(?:Supplementary\s+(?:Figure|Fig\.?)\s*|Extended\s+Data\s+(?:Figure|Fig\.?)\s*|Suppl?\.?\s*(?:Figure|Fig\.?)\s*)(S?\d+[a-zA-Z]?)(?:\s*[\.:|\-]?\s*)(.*?)$",
        re.IGNORECASE,
    ),
    "main_table": re.compile(
        r"^(?:Table)\s*(\d+[a-zA-Z]?)(?:\s*[\.:|\-]?\s*)(.*?)$",
        re.IGNORECASE,
    ),
    "supplementary_table": re.compile(
        r"^(?:Supplementary\s+Table\s*|Suppl?\.?\s*Table\s*|Extended\s+Data\s+Table\s*)(S?\d+[a-zA-Z]?)(?:\s*[\.:|\-]?\s*)(.*?)$",
        re.IGNORECASE,
    ),
}


_CAPTION_LABEL_PATTERN = re.compile(r"^(?:Figure|Table)\s+Caption:\s*", re.IGNORECASE)


def _unwrap_render_callout(raw_line: str) -> str:
    """Normalise a rendered-fulltext line to its bare caption form.

    The render pipeline emits captions either as reader-figure cards
    (``> **Figure 2**`` header + ``> Figure 2: legend`` line) or as table
    caption callouts (``> **Table Caption:** Table 1: legend``), while raw
    provider fulltext uses the bare ``Figure 2: legend`` form.  Stripping the
    blockquote/bold/label decoration lets one set of caption patterns cover
    both shapes.
    """
    text = raw_line.strip()
    while text.startswith(">"):
        text = text[1:].strip()
    text = text.strip("*").strip()
    label_match = _CAPTION_LABEL_PATTERN.match(text)
    if label_match:
        text = text[label_match.end() :].strip().strip("*").strip()
    return text


def _render_card_legend(lines: list[str], header_idx: int) -> str:
    """Caption text of the reader-figure card whose header sits at ``header_idx``.

    ``_render_reader_figure_card`` emits the header line followed by the legend
    line, and the legend repeats the figure label that the caption patterns
    strip.
    """
    for probe in range(header_idx + 1, min(header_idx + 4, len(lines))):
        candidate = lines[probe].strip()
        if not candidate:
            continue
        if not candidate.startswith(">"):
            return ""
        legend = _unwrap_render_callout(candidate)
        for pattern in CAPTION_PATTERNS.values():
            match = pattern.match(legend)
            if match:
                return match.group(2).strip() if len(match.groups()) > 1 else ""
        return legend
    return ""


def build_figure_map(fulltext: str, zotero_key: str = "") -> dict:
    """Build a caption-driven inventory of figures and tables.

    Scans fulltext.md line-by-line, detects formal captions, and pairs each
    caption with the nearest image block within a window of adjacent pages.

    Handles both the rendered card/callout form written by ``write_render_outputs``
    and the bare ``Figure N: caption`` form used by legacy fulltext.
    """
    lines = fulltext.splitlines()
    page_pattern = re.compile(r"<!-- page (\d+) -->")
    image_pattern = re.compile(r"!\[\[(.+?)\]\]")

    # First pass: collect all images with their page and line index
    all_images: list[dict] = []
    current_page: int | None = None

    for idx, raw_line in enumerate(lines):
        line = raw_line.strip()
        if not line:
            continue

        page_match = page_pattern.match(line)
        if page_match:
            current_page = int(page_match.group(1))
            continue

        image_match = image_pattern.match(line)
        if image_match:
            all_images.append(
                {
                    "link": image_match.group(1),
                    "id": Path(image_match.group(1)).stem,
                    "line_idx": idx,
                    "page": current_page,
                }
            )

    # Second pass: match captions to nearest images
    entries: list[dict] = []
    current_page = None

    for idx, raw_line in enumerate(lines):
        line = _unwrap_render_callout(raw_line)
        if not line:
            continue

        page_match = page_pattern.match(line)
        if page_match:
            current_page = int(page_match.group(1))
            continue

        # Try each caption pattern
        for entry_type, pattern in CAPTION_PATTERNS.items():
            m = pattern.match(line)
            if not m:
                continue
            number = m.group(1)
            caption_text = m.group(2).strip() if len(m.groups()) > 1 else ""
            if not caption_text:
                # Rendered reader-figure cards carry the legend on the next line.
                caption_text = _render_card_legend(lines, idx)

            # Find nearest image within window of adjacent pages (current ± 2 pages)
            # Filter: figure captions → exclude table images; table captions → prefer table images
            best_image = None
            min_distance = float("inf")
            is_table_type = entry_type in ("main_table", "supplementary_table")

            for img in all_images:
                img_name_lower = img.get("link", "").lower()
                img_is_table = "table" in img_name_lower

                # Figure captions: skip images that are clearly table screenshots
                if not is_table_type and img_is_table:
                    continue

                if current_page is not None and img["page"] is not None:
                    page_diff = abs(img["page"] - current_page)
                    if page_diff <= 2:
                        distance = abs(img["line_idx"] - idx)
                        # Table captions: boost score for table images (+ priority)
                        score = distance - 100 if (is_table_type and img_is_table) else distance
                        if score < min_distance:
                            min_distance = score
                            best_image = img

            # Find additional images on the same page near the best image
            additional_images = []
            if best_image:
                for img in all_images:
                    if img is best_image:
                        continue
                    if img["page"] == best_image["page"]:
                        # Check if this image is adjacent to best_image (within reasonable line distance)
                        line_diff = abs(img["line_idx"] - best_image["line_idx"])
                        if line_diff <= 5:  # Within 5 lines
                            additional_images.append({"id": img["id"], "link": img["link"]})

            entries.append(
                {
                    "number": number,
                    "label": line.split(".")[0] if "." in line else line.split("|")[0].strip(),
                    "page": current_page,
                    "type": entry_type,
                    "caption": caption_text,
                    "image_link": best_image["link"] if best_image else None,
                    "image_id": best_image["id"] if best_image else None,
                    "additional_images": additional_images,
                }
            )
            break  # one caption per line

    # Deduplicate by (type, number) keeping first
    seen: set[tuple[str, str]] = set()
    deduped: list[dict] = []
    for e in entries:
        key = (e["type"], e["number"])
        if key not in seen:
            seen.add(key)
            deduped.append(e)

    return {
        "zotero_key": zotero_key,
        "generated_at": "",
        "figures": [e for e in deduped if e["type"] == "main_figure"],
        "tables": [e for e in deduped if e["type"] == "main_table"],
        "supplementary_figures": [e for e in deduped if e["type"] == "supplementary_figure"],
        "supplementary_tables": [e for e in deduped if e["type"] == "supplementary_table"],
    }


def find_note_by_zotero_key(workspace_root: Path, zotero_key: str) -> Path | None:
    """Resolve the formal literature note from the configured literature directory."""
    literature_root = _paperforge_paths(workspace_root)["literature"]
    if not literature_root.exists():
        return None

    frontmatter_pattern = re.compile(rf'^\s*zotero_key:\s*"?{re.escape(zotero_key)}"?\s*$', re.MULTILINE)
    for note_path in literature_root.rglob("*.md"):
        try:
            text = note_path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            text = note_path.read_text(encoding="utf-8", errors="ignore")
        if frontmatter_pattern.search(text):
            return note_path
    return None


def render_study_scaffold(figures: Iterable[FigureEntry], tables: Iterable[TableEntry] | None = None) -> str:
    """Render the Keshav three-pass deep-reading scaffold."""
    figure_list = list(figures)
    table_list = list(tables or [])

    # Build figure blocks using the standard renderer for consistency
    figure_blocks = [render_figure_block(fig) for fig in figure_list]
    figure_section = (
        "\n\n".join(figure_blocks) if figure_blocks else "##### Figure 待补充\n\n- 暂未从 OCR 中解析到可用主图。"
    )

    # Build table blocks using the standard renderer for consistency
    table_blocks = [render_table_block(table) for table in table_list]
    table_section = "\n\n".join(table_blocks) if table_blocks else "- 暂未从 OCR 中解析到需单独展开的表格。"

    # Build completeness check prompt
    figure_count = len(figure_list)
    table_count = len(table_list)
    completeness_prompt = (
        f"> [!warning] 图表完整性自查\n"
        f"> 以下内容由脚本自动提取，请人工核对是否完整：\n"
        f"> - **Figures**：提取到 {figure_count} 个图像块（含主图及补充材料图）\n"
        f"> - **Tables**：提取到 {table_count} 个表格块\n"
        f"> - **核对方法**：对照论文原文，检查是否所有 Figure / Table / Extended Data Figure / Supplementary Table 均已包含\n"
        f"> - **如有遗漏**：请在下方直接补充对应的 figure/table 解析块，格式与现有块保持一致"
    )

    return (
        f"{STUDY_HEADER}\n\n"
        f"{completeness_prompt}\n\n"
        f"{EVIDENCE_GUARDRAIL}\n\n"
        "### Pass 1: 概览\n\n"
        "**一句话总览**\n"
        "（待补充）\n\n"
        "**5 Cs 快速评估**\n"
        "- **Category**（类型）：\n"
        "- **Context**（上下文）：\n"
        "- **Correctness**（合理性初判）：\n"
        "- **Contributions**（贡献）：\n"
        "- **Clarity**（清晰度）：\n\n"
        "**Figure 导读**\n"
        "- 关键主图：\n"
        "- 证据转折点：\n"
        "- 需要重点展开的 supplementary：\n"
        "- 关键表格：\n\n"
        "### Pass 2: 精读还原\n\n"
        f"{FIGURE_SECTION_HEADER}\n\n"
        f"{figure_section}\n\n"
        f"{TABLE_SECTION_HEADER}\n\n"
        f"{table_section}\n\n"
        "#### 关键方法补课\n"
        "- 方法 1：\n"
        "- 方法 2：\n\n"
        "#### 主要发现与新意\n"
        "**主要发现**\n"
        "- 发现 1：\n"
        "- 发现 2：\n\n"
        "### Pass 3: 深度理解\n\n"
        "#### 假设挑战与隐藏缺陷\n"
        "- 隐含假设：\n"
        "- 如果放宽某个假设，结论还成立吗？\n"
        "- 缺少哪些关键引用？\n"
        "- 实验/分析技术的潜在问题：\n\n"
        "#### 哪些结论扎实，哪些仍存疑\n"
        "**较扎实**\n"
        "- \n\n"
        "**仍存疑**\n"
        "- \n\n"
        "#### Discussion 与 Conclusion 怎么读\n"
        "- 作者真正完成了什么：\n"
        "- 哪些地方有拔高：\n"
        "- 哪些地方是推测：\n\n"
        "#### 对我的启发\n"
        "- 研究设计上：\n"
        "- figure 组织上：\n"
        "- 方法组合上：\n"
        "- 未来工作想法：\n\n"
        "#### 遗留问题\n"
        "- \n"
    )


def _strip_key_prefix(stem: str, zotero_key: str = "") -> str:
    if zotero_key and stem.startswith(f"{zotero_key}_"):
        return stem[len(zotero_key) + 1 :]
    return re.sub(r"^[A-Z0-9]{6,}_", "", stem)


def _infer_note_key(note_path: Path, figure_map: dict | None = None) -> str:
    if figure_map and figure_map.get("zotero_key"):
        return str(figure_map["zotero_key"]).strip()
    m = re.match(r"^([A-Z0-9]{6,})\b", note_path.stem)
    if m:
        return m.group(1)
    try:
        head = note_path.read_text(encoding="utf-8")[:1024]
        fm = re.search(r'^zotero_key:\s*"?([A-Z0-9]{6,})"?', head, re.MULTILINE)
        if fm:
            return fm.group(1)
    except OSError:
        pass
    return ""


def _prefer_workspace_visual_link(
    image_link: str,
    zotero_key: str = "",
    workspace_dir: Path | None = None,
) -> str:
    """Prefer `<workspace>/assets/<KEY>_<obj>.jpg` when materialized on disk."""
    if not image_link or not zotero_key or workspace_dir is None:
        return image_link
    obj_stem = _strip_key_prefix(Path(image_link.strip()).stem, zotero_key)
    target_name = f"{zotero_key}_{obj_stem}.jpg"
    if (workspace_dir / "assets" / target_name).exists():
        return target_name
    return image_link


def _rewrite_entries_for_workspace(
    figures: list[FigureEntry],
    tables: list[TableEntry],
    zotero_key: str = "",
    workspace_dir: Path | None = None,
) -> None:
    if not zotero_key or workspace_dir is None:
        return
    for fig in figures:
        fig.image_link = _prefer_workspace_visual_link(fig.image_link, zotero_key, workspace_dir)
        for add_img in fig.additional_images:
            if isinstance(add_img, dict) and add_img.get("link"):
                add_img["link"] = _prefer_workspace_visual_link(str(add_img["link"]), zotero_key, workspace_dir)
    for tbl in tables:
        tbl.image_link = _prefer_workspace_visual_link(tbl.image_link, zotero_key, workspace_dir)


def _note_has_visual_embed(note_text: str, image_link: str) -> bool:
    """Accept exact embed or key-prefixed workspace JPG/asset variant matching the object stem."""
    if f"![[{image_link}]]" in note_text:
        return True
    obj_stem = _strip_key_prefix(Path(image_link.strip()).stem)
    if not obj_stem:
        return False
    stem_re = re.compile(rf"^(?:[A-Z0-9]{{6,}}_)?{re.escape(obj_stem)}(?:\.(?:jpg|jpeg|png|md))?$", re.IGNORECASE)
    for match in re.finditer(r"!\[\[([^\]|#]+)(?:\|[^\]]+)?\]\]", note_text):
        target_name = Path(match.group(1).strip()).name
        if stem_re.match(target_name):
            return True
    return False


def render_figure_block(figure: FigureEntry) -> str:
    lines = [
        f"> [!note]- Figure {figure.number}：{figure.title}",
        f"> ![[{figure.image_link}]]",
    ]
    for add_img in figure.additional_images:
        lines.append(f"> ![[{add_img['link']}]]")
    lines.append(">")
    for heading in FIGURE_SUBHEADINGS:
        lines.append(f"> **{heading}**")
        lines.append(">")
    return "\n".join(lines) + "\n\n"


def render_table_block(table: TableEntry) -> str:
    lines = [
        f"> [!note]- Table {table.number}",
        f"> ![[{table.image_link}]]",
        ">",
    ]
    for heading in TABLE_SUBHEADINGS:
        lines.append(f"> **{heading}**")
        lines.append(">")
    return "\n".join(lines) + "\n\n"


def validate_selected_blocks(
    note_text: str, figures: Iterable[FigureEntry], tables: Iterable[TableEntry] | None = None
) -> list[str]:
    """Return missing selected figure/table embeds that must be repaired before generation."""
    missing: list[str] = []
    for figure in figures:
        # Use prefix matching for heading to accommodate custom titles
        heading_prefix = f"> [!note]- Figure {figure.number}："
        has_heading = any(line.strip().startswith(heading_prefix) for line in note_text.splitlines())
        if not has_heading or not _note_has_visual_embed(note_text, figure.image_link):
            missing.append(f"Figure {figure.number}")

    for table in tables or []:
        heading_prefix = f"> [!note]- Table {table.number}"
        has_heading = any(line.strip().startswith(heading_prefix) for line in note_text.splitlines())
        if not has_heading or not _note_has_visual_embed(note_text, table.image_link):
            missing.append(f"Table {table.number}")

    return missing


def postprocess_pass2(note_text: str, figure_count: int) -> list[dict]:
    """Validate Pass 2 figure blocks in a written deep-reading note.

    Args:
        note_text: Full text of the formal note after AI wrote Pass 2.
        figure_count: Expected number of figures from the skeleton.

    Returns:
        List of error dicts with keys: type, severity, figure, line, message.
    """
    errors: list[dict] = []
    lines = note_text.splitlines()

    # --- Collect figure callout positions ---
    fig_pattern = re.compile(r'^>\s*\[!note\]-\s*Figure\s+(\d+)')
    figure_entries: list[tuple[int, int]] = []
    for i, line in enumerate(lines, 1):
        m = fig_pattern.match(line)
        if m:
            figure_entries.append((int(m.group(1)), i))

    # Check 1 — Order
    for j in range(1, len(figure_entries)):
        prev_num, prev_line = figure_entries[j - 1]
        curr_num, _curr_line = figure_entries[j]
        if curr_num <= prev_num:
            errors.append({
                "type": "order",
                "severity": "error",
                "figure": str(prev_num),
                "line": prev_line,
                "message": f"Figure {prev_num} appears before Figure {curr_num} (line {prev_line})",
            })

    # Check 5 — Duplicates
    seen: dict[int, list[int]] = {}
    for fig_num, line_num in figure_entries:
        seen.setdefault(fig_num, []).append(line_num)
    for fig_num, line_nums in seen.items():
        if len(line_nums) > 1:
            errors.append({
                "type": "duplicate",
                "severity": "error",
                "figure": str(fig_num),
                "line": line_nums[1],
                "message": f"Figure {fig_num} appears at lines {line_nums[0]} and {line_nums[1]}",
            })

    # Check 6 — Missing
    present_numbers = {fn for fn, _ in figure_entries}
    for fn in range(1, figure_count + 1):
        if fn not in present_numbers:
            errors.append({
                "type": "missing",
                "severity": "error",
                "figure": str(fn),
                "line": 0,
                "message": f"Figure {fn} is missing from the note",
            })

    # Check 7 — Extra
    for fn, ln in figure_entries:
        if fn > figure_count:
            errors.append({
                "type": "extra",
                "severity": "error",
                "figure": str(fn),
                "line": ln,
                "message": f"Figure {fn} not in skeleton (found at line {ln})",
            })

    # --- Build figure block ranges ---
    figure_ranges: list[tuple[int, int, int]] = []
    for idx, (fig_num, start_line) in enumerate(figure_entries):
        if idx + 1 < len(figure_entries):
            end_line = figure_entries[idx + 1][1]
        else:
            end_line = len(lines) + 1
        figure_ranges.append((fig_num, start_line, end_line))

    # Check 4 — Missing sub-headings
    subheading_set = set(FIGURE_SUBHEADINGS)
    for fig_num, start_line, end_line in figure_ranges:
        block_lines = lines[start_line - 1:end_line - 1]
        found_headings: set[str] = set()
        for ll in block_lines:
            stripped = ll.strip()
            for h in subheading_set:
                if stripped == f"> **{h}**":
                    found_headings.add(h)
        for h in FIGURE_SUBHEADINGS:
            if h not in found_headings:
                errors.append({
                    "type": "missing_subheading",
                    "severity": "error",
                    "figure": str(fig_num),
                    "line": start_line,
                    "message": f"Figure {fig_num}: sub-heading '{h}' not found",
                })

    # Check 3 — Empty blocks
    for fig_num, start_line, end_line in figure_ranges:
        block_lines = lines[start_line - 1:end_line - 1]
        sub_indices: list[int] = []
        for bi, ll in enumerate(block_lines):
            stripped = ll.strip()
            for h in FIGURE_SUBHEADINGS:
                if stripped == f"> **{h}**":
                    sub_indices.append(bi)
                    break
        for si in range(len(sub_indices) - 1):
            curr_idx = sub_indices[si]
            next_idx = sub_indices[si + 1]
            gap = block_lines[curr_idx + 1:next_idx]
            gap_content = [l for l in gap if l.strip() not in ("", ">")]
            if not gap_content:
                heading_line = block_lines[curr_idx]
                heading_text = heading_line.strip().replace("> **", "").replace("**", "")
                errors.append({
                    "type": "empty_block",
                    "severity": "warning",
                    "figure": str(fig_num),
                    "line": start_line + curr_idx,
                    "message": f"Figure {fig_num}: sub-heading '{heading_text}' has no content",
                })

    # Check 2 — Image bounds: detect stray ![[ outside callout blocks (allow PDF _ann_ crops)
    for i, line in enumerate(lines, 1):
        if "![" not in line or re.search(r"_ann_[A-Za-z0-9_.-]+", line):
            continue
        # A line that does not start with ">" cannot be inside a callout
        if not line.strip().startswith(">"):
            img_match = re.search(r'!\[\[([^\]]+)\]\]', line)
            img_ref = img_match.group(0) if img_match else "unknown"
            errors.append({
                "type": "image_bounds",
                "severity": "error",
                "line": i,
                "message": f"Stray image at line {i}: {img_ref}",
            })
            continue
        inside_callout = False
        for _fig_num, bl_start, bl_end in figure_ranges:
            if bl_start <= i < bl_end:
                inside_callout = True
                break
        if not inside_callout:
            img_match = re.search(r'!\[\[([^\]]+)\]\]', line)
            img_ref = img_match.group(0) if img_match else "unknown"
            errors.append({
                "type": "image_bounds",
                "severity": "error",
                "line": i,
                "message": f"Stray image at line {i}: {img_ref}",
            })

    return errors


def validate_callout_structure(note_text: str, figures: Iterable[FigureEntry]) -> list[str]:
    """Check that the note keeps the required small set of section markers."""
    missing: list[str] = []
    for marker in REQUIRED_SECTIONS:
        if marker not in note_text:
            missing.append(marker)

    for figure in figures:
        figure_heading_prefix = f"> [!note]- Figure {figure.number}："
        # Find the line that starts with this prefix
        figure_idx = -1
        for _i, line in enumerate(note_text.splitlines()):
            if line.strip().startswith(figure_heading_prefix):
                figure_idx = note_text.find(line)
                break
        if figure_idx != -1:
            # Find the next callout or heading after this figure block
            figure_block = note_text[figure_idx:]
            next_callout = figure_block.find("\n> [!note]-", 1)
            next_heading = figure_block.find("\n##### ", 1)
            next_section = figure_block.find("\n#### ", 1)
            end_positions = [p for p in [next_callout, next_heading, next_section] if p != -1]
            if end_positions:
                figure_block = figure_block[: min(end_positions)]
            required_local = [
                "**作者解释**",
                "**我的理解**",
                "**疑点 / 局限**",
            ]
            for marker in required_local:
                if marker not in figure_block:
                    missing.append(f"{figure_heading_prefix}::{marker}")

    return missing


def validate_callout_spacing(note_text: str) -> list[str]:
    """Check that consecutive callout blocks are separated by blank lines.

    In Obsidian, a callout block starts with `> [!type]` and continues as long
    as subsequent lines start with `>`. An empty line or a non-`>` line ends
    the block. If another `> [!type]` appears before the block is properly
    ended, Obsidian merges them into a single callout instead of rendering
    them as separate blocks.
    """
    issues: list[str] = []
    lines = note_text.splitlines()
    in_callout_block = False

    for idx, line in enumerate(lines):
        stripped = line.strip()
        is_callout_start = stripped.startswith("> [!")
        is_callout_continuation = stripped.startswith("> ") or stripped == ">"

        if is_callout_start:
            if in_callout_block:
                issues.append(
                    f"Line {idx + 1}: Callout '{stripped[:60]}...' appears inside "
                    f"an ongoing callout block without a blank line separator."
                )
            in_callout_block = True
        elif not is_callout_continuation and stripped:
            # Non-blank, non-callout line ends any callout block
            in_callout_block = False
        elif not stripped:
            # Blank line ends the callout block
            in_callout_block = False

    return issues


def validate_scaffold_residue(note_text: str) -> list[str]:
    """Check for leftover scaffold template text that should have been removed.

    After the subagent fills the note, certain auto-generated instructional
    callouts (e.g. "图表完整性自查") are no longer needed and should be
    deleted. Their presence indicates incomplete cleanup.
    """
    issues: list[str] = []
    residue_markers = [
        "图表完整性自查",
        "以下内容由脚本自动提取",
        "如有遗漏：请在下方直接补充",
    ]
    lines = note_text.splitlines()
    for idx, line in enumerate(lines):
        for marker in residue_markers:
            if marker in line:
                issues.append(
                    f"Line {idx + 1}: Scaffold residue detected: '{marker}'. "
                    "Remove this auto-generated instruction after verification."
                )
                break  # One issue per line is enough
    return issues


def validate_redundant_headings(note_text: str) -> list[str]:
    """Check for redundant heading + bold text pairs like:

    #### 遗留问题
    **遗留问题**

    The bold line duplicates the heading and should be removed.
    """
    issues: list[str] = []
    lines = note_text.splitlines()
    for idx in range(len(lines) - 1):
        current = lines[idx].strip()
        next_line = lines[idx + 1].strip()
        # Match #### Heading followed by **Heading**
        if current.startswith("#### ") and next_line.startswith("**") and next_line.endswith("**"):
            heading_text = current[5:].strip()
            bold_text = next_line[2:-2].strip()
            if heading_text == bold_text:
                issues.append(
                    f"Line {idx + 2}: Redundant bold text '{next_line}' "
                    f"duplicates heading '{current}'. Remove the bold line."
                )
    return issues


def validate_deep_note(
    note_text: str,
    figures: Iterable[FigureEntry],
    tables: Iterable[TableEntry] | None = None,
) -> list[str]:
    """Run the full structural validation for a generated deep-reading note."""
    issues: list[str] = []

    if STUDY_HEADER not in note_text:
        issues.append(STUDY_HEADER)
    if FIGURE_SECTION_HEADER not in note_text:
        issues.append(FIGURE_SECTION_HEADER)
    if TABLE_SECTION_HEADER not in note_text:
        issues.append(TABLE_SECTION_HEADER)

    issues.extend(validate_selected_blocks(note_text, figures, tables))
    issues.extend(validate_callout_structure(note_text, figures))
    issues.extend(validate_callout_spacing(note_text))

    issues.extend(validate_scaffold_residue(note_text))
    issues.extend(validate_redundant_headings(note_text))

    required_headings = [
        "### Pass 1: 概览",
        "### Pass 2: 精读还原",
        "### Pass 3: 深度理解",
        "#### Figure-by-Figure 解析",
        "#### Table-by-Table 解析",
        "#### 关键方法补课",
        "#### 主要发现与新意",
        "#### 假设挑战与隐藏缺陷",
        "#### 哪些结论扎实，哪些仍存疑",
        "#### Discussion 与 Conclusion 怎么读",
        "#### 对我的启发",
        "#### 遗留问题",
    ]
    for heading in required_headings:
        if heading not in note_text:
            issues.append(heading)

    return issues


def _ensure_section_with_blocks(note_text: str, header: str, blocks: list[str]) -> str:
    if not blocks:
        return note_text

    updated = note_text
    if header not in updated:
        updated = updated.rstrip() + f"\n\n{header}\n\n"

    for block in blocks:
        heading = block.splitlines()[0]
        if heading not in updated:
            insertion_point = updated.find(header)
            if insertion_point == -1:
                updated = updated.rstrip() + f"\n\n{header}\n\n{block}\n"
            else:
                header_end = updated.find("\n", insertion_point)
                if header_end == -1:
                    header_end = len(updated)
                insert_at = header_end + 1
                updated = updated[:insert_at] + "\n" + block + "\n\n" + updated[insert_at:]

    return updated


def ensure_study_section(
    note_text: str, figures: Iterable[FigureEntry], tables: Iterable[TableEntry] | None = None
) -> str:
    """Append the study scaffold if it does not yet exist."""
    figure_list = list(figures)
    table_list = list(tables or [])
    if STUDY_HEADER in note_text:
        updated = _ensure_section_with_blocks(
            note_text, FIGURE_SECTION_HEADER, [render_figure_block(fig) for fig in figure_list]
        )
        updated = _ensure_section_with_blocks(
            updated, TABLE_SECTION_HEADER, [render_table_block(table) for table in table_list]
        )
        return updated

    stripped = note_text.rstrip()
    scaffold = render_study_scaffold(figure_list, table_list)
    if stripped:
        return f"{stripped}\n\n{scaffold}\n"
    return f"{scaffold}\n"


def _read_json(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError):
        return {}


def prepare_deep_reading(vault: Path, zotero_key: str, force: bool = False) -> dict:
    """Automate all mechanical pre-reading steps for /pf-deep.

    Returns a dict with:
      - status: "ok" | "error"
      - message: human-readable summary
      - formal_note: path to the formal literature note
      - fulltext_md: path to OCR fulltext
      - figure_map: path to figure-map.json
      - chart_type_map: path to chart-type-map.json
      - figures: list of extracted figures
      - tables: list of extracted tables
      - chart_recommendations: list of recommended chart-reading guides
    """
    result: dict = {
        "status": "error",
        "message": "",
        "zotero_key": zotero_key,
        "formal_note": None,
        "fulltext_md": None,
        "figure_map": None,
        "chart_type_map": None,
        "figures": [],
        "tables": [],
        "chart_recommendations": [],
    }

    safe_key = _validate_zotero_key(zotero_key)
    if safe_key is None:
        result["message"] = f"[ERROR] Invalid zotero_key {zotero_key!r}: path separators and traversal tokens are forbidden."
        return result
    zotero_key = safe_key
    result["zotero_key"] = zotero_key

    paths = _paperforge_paths(vault)
    literature_root = paths["literature"]
    ocr_root = paths["ocr"]

    # 1. Look up from canonical index (fast, no file scanning)
    domain: str | None = None
    title: str = ""
    index = _read_json(paths["index"])
    if index:
        items = index.get("items") if isinstance(index, dict) else index
        if isinstance(items, dict):
            items = list(items.values())
        if isinstance(items, list):
            for entry in items:
                if not isinstance(entry, dict):
                    continue
                if entry.get("zotero_key") == zotero_key:
                    domain = entry.get("domain")
                    title = entry.get("title", "")
                    note_hint = entry.get("note_path")
                    if isinstance(note_hint, str) and note_hint:
                        note_path = Path(note_hint)
                        if not note_path.is_absolute():
                            note_path = vault / note_path
                        note_analyze = _read_frontmatter_bool(note_path, "analyze")
                    else:
                        note_analyze = False
                    if not entry.get("analyze") and not note_analyze:
                        result["message"] = (
                            f"[ERROR] analyze=False for {zotero_key}. "
                            "Set analyze: true in formal note frontmatter first."
                        )
                        return result
                    if entry.get("deep_reading_status") == "done" and not force:
                        result["message"] = (
                            "[WARN] deep_reading_status already 'done'. Use --force to re-run."
                        )
                        return result
                    break

    # 2. Fallback: search formal notes by zotero_key pattern
    if domain is None:
        if literature_root.exists():
            for candidate in _safe_rglob_md(literature_root):
                if candidate.name in ("fulltext.md", "deep-reading.md", "discussion.md"):
                    continue
                try:
                    text = candidate.read_text(encoding="utf-8")
                    key_match = re.search(rf'^zotero_key:\s*"?{re.escape(zotero_key)}"?', text, re.MULTILINE)
                    if key_match:
                        domain_match = re.search(r'^domain:\s*"?(.+?)"?\s*$', text, re.MULTILINE)
                        domain = domain_match.group(1).strip() if domain_match else candidate.parent.name
                        if not _read_frontmatter_bool(candidate, "analyze"):
                            result["message"] = (
                                f"[ERROR] analyze=False for {zotero_key} in {candidate}. "
                                "Set analyze: true first."
                            )
                            return result
                        break
                except Exception:
                    continue

    if domain is None:
        result["message"] = f"[ERROR] Paper not found for zotero_key={zotero_key}. Run paperforge sync first."
        return result

    # 3. Find formal note by domain + key
    formal_note: Path | None = None
    if literature_root.exists() and domain:
        domain_dir = literature_root / domain
        if domain_dir.exists():
            for candidate in domain_dir.glob("*.md"):
                if candidate.name == f"{zotero_key}.md" or candidate.name.startswith(f"{zotero_key} -"):
                    formal_note = candidate
                    break
            if formal_note is None:
                for candidate in domain_dir.glob("*.md"):
                    try:
                        text = candidate.read_text(encoding="utf-8")
                        if re.search(rf'^zotero_key:\s*"?{re.escape(zotero_key)}"?', text, re.MULTILINE):
                            formal_note = candidate
                            break
                    except Exception:
                        continue

    if formal_note is None:
        for candidate in _safe_rglob_md(literature_root):
            try:
                text = candidate.read_text(encoding="utf-8")
                if re.search(rf'^zotero_key:\s*"?{re.escape(zotero_key)}"?', text, re.MULTILINE):
                    formal_note = candidate
                    break
            except Exception:
                continue

    if formal_note is None:
        result["message"] = f"[ERROR] Formal note not found for {zotero_key}. Run paperforge sync first."
        return result

    result["formal_note"] = str(formal_note)

    # 4. Check OCR / fulltext availability (strictly contained under ocr_root)
    ocr_root_resolved = ocr_root.resolve()
    ocr_dir = (ocr_root / zotero_key).resolve()
    try:
        ocr_dir.relative_to(ocr_root_resolved)
    except ValueError:
        result["message"] = f"[ERROR] Resolved OCR directory escapes ocr_root for zotero_key={zotero_key!r}."
        return result
    fulltext_md = ocr_dir / "fulltext.md"
    meta_path = ocr_dir / "meta.json"

    if not fulltext_md.exists():
        result["message"] = f"[ERROR] OCR fulltext not found: {fulltext_md}. Run paperforge ocr first."
        return result

    ocr_status = "pending"
    if meta_path.exists():
        meta = _read_json(meta_path)
        ocr_status = str(meta.get("ocr_status", "pending")).strip().lower()

    if ocr_status not in ("done", "done_degraded"):
        result["message"] = f"[ERROR] OCR status='{ocr_status}', not 'done'. Wait for OCR or check meta.json."
        return result

    result["fulltext_md"] = str(fulltext_md)

    # Save original note content and JSON artifact snapshots for safe non-destructive rollback
    original_note_text = formal_note.read_text(encoding="utf-8")
    figure_map_path = ocr_dir / "figure-map.json"
    chart_type_map_path = ocr_dir / "chart-type-map.json"
    original_snapshots: dict[Path, bytes | None] = {}
    for target in (figure_map_path, chart_type_map_path):
        original_snapshots[target] = target.read_bytes() if target.exists() else None

    # Track files written during this attempt for rollback
    written_paths: list[Path] = []
    note_written = False

    try:
        # 6. Run figure-map
        fulltext_text = fulltext_md.read_text(encoding="utf-8")
        figure_map = build_figure_map(fulltext_text, zotero_key=zotero_key)
        figure_map["generated_at"] = (
            __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()
        )
        _atomic_write_text(figure_map_path, json.dumps(figure_map, ensure_ascii=False, indent=2))
        written_paths.append(figure_map_path)
        result["figure_map"] = str(figure_map_path)

        # 7. Run chart-type-scan
        chart_type_result = build_chart_type_map(figure_map)
        _atomic_write_text(chart_type_map_path, json.dumps(chart_type_result, ensure_ascii=False, indent=2))
        written_paths.append(chart_type_map_path)
        result["chart_type_map"] = str(chart_type_map_path)

        # Collect recommendations
        all_guides: set[str] = set()
        for fig in chart_type_result.get("figures", []):
            for guide in fig.get("recommended_guides", []):
                all_guides.add(guide)
        for tbl in chart_type_result.get("tables", []):
            for guide in tbl.get("recommended_guides", []):
                all_guides.add(guide)
        result["chart_recommendations"] = sorted(all_guides)

        # 8. Sync workspace visual assets & run ensure-scaffold
        with contextlib.suppress(Exception):
            _sync_workspace_visual_assets(ocr_dir, formal_note.parent, zotero_key)

        figure_candidates = extract_figures_from_fulltext(fulltext_text, figure_map)
        table_candidates = extract_tables_from_fulltext(fulltext_text, figure_map)
        _rewrite_entries_for_workspace(figure_candidates, table_candidates, zotero_key, formal_note.parent)
        planned_figures = build_figure_plan(figure_candidates)
        planned_tables = table_candidates  # Include all tables by default

        note_text = formal_note.read_text(encoding="utf-8")
        updated = ensure_study_section(note_text, planned_figures, planned_tables)
        _atomic_write_text(formal_note, updated)
        note_written = True

        skeleton_errors = validate_callout_structure(updated, planned_figures)
        if skeleton_errors:
            logger.warning("Skeleton validation found %d issues: %s", len(skeleton_errors), "; ".join(skeleton_errors[:3]))

        result["figures"] = [
            {"number": f.number, "image_id": f.image_id, "page": f.page, "title": f.title} for f in planned_figures
        ]
        result["tables"] = [{"number": t.number, "page": t.page, "image_link": t.image_link} for t in planned_tables]

        result["status"] = "ok"
        result["message"] = (
            f"[OK] Prepared {zotero_key}\n"
            f"  Formal note: {formal_note}\n"
            f"  Fulltext: {fulltext_md}\n"
            f"  Figures: {len(planned_figures)} | Tables: {len(planned_tables)}\n"
            f"  Chart guides: {len(all_guides)} recommended"
        )
        return result

    except Exception as exc:
        # Safe non-destructive rollback: restore pre-existing snapshots, only unlink newly created files
        for path in written_paths:
            prev = original_snapshots.get(path)
            if prev is None:
                with contextlib.suppress(OSError):
                    if path.exists():
                        path.unlink()
            else:
                with contextlib.suppress(OSError):
                    _atomic_write_bytes(path, prev)
        if note_written:
            with contextlib.suppress(OSError):
                _atomic_write_text(formal_note, original_note_text)
        result["message"] = f"[ERROR] Prepare failed for {zotero_key}: {exc}. Rolled back changes."
        return result


def scan_deep_reading_queue(vault: Path) -> list[dict]:
    """Scan canonical index for analyze=true + deep_reading_status!=done entries.

    Thin wrapper around get_analyze_queue() in _utils.py.
    """
    all_records = get_analyze_queue(vault)
    # Filter: only records that still need deep reading
    queue = [r for r in all_records if r["deep_reading_status"] != "done"]
    # Sort: OCR completed first, then by domain, then by key
    queue.sort(
        key=lambda row: (
            0 if row["ocr_status"] in ("done", "done_degraded") else 1,
            row["domain"],
            row["zotero_key"],
        )
    )
    return queue


# Fix Windows console encoding for Unicode output
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except AttributeError:
        # Python < 3.7 fallback
        import codecs

        sys.stdout = codecs.getwriter("utf-8")(sys.stdout.buffer)


def main() -> int:
    parser = argparse.ArgumentParser(description="Helpers for /pf-deep note scaffolding")
    subparsers = parser.add_subparsers(dest="command", required=True)

    figure_parser = subparsers.add_parser("figure-index", help="Extract figures from fulltext markdown")
    figure_parser.add_argument("fulltext", type=Path)

    scaffold_parser = subparsers.add_parser("ensure-scaffold", help="Append a deep-reading scaffold to a note")
    scaffold_parser.add_argument("note", type=Path)
    scaffold_parser.add_argument(
        "--fulltext", type=Path, help="Optional fulltext markdown used to build figure headings"
    )
    scaffold_parser.add_argument("--figures", help="Comma-separated selected figure numbers to insert")
    scaffold_parser.add_argument("--tables", help="Comma-separated selected table numbers to insert")

    validate_parser = subparsers.add_parser(
        "validate-selected", help="Validate selected figure/table embeds are present in the note"
    )
    validate_parser.add_argument("note", type=Path)
    validate_parser.add_argument(
        "--fulltext", type=Path, required=True, help="OCR fulltext markdown used to resolve figure/table embeds"
    )
    validate_parser.add_argument("--figures", help="Comma-separated selected figure numbers to validate")
    validate_parser.add_argument("--tables", help="Comma-separated selected table numbers to validate")

    full_validate_parser = subparsers.add_parser(
        "validate-note", help="Run the full structural validation for a deep-reading note"
    )
    full_validate_parser.add_argument("note", type=Path)
    full_validate_parser.add_argument(
        "--fulltext", type=Path, required=True, help="OCR fulltext markdown used to resolve figure/table embeds"
    )
    full_validate_parser.add_argument("--figures", help="Comma-separated selected figure numbers to validate")
    full_validate_parser.add_argument("--tables", help="Comma-separated selected table numbers to validate")

    queue_parser = subparsers.add_parser("queue", help="List papers awaiting deep reading from canonical index")
    queue_parser.add_argument("--vault", type=Path, default=None, help="Path to the vault root (auto-detected if omitted)")
    queue_parser.add_argument("--format", choices=["json", "table"], default="json", help="Output format")

    prepare_parser = subparsers.add_parser("prepare", help="Auto-detect and prepare a paper for deep reading")
    prepare_parser.add_argument("--vault", type=Path, default=None, help="Path to the vault root (auto-detected if omitted)")
    prepare_parser.add_argument("--key", required=True, help="Zotero key")
    prepare_parser.add_argument("--force", action="store_true", help="Re-run even if deep_reading_status=done")
    prepare_parser.add_argument("--format", choices=["json", "table"], default="json", help="Output format")

    map_parser = subparsers.add_parser("figure-map", help="Build caption-driven figure/table map from OCR fulltext")
    map_parser.add_argument("fulltext", type=Path, help="OCR fulltext markdown path")
    map_parser.add_argument("--key", default="", help="Zotero key for output metadata")
    map_parser.add_argument("--out", type=Path, help="Optional output JSON path (default: stdout)")

    chart_type_parser = subparsers.add_parser(
        "chart-type-scan", help="Scan figure captions for chart types and recommend chart-reading guides"
    )
    chart_type_parser.add_argument(
        "figure_map", type=Path, help="Path to figure-map.json generated by figure-map command"
    )
    chart_type_parser.add_argument("--out", type=Path, help="Optional output JSON path (default: stdout)")

    pp_parser = subparsers.add_parser("postprocess-pass2", help="Validate Pass 2 figure blocks after AI writing")
    pp_parser.add_argument("note", type=Path, help="Path to the formal note")
    pp_parser.add_argument("--figures", type=int, required=True, help="Expected number of figures")
    pp_parser.add_argument("--format", choices=["json", "text"], default="text", help="Output format")

    args = parser.parse_args()

    if args.command in ("prepare", "queue"):
        if args.vault is None:
            args.vault = _resolve_vault(Path.cwd())

    if args.command == "prepare":
        result = prepare_deep_reading(args.vault, args.key, force=args.force)
        if args.format == "json":
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(result.get("message", "Unknown result"))
        return 0 if result["status"] == "ok" else 1

    if args.command == "postprocess-pass2":
        note_text = args.note.read_text(encoding="utf-8")
        errors = postprocess_pass2(note_text, args.figures)
        if args.format == "json":
            print(json.dumps(errors, ensure_ascii=False, indent=2))
        else:
            if not errors:
                print("OK: Pass 2 structure is clean")
            else:
                print(f"Found {len(errors)} issues:")
                for e in errors:
                    print(f"  [{e['severity']}] {e['message']}")
        return 1 if errors else 0

    if args.command == "figure-index":
        fulltext = args.fulltext.read_text(encoding="utf-8")
        for figure in extract_figures_from_fulltext(fulltext):
            print(
                f"Figure {figure.number}\tid={figure.image_id}\tpage={figure.page}\timage={figure.image_link}\ttitle={figure.title}"
            )
        return 0

    if args.command == "ensure-scaffold":
        note_text = args.note.read_text(encoding="utf-8")
        figures: list[FigureEntry] = []
        tables: list[TableEntry] = []
        if args.fulltext:
            fulltext = args.fulltext.read_text(encoding="utf-8")
            # Auto-load figure-map.json from same directory as fulltext if available
            figure_map = None
            figure_map_path = args.fulltext.parent / "figure-map.json"
            if figure_map_path.exists():
                with contextlib.suppress(json.JSONDecodeError, UnicodeDecodeError):
                    figure_map = json.loads(figure_map_path.read_text(encoding="utf-8"))
            figure_candidates = extract_figures_from_fulltext(fulltext, figure_map)
            table_candidates = extract_tables_from_fulltext(fulltext, figure_map)
            _rewrite_entries_for_workspace(
                figure_candidates,
                table_candidates,
                _infer_note_key(args.note, figure_map),
                args.note.parent,
            )
            selected_figures = {part.strip() for part in (args.figures or "").split(",") if part.strip()}
            selected_tables = {part.strip() for part in (args.tables or "").split(",") if part.strip()}
            figures = (
                select_entries_by_numbers(figure_candidates, selected_figures, attr="image_id")
                if selected_figures
                else build_figure_plan(figure_candidates)
            )
            tables = select_entries_by_numbers(table_candidates, selected_tables) if selected_tables else []
        updated = ensure_study_section(note_text, figures, tables)
        _atomic_write_text(args.note, updated)
        return 0

    if args.command == "validate-selected":
        note_text = args.note.read_text(encoding="utf-8")
        fulltext = args.fulltext.read_text(encoding="utf-8")
        figure_map = None
        figure_map_path = args.fulltext.parent / "figure-map.json"
        if figure_map_path.exists():
            with contextlib.suppress(json.JSONDecodeError, UnicodeDecodeError):
                figure_map = json.loads(figure_map_path.read_text(encoding="utf-8"))
        figure_candidates = extract_figures_from_fulltext(fulltext, figure_map)
        table_candidates = extract_tables_from_fulltext(fulltext, figure_map)
        _rewrite_entries_for_workspace(
            figure_candidates,
            table_candidates,
            _infer_note_key(args.note, figure_map),
            args.note.parent,
        )
        selected_figures = {part.strip() for part in (args.figures or "").split(",") if part.strip()}
        selected_tables = {part.strip() for part in (args.tables or "").split(",") if part.strip()}
        figures = (
            select_entries_by_numbers(figure_candidates, selected_figures, attr="image_id") if selected_figures else []
        )
        tables = select_entries_by_numbers(table_candidates, selected_tables) if selected_tables else []
        missing = validate_selected_blocks(note_text, figures, tables)
        if missing:
            for item in missing:
                print(item)
            return 1
        print("OK")
        return 0

    if args.command == "validate-note":
        note_text = args.note.read_text(encoding="utf-8")
        fulltext = args.fulltext.read_text(encoding="utf-8")
        # Auto-load figure-map.json from same directory as fulltext if available
        figure_map = None
        figure_map_path = args.fulltext.parent / "figure-map.json"
        if figure_map_path.exists():
            with contextlib.suppress(json.JSONDecodeError, UnicodeDecodeError):
                figure_map = json.loads(figure_map_path.read_text(encoding="utf-8"))
        figure_candidates = extract_figures_from_fulltext(fulltext, figure_map)
        table_candidates = extract_tables_from_fulltext(fulltext, figure_map)
        _rewrite_entries_for_workspace(
            figure_candidates,
            table_candidates,
            _infer_note_key(args.note, figure_map),
            args.note.parent,
        )
        selected_figures = {part.strip() for part in (args.figures or "").split(",") if part.strip()}
        selected_tables = {part.strip() for part in (args.tables or "").split(",") if part.strip()}
        figures = (
            select_entries_by_numbers(figure_candidates, selected_figures, attr="image_id")
            if selected_figures
            else build_figure_plan(figure_candidates)
        )
        tables = select_entries_by_numbers(table_candidates, selected_tables) if selected_tables else []
        issues = validate_deep_note(note_text, figures, tables)
        if issues:
            for item in issues:
                print(item)
            return 1
        print("OK")
        return 0

    if args.command == "queue":
        queue = scan_deep_reading_queue(args.vault)
        if args.format == "json":
            # Convert Path objects to strings for JSON serialization
            serializable = []
            for row in queue:
                r = dict(row)
                if hasattr(r.get("note_path"), "__fspath__"):
                    r["note_path"] = str(r["note_path"])
                serializable.append(r)
            print(json.dumps(serializable, ensure_ascii=False, indent=2))
        else:
            ready = [row for row in queue if row["ocr_status"] in ("done", "done_degraded")]
            blocked = [row for row in queue if row["ocr_status"] not in ("done", "done_degraded")]
            print(f"# 待精读队列 ({len(queue)} 篇)")
            print()
            if ready:
                print(f"## 就绪 ({len(ready)} 篇) — OCR 完成")
                print()
                for row in ready:
                    print(f"- `{row['zotero_key']}` | {row['domain']} | {row['title']}")
                print()
            if blocked:
                print(f"## 阻塞 ({len(blocked)} 篇) — 等待 OCR")
                print()
                for row in blocked:
                    print(f"- `{row['zotero_key']}` | {row['domain']} | {row['title']} | OCR: {row['ocr_status']}")
                print()
            if not ready and not blocked:
                print("暂无待精读论文。")
        return 0

    if args.command == "figure-map":
        fulltext = args.fulltext.read_text(encoding="utf-8")
        result = build_figure_map(fulltext, zotero_key=args.key)
        result["generated_at"] = __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()
        if args.out:
            _atomic_write_text(args.out, json.dumps(result, ensure_ascii=False, indent=2))
            print(f"figure-map: wrote {args.out}")
        else:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    if args.command == "chart-type-scan":
        figure_map = _read_json(args.figure_map)
        if not figure_map:
            print("ERROR: Could not read figure-map.json or file is empty", file=__import__("sys").stderr)
            return 1
        result = build_chart_type_map(figure_map)
        if args.out:
            _atomic_write_text(args.out, json.dumps(result, ensure_ascii=False, indent=2))
            print(f"chart-type-scan: wrote {args.out}")
        else:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
