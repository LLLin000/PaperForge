import { App } from "obsidian";
import { LAYER_PRIORITY } from "../uikit/layer-stack";
import { PaperForgeModal, type ModalLayerStackLike } from "./modals";

export type QuickGuideTabId =
  | "hub"
  | "reader"
  | "ocr"
  | "ai"
  | "faq"
  | "features"
  | "start"
  | "troubleshoot"
  | "fetch";

export interface QuickGuideModalOptions {
  /** Initial active slide. Defaults to `"hub"`. Legacy ids map cleanly. */
  initialTab?: QuickGuideTabId;
  /** Current plugin version used when persisting `"本次版本不再提示"`. */
  version?: string;
  /** Whether `"本次版本不再提示"` starts checked. */
  dismissedForVersion?: boolean;
  /** Optional callback when user toggles `"本次版本不再提示"`. */
  onDismissVersionChange?: (dismissed: boolean, version: string) => void;
  /** Callback invoked when user clicks inline `"配置 OCR 令牌"`. */
  onOpenQuickKey?: () => void;
  /** Callback invoked when user clicks inline `"前往 Zotero 设置"`. */
  onOpenSettingsTab?: (tabId: string) => void;
  /** Callback invoked when user clicks `"反馈问题"`. */
  onOpenFeedback?: () => void;
  /** Optional callback when user finishes the guide with `"开始使用"`. */
  onAcknowledge?: (opts: {
    dismissedForVersion: boolean;
    version: string;
  }) => void;
}

type CanonicalSlideId = "hub" | "reader" | "ocr" | "ai" | "faq";

interface SlideDef {
  id: CanonicalSlideId;
  label: string;
}

const SLIDES: readonly SlideDef[] = [
  { id: "hub", label: "文献中心" },
  { id: "reader", label: "精读与翻译" },
  { id: "ocr", label: "OCR 与检索" },
  { id: "ai", label: "AI 助手" },
  { id: "faq", label: "常见问题" },
];

const SVG_NS = "http://www.w3.org/2000/svg";

function normalizeSlide(tab?: QuickGuideTabId): CanonicalSlideId {
  if (tab === "reader") return "reader";
  if (tab === "ocr") return "ocr";
  if (tab === "ai") return "ai";
  if (tab === "faq" || tab === "troubleshoot" || tab === "fetch") return "faq";
  return "hub";
}

function svgEl(
  tag: string,
  attrs: Record<string, string | number>,
  text?: string
): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

function buildHubIllustration(): SVGSVGElement {
  const svg = svgEl("svg", {
    class: "pf-guide-svg",
    viewBox: "0 0 640 320",
    role: "img",
    "aria-label": "文献中心与 Zotero 同步界面示意图",
  }) as SVGSVGElement;

  // Window frame
  svg.appendChild(
    svgEl("rect", {
      x: 16,
      y: 16,
      width: 608,
      height: 288,
      rx: 10,
      fill: "var(--background-primary)",
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1.5,
    })
  );
  // Top window bar
  svg.appendChild(
    svgEl("rect", {
      x: 16,
      y: 16,
      width: 608,
      height: 36,
      rx: 10,
      fill: "var(--background-secondary)",
    })
  );
  svg.appendChild(
    svgEl("line", {
      x1: 16,
      y1: 52,
      x2: 624,
      y2: 52,
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1,
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 36,
        y: 39,
        fill: "var(--text-normal)",
        "font-size": 13,
        "font-weight": 600,
      },
      "Literature Hub"
    )
  );
  svg.appendChild(
    svgEl(
      "text",
      { x: 522, y: 39, fill: "var(--text-muted)", "font-size": 11.5 },
      "Zotero 只读同步"
    )
  );

  // Left sidebar (Zotero + projects)
  svg.appendChild(
    svgEl("line", {
      x1: 158,
      y1: 52,
      x2: 158,
      y2: 304,
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1,
    })
  );
  const navItems: Array<[string, number, boolean]> = [
    ["全部文献 · 128", 78, true],
    ["收件箱 · 6", 108, false],
    ["未归入项目 · 14", 138, false],
    ["骨科与运动医学", 184, false],
    ["生物材料支架", 212, false],
    ["临床预后 Meta", 240, false],
  ];
  svg.appendChild(
    svgEl(
      "text",
      { x: 32, y: 168, fill: "var(--text-faint)", "font-size": 10.5 },
      "项目文件夹"
    )
  );
  for (const [label, y, active] of navItems) {
    if (active) {
      svg.appendChild(
        svgEl("rect", {
          x: 26,
          y: y - 16,
          width: 120,
          height: 24,
          rx: 6,
          fill: "var(--interactive-accent)",
          "fill-opacity": 0.14,
        })
      );
    }
    svg.appendChild(
      svgEl(
        "text",
        {
          x: 34,
          y,
          fill: active ? "var(--interactive-accent)" : "var(--text-muted)",
          "font-size": 11.5,
          "font-weight": active ? 600 : 400,
        },
        label
      )
    );
  }

  // Center table header & rows
  svg.appendChild(
    svgEl("line", {
      x1: 486,
      y1: 52,
      x2: 486,
      y2: 304,
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1,
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      { x: 176, y: 78, fill: "var(--text-faint)", "font-size": 11 },
      "文献标题"
    )
  );
  svg.appendChild(
    svgEl(
      "text",
      { x: 368, y: 78, fill: "var(--text-faint)", "font-size": 11 },
      "年份"
    )
  );
  svg.appendChild(
    svgEl(
      "text",
      { x: 422, y: 78, fill: "var(--text-faint)", "font-size": 11 },
      "状态"
    )
  );
  svg.appendChild(
    svgEl("line", {
      x1: 170,
      y1: 88,
      x2: 474,
      y2: 88,
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1,
    })
  );

  const rows: Array<[string, string, string, string]> = [
    ["Injectable piezoelectric hydrogel", "2025", "已 OCR", "#16a34a"],
    ["Tendon-bone interface repair", "2024", "已 OCR", "#16a34a"],
    ["MRI grading for rotator cuff", "2024", "已索引", "#5b5bd6"],
    ["Bioactive scaffolds review", "2026", "已 OCR", "#16a34a"],
    ["Deep learning fracture CT", "2023", "已索引", "#5b5bd6"],
  ];
  rows.forEach(([title, year, status, color], idx) => {
    const ry = 114 + idx * 36;
    if (idx === 1) {
      svg.appendChild(
        svgEl("rect", {
          x: 168,
          y: ry - 18,
          width: 308,
          height: 30,
          rx: 6,
          fill: "var(--background-secondary)",
        })
      );
    }
    svg.appendChild(
      svgEl(
        "text",
        { x: 176, y: ry, fill: "var(--text-normal)", "font-size": 11.5 },
        title
      )
    );
    svg.appendChild(
      svgEl(
        "text",
        { x: 368, y: ry, fill: "var(--text-muted)", "font-size": 11 },
        year
      )
    );
    svg.appendChild(
      svgEl("rect", {
        x: 412,
        y: ry - 12,
        width: 54,
        height: 18,
        rx: 9,
        fill: color,
        "fill-opacity": 0.14,
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: 439,
          y: ry + 1,
          fill: color,
          "font-size": 10.5,
          "font-weight": 600,
          "text-anchor": "middle",
        },
        status
      )
    );
  });

  // Right summary panel
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 504,
        y: 80,
        fill: "var(--text-normal)",
        "font-size": 12,
        "font-weight": 600,
      },
      "库内概览"
    )
  );
  const stats: Array<[string, string, number]> = [
    ["128", "总文献", 118],
    ["96", "已解析", 168],
    ["82", "向量检索", 218],
  ];
  for (const [num, label, sy] of stats) {
    svg.appendChild(
      svgEl("rect", {
        x: 502,
        y: sy - 24,
        width: 106,
        height: 40,
        rx: 8,
        fill: "var(--background-secondary)",
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: 514,
          y: sy - 4,
          fill: "var(--text-normal)",
          "font-size": 15,
          "font-weight": 700,
        },
        num
      )
    );
    svg.appendChild(
      svgEl(
        "text",
        { x: 514, y: sy + 11, fill: "var(--text-muted)", "font-size": 10.5 },
        label
      )
    );
  }
  return svg;
}

function buildReaderIllustration(): SVGSVGElement {
  const svg = svgEl("svg", {
    class: "pf-guide-svg",
    viewBox: "0 0 640 320",
    role: "img",
    "aria-label": "PDF 精读与双语翻译界面示意图",
  }) as SVGSVGElement;

  svg.appendChild(
    svgEl("rect", {
      x: 16,
      y: 16,
      width: 608,
      height: 288,
      rx: 10,
      fill: "var(--background-primary)",
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1.5,
    })
  );
  // Toolbar
  svg.appendChild(
    svgEl("rect", {
      x: 16,
      y: 16,
      width: 608,
      height: 40,
      rx: 10,
      fill: "var(--background-secondary)",
    })
  );
  svg.appendChild(
    svgEl("line", {
      x1: 16,
      y1: 56,
      x2: 624,
      y2: 56,
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1,
    })
  );

  const modes: Array<[string, number, boolean]> = [
    ["原文", 34, false],
    ["覆盖", 86, false],
    ["双语", 138, true],
    ["并排", 190, false],
  ];
  for (const [m, x, active] of modes) {
    svg.appendChild(
      svgEl("rect", {
        x,
        y: 25,
        width: 46,
        height: 22,
        rx: 6,
        fill: active
          ? "var(--interactive-accent)"
          : "var(--background-primary)",
        stroke: active
          ? "var(--interactive-accent)"
          : "var(--background-modifier-border)",
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: x + 23,
          y: 40,
          fill: active ? "var(--text-on-accent, #ffffff)" : "var(--text-muted)",
          "font-size": 11,
          "font-weight": active ? 600 : 400,
          "text-anchor": "middle",
        },
        m
      )
    );
  }
  svg.appendChild(
    svgEl("rect", {
      x: 506,
      y: 25,
      width: 100,
      height: 22,
      rx: 11,
      fill: "var(--background-primary)",
      stroke: "var(--background-modifier-border)",
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 556,
        y: 40,
        fill: "var(--text-muted)",
        "font-size": 11,
        "text-anchor": "middle",
      },
      "f · 专注模式"
    )
  );

  // Split divider
  svg.appendChild(
    svgEl("line", {
      x1: 320,
      y1: 56,
      x2: 320,
      y2: 304,
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1,
    })
  );

  // Left: English PDF page
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 40,
        y: 84,
        fill: "var(--text-normal)",
        "font-size": 13,
        "font-weight": 700,
      },
      "3. Results & Discussion"
    )
  );
  svg.appendChild(
    svgEl("rect", {
      x: 40,
      y: 102,
      width: 248,
      height: 9,
      rx: 4,
      fill: "var(--background-secondary)",
    })
  );
  svg.appendChild(
    svgEl("rect", {
      x: 40,
      y: 120,
      width: 232,
      height: 18,
      rx: 4,
      fill: "var(--interactive-accent)",
      "fill-opacity": 0.18,
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      { x: 46, y: 133, fill: "var(--text-normal)", "font-size": 10.5 },
      "Significant healing improvement at week 8"
    )
  );
  for (let i = 0; i < 5; i++) {
    svg.appendChild(
      svgEl("rect", {
        x: 40,
        y: 152 + i * 22,
        width: i === 4 ? 176 : 248,
        height: 9,
        rx: 4,
        fill: "var(--background-secondary)",
      })
    );
  }
  svg.appendChild(
    svgEl("rect", {
      x: 40,
      y: 266,
      width: 112,
      height: 22,
      rx: 6,
      fill: "var(--interactive-accent)",
      "fill-opacity": 0.12,
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 96,
        y: 281,
        fill: "var(--interactive-accent)",
        "font-size": 10.5,
        "font-weight": 600,
        "text-anchor": "middle",
      },
      "上次读到 · 第 6 页"
    )
  );

  // Right: Chinese translated page
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 344,
        y: 84,
        fill: "var(--text-normal)",
        "font-size": 13,
        "font-weight": 700,
      },
      "3. 结果与讨论（双语对照）"
    )
  );
  svg.appendChild(
    svgEl("rect", {
      x: 344,
      y: 102,
      width: 248,
      height: 9,
      rx: 4,
      fill: "var(--background-secondary)",
    })
  );
  svg.appendChild(
    svgEl("rect", {
      x: 344,
      y: 120,
      width: 228,
      height: 18,
      rx: 4,
      fill: "#16a34a",
      "fill-opacity": 0.16,
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      { x: 350, y: 133, fill: "var(--text-normal)", "font-size": 10.5 },
      "第 8 周组织愈合评分出现显著提升"
    )
  );
  for (let i = 0; i < 4; i++) {
    svg.appendChild(
      svgEl("rect", {
        x: 344,
        y: 152 + i * 22,
        width: i === 3 ? 190 : 248,
        height: 9,
        rx: 4,
        fill: "var(--background-secondary)",
      })
    );
  }
  svg.appendChild(
    svgEl("rect", {
      x: 344,
      y: 250,
      width: 250,
      height: 38,
      rx: 8,
      fill: "var(--background-secondary)",
      stroke: "var(--background-modifier-border)",
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      { x: 358, y: 273, fill: "var(--text-muted)", "font-size": 11 },
      "划词批注无损保存 · Alt 键临时看原文"
    )
  );
  return svg;
}

function buildOcrIllustration(): SVGSVGElement {
  const svg = svgEl("svg", {
    class: "pf-guide-svg",
    viewBox: "0 0 640 320",
    role: "img",
    "aria-label": "OCR 版面解析与语义检索示意图",
  }) as SVGSVGElement;

  // Left card: PDF with formula & table
  svg.appendChild(
    svgEl("rect", {
      x: 32,
      y: 42,
      width: 186,
      height: 236,
      rx: 10,
      fill: "var(--background-primary)",
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1.5,
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 48,
        y: 70,
        fill: "var(--text-normal)",
        "font-size": 12.5,
        "font-weight": 600,
      },
      "扫描件 / 公式表格 PDF"
    )
  );
  svg.appendChild(
    svgEl("rect", {
      x: 48,
      y: 88,
      width: 154,
      height: 44,
      rx: 6,
      fill: "var(--background-secondary)",
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 125,
        y: 115,
        fill: "var(--text-muted)",
        "font-size": 13,
        "text-anchor": "middle",
        "font-style": "italic",
      },
      "E = mc²   ∑ wᵢxᵢ"
    )
  );
  // Mini table grid
  svg.appendChild(
    svgEl("rect", {
      x: 48,
      y: 148,
      width: 154,
      height: 76,
      rx: 6,
      fill: "var(--background-secondary)",
    })
  );
  for (let r = 1; r <= 2; r++) {
    svg.appendChild(
      svgEl("line", {
        x1: 48,
        y1: 148 + r * 25,
        x2: 202,
        y2: 148 + r * 25,
        stroke: "var(--background-modifier-border)",
      })
    );
  }
  svg.appendChild(
    svgEl("line", {
      x1: 125,
      y1: 148,
      x2: 125,
      y2: 224,
      stroke: "var(--background-modifier-border)",
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 125,
        y: 254,
        fill: "var(--text-muted)",
        "font-size": 11,
        "text-anchor": "middle",
      },
      "native_pdf / PaddleOCR / MinerU"
    )
  );

  // Center arrow badge
  svg.appendChild(
    svgEl("rect", {
      x: 244,
      y: 138,
      width: 72,
      height: 44,
      rx: 22,
      fill: "var(--interactive-accent)",
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 280,
        y: 165,
        fill: "var(--text-on-accent, #ffffff)",
        "font-size": 12.5,
        "font-weight": 600,
        "text-anchor": "middle",
      },
      "解析 →"
    )
  );

  // Right card: Structured Markdown + Semantic Search
  svg.appendChild(
    svgEl("rect", {
      x: 342,
      y: 42,
      width: 266,
      height: 236,
      rx: 10,
      fill: "var(--background-primary)",
      stroke: "var(--background-modifier-border)",
      "stroke-width": 1.5,
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 360,
        y: 70,
        fill: "var(--text-normal)",
        "font-size": 12.5,
        "font-weight": 600,
      },
      "结构化 Markdown + 语义索引"
    )
  );
  const mdBlocks: Array<[string, number, string]> = [
    ["## Method  →  保留章节层级", 104, "var(--interactive-accent)"],
    ["$$公式$$  →  LaTeX 原样还原", 142, "#16a34a"],
    ["| 组别 | P 值 |  →  清晰表格", 180, "#d97706"],
  ];
  for (const [text, by, col] of mdBlocks) {
    svg.appendChild(
      svgEl("rect", {
        x: 360,
        y: by - 18,
        width: 230,
        height: 28,
        rx: 6,
        fill: col,
        "fill-opacity": 0.12,
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        { x: 372, y: by, fill: "var(--text-normal)", "font-size": 11.5 },
        text
      )
    );
  }
  svg.appendChild(
    svgEl("rect", {
      x: 360,
      y: 214,
      width: 230,
      height: 44,
      rx: 8,
      fill: "var(--background-secondary)",
      stroke: "var(--background-modifier-border)",
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      { x: 374, y: 234, fill: "var(--text-muted)", "font-size": 11 },
      "🔍 语义搜索：“肌腱愈合最佳支架”"
    )
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 374,
        y: 250,
        fill: "var(--interactive-accent)",
        "font-size": 10.5,
      },
      "命中 3 篇相关论文 · 可直达原页"
    )
  );
  return svg;
}

function buildAiIllustration(): SVGSVGElement {
  const svg = svgEl("svg", {
    class: "pf-guide-svg",
    viewBox: "0 0 640 320",
    role: "img",
    "aria-label": "AI 助手联动 MCP 示意图",
  }) as SVGSVGElement;

  // Left hub: PaperForge Vault
  svg.appendChild(
    svgEl("rect", {
      x: 40,
      y: 92,
      width: 170,
      height: 136,
      rx: 12,
      fill: "var(--background-primary)",
      stroke: "var(--interactive-accent)",
      "stroke-width": 2,
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 125,
        y: 138,
        fill: "var(--text-normal)",
        "font-size": 14,
        "font-weight": 700,
        "text-anchor": "middle",
      },
      "PaperForge"
    )
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 125,
        y: 162,
        fill: "var(--text-muted)",
        "font-size": 11.5,
        "text-anchor": "middle",
      },
      "本地文献库 + 批注"
    )
  );
  svg.appendChild(
    svgEl("rect", {
      x: 74,
      y: 180,
      width: 102,
      height: 24,
      rx: 12,
      fill: "var(--interactive-accent)",
      "fill-opacity": 0.14,
    })
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 125,
        y: 196,
        fill: "var(--interactive-accent)",
        "font-size": 11,
        "font-weight": 600,
        "text-anchor": "middle",
      },
      "MCP 16 项工具"
    )
  );

  // Connecting lines
  const hosts: Array<[string, number, string]> = [
    ["Claude Desktop / Code", 56, "检索全文 · 引文核查"],
    ["Cursor", 122, "结合写作 · 自动引用"],
    ["Codex", 188, "批量归纳 · 表格提取"],
    ["Antigravity", 254, "多步综述 · 记忆联动"],
  ];
  for (const [name, y, desc] of hosts) {
    svg.appendChild(
      svgEl("path", {
        d: `M 210 160 C 260 160, 260 ${y + 22}, 318 ${y + 22}`,
        fill: "none",
        stroke: "var(--background-modifier-border)",
        "stroke-width": 1.8,
      })
    );
    svg.appendChild(
      svgEl("rect", {
        x: 318,
        y,
        width: 280,
        height: 44,
        rx: 10,
        fill: "var(--background-primary)",
        stroke: "var(--background-modifier-border)",
        "stroke-width": 1.2,
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: 336,
          y: y + 20,
          fill: "var(--text-normal)",
          "font-size": 12.5,
          "font-weight": 600,
        },
        name
      )
    );
    svg.appendChild(
      svgEl(
        "text",
        { x: 336, y: y + 36, fill: "var(--text-muted)", "font-size": 11 },
        desc
      )
    );
    svg.appendChild(
      svgEl("circle", {
        cx: 576,
        cy: y + 22,
        r: 5,
        fill: "#16a34a",
      })
    );
  }
  return svg;
}

/**
 * Illustrated visual product tour inspired by Notebook Navigator & Excalidraw.
 * Shows all core capabilities with adaptive 16:9 SVG visuals and keeps
 * Fetch/WebVPN configuration tucked in Settings until users need it.
 */
export class QuickGuideModal extends PaperForgeModal {
  private readonly opts: QuickGuideModalOptions;
  private activeSlide: CanonicalSlideId;
  private dismissedForVersion: boolean;

  constructor(app: App, opts: QuickGuideModalOptions = {}) {
    super(app);
    this.opts = opts;
    this.activeSlide = normalizeSlide(opts.initialTab);
    this.dismissedForVersion = Boolean(opts.dismissedForVersion);
  }

  onOpen(): void {
    const modalShell = (this as unknown as { modalEl?: HTMLElement }).modalEl;
    modalShell?.addClass?.("pf-guide-modal");
    modalShell?.classList?.add("pf-guide-modal");

    const { contentEl } = this;
    contentEl.empty();
    contentEl.classList.add("pf-guide-modal");
    contentEl.setAttribute("data-pf-testid", "quick-guide-modal");

    const version = this.opts.version || "current";

    // Header
    const header = contentEl.createDiv({ cls: "pf-guide-header" });
    header.createEl("h2", {
      attr: { id: "pf-guide-modal-title" },
      text: "欢迎使用 PaperForge",
    });
    header.createEl("p", {
      text: "连接 Zotero 与 Obsidian 的科研文献工作台。",
    });

    // Slide pills
    const tabsEl = contentEl.createDiv({
      cls: "pf-guide-tabs",
      attr: { role: "tablist", "aria-label": "功能导览" },
    });
    const tabBtns = new Map<CanonicalSlideId, HTMLButtonElement>();
    const bodyEl = contentEl.createDiv({
      cls: "pf-guide-body",
      attr: { role: "tabpanel" },
    });

    // Footer refs updated per slide
    const footer = contentEl.createDiv({ cls: "pf-guide-footer" });
    const dismissLabel = footer.createEl("label", { cls: "pf-help-link" });
    const dismissCheckbox = dismissLabel.createEl("input", {
      type: "checkbox",
      attr: { "data-pf-testid": "quick-guide-dismiss-version" },
    }) as HTMLInputElement;
    dismissCheckbox.checked = this.dismissedForVersion;
    dismissCheckbox.addEventListener("change", () => {
      this.dismissedForVersion = dismissCheckbox.checked;
      this.opts.onDismissVersionChange?.(this.dismissedForVersion, version);
    });
    dismissLabel.createEl("span", { text: "本次版本不再提示" });

    const actions = footer.createDiv({ cls: "pf-feedback-actions" });
    const feedbackBtn = actions.createEl("button", {
      cls: "pf-set-btn is-ghost",
      text: "反馈问题",
      attr: { type: "button", "data-pf-testid": "quick-guide-open-feedback" },
    });
    feedbackBtn.addEventListener("click", () => {
      this.close();
      this.opts.onOpenFeedback?.();
    });

    const prevBtn = actions.createEl("button", {
      cls: "pf-set-btn is-ghost",
      text: "上一步",
      attr: { type: "button", "data-pf-testid": "quick-guide-prev" },
    }) as HTMLButtonElement;

    const nextBtn = actions.createEl("button", {
      cls: "pf-set-btn mod-cta",
      text: "下一步",
      attr: { type: "button", "data-pf-testid": "quick-guide-ack" },
    }) as HTMLButtonElement;

    const renderSlide = (slide: CanonicalSlideId) => {
      this.activeSlide = slide;
      const idx = SLIDES.findIndex((s) => s.id === slide);

      for (const [id, btn] of tabBtns.entries()) {
        const active = id === slide;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", String(active));
        btn.setAttribute("tabindex", active ? "0" : "-1");
      }

      bodyEl.empty();
      bodyEl.setAttribute("data-pf-guide-tab", slide);

      if (slide === "faq") {
        this.renderFaqSlide(bodyEl);
      } else {
        this.renderVisualSlide(bodyEl, slide);
      }

      prevBtn.disabled = idx <= 0;
      prevBtn.classList.toggle("pf-is-hidden", idx <= 0);
      const isLast = idx >= SLIDES.length - 1;
      nextBtn.textContent = isLast ? "开始使用" : "下一步";
    };

    prevBtn.addEventListener("click", () => {
      const idx = SLIDES.findIndex((s) => s.id === this.activeSlide);
      if (idx > 0) renderSlide(SLIDES[idx - 1].id);
    });

    nextBtn.addEventListener("click", () => {
      const idx = SLIDES.findIndex((s) => s.id === this.activeSlide);
      if (idx < SLIDES.length - 1) {
        renderSlide(SLIDES[idx + 1].id);
        return;
      }
      this.opts.onAcknowledge?.({
        dismissedForVersion: this.dismissedForVersion,
        version,
      });
      this.close();
    });

    for (const def of SLIDES) {
      const btn = tabsEl.createEl("button", {
        cls: `pf-guide-tab${def.id === this.activeSlide ? " is-active" : ""}`,
        text: def.label,
        attr: {
          type: "button",
          role: "tab",
          "aria-selected": String(def.id === this.activeSlide),
          "data-pf-guide-tab-btn": def.id,
        },
      }) as HTMLButtonElement;
      btn.addEventListener("click", () => renderSlide(def.id));
      tabBtns.set(def.id, btn);
    }

    renderSlide(this.activeSlide);

    const appPlugin = ((
      this.app as unknown as {
        plugins?: {
          plugins?: Record<string, { layerStack?: ModalLayerStackLike }>;
        };
      }
    )?.plugins?.plugins ?? {})["paperforge"];
    this.installA11y({
      role: "dialog",
      titleId: "pf-guide-modal-title",
      initialFocusEl: nextBtn,
      layerStack: appPlugin?.layerStack ?? null,
      layerId: "pf-quick-guide-modal",
      layerPriority: LAYER_PRIORITY.modal,
      onLayerDismiss: () => this.close(),
    });
  }

  private renderVisualSlide(
    parent: HTMLElement,
    slide: Exclude<CanonicalSlideId, "faq">
  ): void {
    const stage = parent.createDiv({ cls: "pf-guide-stage" });
    const visual = stage.createDiv({ cls: "pf-guide-visual" });

    let title = "";
    let desc = "";
    let action: { label: string; testId: string; onClick: () => void } | null =
      null;

    if (slide === "hub") {
      visual.appendChild(buildHubIllustration());
      title = "文献中心与 Zotero 同步";
      desc =
        "只读连接你的 Zotero 文献库，在 Obsidian 中统一整理、按项目归类并追踪阅读进度，原库与 PDF 保持原样。";
      action = {
        label: "前往 Zotero 设置",
        testId: "quick-guide-open-zotero-settings",
        onClick: () => this.opts.onOpenSettingsTab?.("zotero"),
      };
    } else if (slide === "reader") {
      visual.appendChild(buildReaderIllustration());
      title = "PDF 精读与沉浸双语";
      desc =
        "支持原文、覆盖、双语、并排四种阅读视图，按 f 进入专注模式；划词批注无损保存，自动记住上次阅读位置。";
    } else if (slide === "ocr") {
      visual.appendChild(buildOcrIllustration());
      title = "版面解析（OCR）与语义检索";
      desc =
        "纯文字 PDF 本地直接提取；扫描件、公式与表格接入云端 PaddleOCR（百度 AI Studio 免费每日额度）或 MinerU 精准还原，并自动建立本地语义检索。";
      action = {
        label: "配置 OCR 令牌",
        testId: "quick-guide-open-ocr-key",
        onClick: () => this.opts.onOpenQuickKey?.(),
      };
    } else {
      visual.appendChild(buildAiIllustration());
      title = "AI 助手联动（MCP）";
      desc =
        "一键配置 MCP 与科研技能，让外部 AI 助手直接检索你的文献库、定位原文页码并辅助综述写作。";
    }

    const caption = stage.createDiv({ cls: "pf-guide-caption" });
    const head = caption.createDiv({ cls: "pf-guide-step-head" });
    head.createEl("strong", { text: title });
    if (action) {
      const btn = head.createEl("button", {
        cls: "pf-set-btn is-ghost pf-guide-inline-btn",
        text: action.label,
        attr: { type: "button", "data-pf-testid": action.testId },
      });
      btn.addEventListener("click", () => {
        this.close();
        action!.onClick();
      });
    }
    caption.createEl("p", { text: desc });
  }

  private renderFaqSlide(parent: HTMLElement): void {
    const items: Array<[string, string]> = [
      [
        "遇到无 PDF 的文献怎么补全？",
        "可在需要时打开设置 →「抓取」，通过开放获取或学校 WebVPN 自动尝试获取，也可以直接手动拖入 PDF。",
      ],
      [
        "文献库计数偏高或出现重复笔记？",
        "打开设置 →「存储与维护」运行「文献库体检」，可对比差异并将旧重复项安全移入可恢复回收站。",
      ],
      [
        "引擎下载慢或被安全软件拦截？",
        "可在设置 →「存储与维护」使用「导入离线引擎包」手动安装官方程序包；在线更新始终仅从 github.com 校验下载。",
      ],
    ];
    for (const [q, a] of items) {
      const card = parent.createDiv({ cls: "pf-guide-step" });
      card.createEl("strong", { text: q });
      card.createEl("p", { text: a });
    }
  }

  onClose(): void {
    this.cleanupA11y();
    this.contentEl.empty();
  }
}
