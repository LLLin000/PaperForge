import { App } from "obsidian";
import { LAYER_PRIORITY } from "../uikit/layer-stack";
import { PaperForgeModal, type ModalLayerStackLike } from "./modals";

export type QuickGuideTabId = "start" | "ocr" | "fetch" | "troubleshoot";

export interface QuickGuideModalOptions {
  /** Initial active tab. Defaults to `"start"`. */
  initialTab?: QuickGuideTabId;
  /** Current plugin version used when persisting `"本次版本不再提示"`. */
  version?: string;
  /** Whether `"本次版本不再提示"` starts checked. */
  dismissedForVersion?: boolean;
  /** Optional callback when user toggles `"本次版本不再提示"`. */
  onDismissVersionChange?: (dismissed: boolean, version: string) => void;
  /** Callback invoked when user clicks `"配置 OCR 令牌"`. */
  onOpenQuickKey?: () => void;
  /** Callback invoked when user clicks `"打开反馈"`. */
  onOpenFeedback?: () => void;
  /** Optional callback when user closes with `"知道了"`. */
  onAcknowledge?: (opts: {
    dismissedForVersion: boolean;
    version: string;
  }) => void;
}

interface GuideTabDef {
  id: QuickGuideTabId;
  label: string;
}

const GUIDE_TABS: readonly GuideTabDef[] = [
  { id: "start", label: "3 步上手" },
  { id: "ocr", label: "OCR 令牌" },
  { id: "fetch", label: "文献下载与校园网" },
  { id: "troubleshoot", label: "遇到问题" },
];

/**
 * Concise, plain-Chinese quick guide modal (4 tabs).
 * Explicitly honest about local vs cloud OCR and external download/anti-bot boundaries.
 */
export class QuickGuideModal extends PaperForgeModal {
  private readonly opts: QuickGuideModalOptions;
  private activeTab: QuickGuideTabId;
  private dismissedForVersion: boolean;

  constructor(app: App, opts: QuickGuideModalOptions = {}) {
    super(app);
    this.opts = opts;
    this.activeTab = opts.initialTab ?? "start";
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
      text: "只讲真实能跑通的步骤。原始 Zotero 数据库与 PDF 全程只读，绝不会被修改。",
    });

    // Tabs
    const tabsEl = contentEl.createDiv({
      cls: "pf-guide-tabs",
      attr: { role: "tablist", "aria-label": "使用指南分类" },
    });
    const tabBtns = new Map<QuickGuideTabId, HTMLButtonElement>();
    const bodyEl = contentEl.createDiv({
      cls: "pf-guide-body",
      attr: { role: "tabpanel" },
    });

    const renderBody = (tab: QuickGuideTabId) => {
      this.activeTab = tab;
      for (const [id, btn] of tabBtns.entries()) {
        const active = id === tab;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", String(active));
        btn.setAttribute("tabindex", active ? "0" : "-1");
      }
      bodyEl.empty();
      bodyEl.setAttribute("data-pf-guide-tab", tab);

      if (tab === "start") {
        this.renderStartTab(bodyEl);
      } else if (tab === "ocr") {
        this.renderOcrTab(bodyEl);
      } else if (tab === "fetch") {
        this.renderFetchTab(bodyEl);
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

    // Footer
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
      text: "打开反馈",
      attr: { type: "button", "data-pf-testid": "quick-guide-open-feedback" },
    });
    feedbackBtn.addEventListener("click", () => {
      this.close();
      this.opts.onOpenFeedback?.();
    });

    const quickKeyBtn = actions.createEl("button", {
      cls: "pf-set-btn is-ghost",
      text: "配置 OCR 令牌",
      attr: { type: "button", "data-pf-testid": "quick-guide-open-ocr-key" },
    });
    quickKeyBtn.addEventListener("click", () => {
      this.close();
      this.opts.onOpenQuickKey?.();
    });

    const okBtn = actions.createEl("button", {
      cls: "pf-set-btn mod-cta",
      text: "知道了",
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

  private renderStep(
    parent: HTMLElement,
    index: string,
    title: string,
    desc: string
  ): void {
    const step = parent.createDiv({ cls: "pf-guide-step" });
    step.createEl("strong", { text: `${index}. ${title}` });
    step.createEl("p", { text: desc });
  }

  private renderStartTab(parent: HTMLElement): void {
    this.renderStep(
      parent,
      "1",
      "连接本地引擎与 Zotero",
      "在「概览」或「Zotero」标签页确认本地辅助服务已就绪，选择 Zotero 数据目录并同步。只读读取题录与附件，不改原库。"
    );
    this.renderStep(
      parent,
      "2",
      "选好 OCR 解析引擎（核心能力）",
      "文字版原生 PDF 可直接用本地免费 native_pdf 提取；扫描件、公式和复杂双栏排版推荐接入云端 PaddleOCR（有每日免费额度）或 MinerU。"
    );
    this.renderStep(
      parent,
      "3",
      "打开文献库开始阅读与检索",
      "点击左侧栏书库图标打开 Literature Hub。遇到状态为「无 PDF」的条目，可按开放获取或校园网通道尝试补全，或直接手动拖入 PDF。"
    );
  }

  private renderOcrTab(parent: HTMLElement): void {
    const note = parent.createDiv({ cls: "pf-fetch-honest-note" });
    note.createEl("strong", { text: "如实说明：OCR 是核心功能" });
    note.createEl("p", {
      text: "本地免费引擎（native_pdf）适合可复制文字的原生 PDF，免密钥、离线可用；若文献是扫描件或含大量公式/表格，请选用云端 PaddleOCR（百度 AI Studio 提供每日免费额度）或 MinerU。",
    });
    this.renderStep(
      parent,
      "1",
      "打开百度 AI Studio 获取 Access Token",
      "点击下方「配置 OCR 令牌」，按 3 步打开令牌页面并复制 Access Token。"
    );
    this.renderStep(
      parent,
      "2",
      "直接粘贴即可，自动去除多余前缀",
      "粘贴时哪怕带了 Bearer 前缀、引号或换行空格，PaperForge 都会自动清洗后安全保存。"
    );
    this.renderStep(
      parent,
      "3",
      "按需切换引擎",
      "在设置 →「解析与检索」中可随时在本地 native_pdf、云端 PaddleOCR 与 MinerU 之间切换。"
    );
  }

  private renderFetchTab(parent: HTMLElement): void {
    const honest = parent.createDiv({ cls: "pf-fetch-honest-note" });
    honest.createEl("strong", { text: "下载能力边界说明（客观透明）" });
    honest.createEl("p", {
      text: "开放获取（OA）论文可自动下载；付费订阅论文需先完成学校 WebVPN 登录后再自动尝试拉取；无订阅权限的文献需你手动下载后拖入；遇到出版商随机反爬风控属于客观常见情况，工具会尽力规避与重试，但无法承诺 100% 必过。",
    });
    this.renderStep(
      parent,
      "1",
      "先选你的网络身份",
      "在设置 →「抓取」中选择：在校校园网直连 / 校外走学校 WebVPN / 海外或无校内权限（仅开放获取）/ 暂不自动下载，手动拖 PDF。"
    );
    this.renderStep(
      parent,
      "2",
      "粘贴学校 WebVPN 链接一键识别",
      "不确定校园网配置时，粘贴任意一条通过 WebVPN 打开的论文或图书馆网址，点击「智能识别」自动判断模式与学校。"
    );
    this.renderStep(
      parent,
      "3",
      "用「实测通道是否真生效」做 3 层核验",
      "它会分别检查：① 本地登录态票据、② 网关实时连通性、③ 出版商/反爬风控状态，如实告诉你哪一层通了、哪一层需要处理。"
    );
  }

  private renderTroubleshootTab(parent: HTMLElement): void {
    this.renderStep(
      parent,
      "1",
      "引擎下载慢或连不上 GitHub",
      "在设置 →「存储与维护」点击「导入离线引擎包」手动导入官方安装包；注意在线自动更新与 SHA-256 校验始终严格仅限 github.com 官方源。"
    );
    this.renderStep(
      parent,
      "2",
      "WebVPN 提示过期或被拦截",
      "重新完成学校统一身份登录，再点「实测通道是否真生效」确认网关层是否通过；若遇出版商随机风控，请稍后再试或手动下载拖入。"
    );
    this.renderStep(
      parent,
      "3",
      "一键导出脱敏诊断包 / 发送反馈",
      "点击下方「打开反馈」可生成仅含脱敏日志与环境摘要的 .zip 诊断包（绝不含笔记正文、密钥或密码）。即使没有配置在线中继，也能离线导出。"
    );
  }

  onClose(): void {
    this.cleanupA11y();
    this.contentEl.empty();
  }
}
