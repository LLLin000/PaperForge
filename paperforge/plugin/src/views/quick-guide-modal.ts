import { App } from "obsidian";
import { LAYER_PRIORITY } from "../uikit/layer-stack";
import { PaperForgeModal, type ModalLayerStackLike } from "./modals";

export type QuickGuideTabId =
  | "features"
  | "start"
  | "troubleshoot"
  | "ocr"
  | "fetch";

export interface QuickGuideModalOptions {
  /** Initial active tab. Defaults to `"features"`. Legacy `"ocr"`/`"fetch"` map to `"features"`. */
  initialTab?: QuickGuideTabId;
  /** Current plugin version used when persisting `"本次版本不再提示"`. */
  version?: string;
  /** Whether `"本次版本不再提示"` starts checked. */
  dismissedForVersion?: boolean;
  /** Optional callback when user toggles `"本次版本不再提示"`. */
  onDismissVersionChange?: (dismissed: boolean, version: string) => void;
  /** Callback invoked when user clicks inline `"配置 OCR 令牌"`. */
  onOpenQuickKey?: () => void;
  /** Callback invoked when user clicks inline `"前往抓取设置"` / `"前往 Zotero 设置"`. */
  onOpenSettingsTab?: (tabId: string) => void;
  /** Callback invoked when user clicks `"反馈问题"`. */
  onOpenFeedback?: () => void;
  /** Optional callback when user closes with `"开始使用"`. */
  onAcknowledge?: (opts: {
    dismissedForVersion: boolean;
    version: string;
  }) => void;
}

type CanonicalTabId = "features" | "start" | "troubleshoot";

interface GuideTabDef {
  id: CanonicalTabId;
  label: string;
}

const GUIDE_TABS: readonly GuideTabDef[] = [
  { id: "features", label: "核心功能" },
  { id: "start", label: "快速上手" },
  { id: "troubleshoot", label: "常见问题" },
];

function normalizeTab(tab?: QuickGuideTabId): CanonicalTabId {
  if (tab === "start") return "start";
  if (tab === "troubleshoot") return "troubleshoot";
  return "features";
}

/**
 * Concise, calm Chinese quick guide modal (3 tabs: 核心功能 / 快速上手 / 常见问题).
 * Actions sit inline inside the relevant card so opening a setup modal never
 * competes with numbered sub-steps.
 */
export class QuickGuideModal extends PaperForgeModal {
  private readonly opts: QuickGuideModalOptions;
  private activeTab: CanonicalTabId;
  private dismissedForVersion: boolean;

  constructor(app: App, opts: QuickGuideModalOptions = {}) {
    super(app);
    this.opts = opts;
    this.activeTab = normalizeTab(opts.initialTab);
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
      text: "PaperForge 使用指南",
    });
    header.createEl("p", {
      text: "连接 Zotero 与 Obsidian 的文献管理、阅读与 AI 检索工作台。",
    });

    // Tabs
    const tabsEl = contentEl.createDiv({
      cls: "pf-guide-tabs",
      attr: { role: "tablist", "aria-label": "使用指南分类" },
    });
    const tabBtns = new Map<CanonicalTabId, HTMLButtonElement>();
    const bodyEl = contentEl.createDiv({
      cls: "pf-guide-body",
      attr: { role: "tabpanel" },
    });

    const renderBody = (tab: CanonicalTabId) => {
      this.activeTab = tab;
      for (const [id, btn] of tabBtns.entries()) {
        const active = id === tab;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", String(active));
        btn.setAttribute("tabindex", active ? "0" : "-1");
      }
      bodyEl.empty();
      bodyEl.setAttribute("data-pf-guide-tab", tab);

      if (tab === "features") {
        this.renderFeaturesTab(bodyEl);
      } else if (tab === "start") {
        this.renderStartTab(bodyEl);
      } else {
        this.renderTroubleshootTab(bodyEl);
      }
    };

    for (const def of GUIDE_TABS) {
      const btn = tabsEl.createEl("button", {
        cls: `pf-guide-tab${def.id === this.activeTab ? " is-active" : ""}`,
        text: def.label,
        attr: {
          type: "button",
          role: "tab",
          "aria-selected": String(def.id === this.activeTab),
          "data-pf-guide-tab-btn": def.id,
        },
      }) as HTMLButtonElement;
      btn.addEventListener("click", () => renderBody(def.id));
      tabBtns.set(def.id, btn);
    }

    renderBody(this.activeTab);

    // Footer (only dismiss checkbox + 反馈问题 + 开始使用)
    const footer = contentEl.createDiv({ cls: "pf-guide-footer" });
    const dismissLabel = footer.createEl("label", {
      cls: "pf-help-link",
    });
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

    const okBtn = actions.createEl("button", {
      cls: "pf-set-btn mod-cta",
      text: "开始使用",
      attr: { type: "button", "data-pf-testid": "quick-guide-ack" },
    });
    okBtn.addEventListener("click", () => {
      this.opts.onAcknowledge?.({
        dismissedForVersion: this.dismissedForVersion,
        version,
      });
      this.close();
    });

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
      initialFocusEl: okBtn,
      layerStack: appPlugin?.layerStack ?? null,
      layerId: "pf-quick-guide-modal",
      layerPriority: LAYER_PRIORITY.modal,
      onLayerDismiss: () => this.close(),
    });
  }

  private renderCard(
    parent: HTMLElement,
    title: string,
    desc: string,
    action?: {
      label: string;
      testId?: string;
      onClick: () => void;
    }
  ): void {
    const card = parent.createDiv({ cls: "pf-guide-step" });
    const head = card.createDiv({ cls: "pf-guide-step-head" });
    head.createEl("strong", { text: title });
    if (action) {
      const btn = head.createEl("button", {
        cls: "pf-set-btn is-ghost pf-guide-inline-btn",
        text: action.label,
        attr: {
          type: "button",
          ...(action.testId ? { "data-pf-testid": action.testId } : {}),
        },
      });
      btn.addEventListener("click", () => {
        this.close();
        action.onClick();
      });
    }
    card.createEl("p", { text: desc });
  }

  private renderFeaturesTab(parent: HTMLElement): void {
    this.renderCard(
      parent,
      "文献中心与 Zotero 同步",
      "只读同步 Zotero 题录与附件，在 Obsidian 中按项目归类、分诊和跟踪阅读状态。"
    );
    this.renderCard(
      parent,
      "PDF 精读与双语翻译",
      "支持原文 / 覆盖 / 双语 / 并排四种阅读模式、专注模式（f）、无损批注与阅读进度续读。"
    );
    this.renderCard(
      parent,
      "版面解析（OCR）与语义检索",
      "原生 PDF 本地直接提取；扫描件、公式与表格支持云端 PaddleOCR（百度 AI Studio 免费每日额度）或 MinerU 精准还原，并建立本地语义检索。",
      {
        label: "配置 OCR 令牌",
        testId: "quick-guide-open-ocr-key",
        onClick: () => this.opts.onOpenQuickKey?.(),
      }
    );
    this.renderCard(
      parent,
      "全文自动获取",
      "开放获取文献自动下载，订阅文献支持校园网直连或学校 WebVPN 抓取。",
      {
        label: "前往抓取设置",
        testId: "quick-guide-open-fetch-settings",
        onClick: () => this.opts.onOpenSettingsTab?.("fetch"),
      }
    );
    this.renderCard(
      parent,
      "AI 助手联动（MCP）",
      "一键接入 Claude、Cursor、Codex、Antigravity，直接检索文献库并引用原文。"
    );
  }

  private renderStartTab(parent: HTMLElement): void {
    this.renderCard(
      parent,
      "1. 连接 Zotero 并首次同步",
      "在「Zotero」设置中确认数据目录后点击同步，文献会自动汇总到文献中心。",
      {
        label: "前往 Zotero 设置",
        testId: "quick-guide-open-zotero-settings",
        onClick: () => this.opts.onOpenSettingsTab?.("zotero"),
      }
    );
    this.renderCard(
      parent,
      "2. 按需配置云端 OCR",
      "纯文字 PDF 开箱即用；扫描件或含公式表格的论文可接入免费的 PaddleOCR 令牌。",
      {
        label: "配置 OCR 令牌",
        testId: "quick-guide-start-ocr-key",
        onClick: () => this.opts.onOpenQuickKey?.(),
      }
    );
    this.renderCard(
      parent,
      "3. 阅读、翻译与补全无 PDF 文献",
      "在文献中心直接打开精读或双语翻译；无 PDF 条目可通过开放获取或校园网补全，也可手动拖入。",
      {
        label: "打开抓取设置",
        testId: "quick-guide-start-fetch-settings",
        onClick: () => this.opts.onOpenSettingsTab?.("fetch"),
      }
    );
  }

  private renderTroubleshootTab(parent: HTMLElement): void {
    this.renderCard(
      parent,
      "下载无权限或遇到网站验证",
      "开放获取与校园网可访问的文献会自动获取；未订阅文献或遇到出版商临时验证时，可稍后再试或手动下载后拖入。"
    );
    this.renderCard(
      parent,
      "扫描件或公式解析效果一般",
      "原生文字提取（native_pdf）适合可复制文字的 PDF；扫描件或含公式/表格的论文建议切换为云端 PaddleOCR 或 MinerU。"
    );
    this.renderCard(
      parent,
      "本地引擎被安全软件拦截或下载慢",
      "可在设置 →「存储与维护」点击「导入离线引擎包」手动安装官方程序包；在线更新始终仅从 github.com 校验下载。"
    );
    this.renderCard(
      parent,
      "文献库计数偏高或存在重复笔记",
      "打开设置 →「存储与维护」运行「文献库体检」，可对比差异并将旧重复项安全移入可恢复回收站。"
    );
  }

  onClose(): void {
    this.cleanupA11y();
    this.contentEl.empty();
  }
}
