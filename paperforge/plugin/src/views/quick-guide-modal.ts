import { App } from "obsidian";
import { GUIDE_IMAGES, type GuideImageKey } from "../assets/guide-images";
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
  /** Optional plugin version metadata (no longer used for per-version nagging). */
  version?: string;
  /** Whether a cloud OCR token is already configured (updates Slide 3 button label). */
  ocrConfigured?: boolean;
  /** Callback invoked when user clicks inline `"现在配置 OCR"`. Receives `onSaved` to live-update the slide without closing the tour. */
  onOpenQuickKey?: (onSaved?: () => void) => void;
  /** Optional callback for future callers; unused on Slide 1 so the tour stays uninterrupted. */
  onOpenSettingsTab?: (tabId: string) => void;
  /** Callback invoked when user clicks `"反馈问题"`. */
  onOpenFeedback?: () => void;
  /** Fired once when the user finishes or closes the onboarding guide. */
  onComplete?: () => void;
  /** Optional legacy callback invoked when user clicks `"开始使用"`. */
  onAcknowledge?: (opts: { version: string }) => void;
}

type CanonicalSlideId = GuideImageKey | "faq";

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

interface SlideContent {
  title: string;
  desc: string;
  alt: string;
  action?: {
    label: string;
    testId: string;
    run: (opts: QuickGuideModalOptions) => void;
  };
}

const SLIDE_CONTENT: Record<GuideImageKey, SlideContent> = {
  hub: {
    title: "文献中心与 Zotero 同步",
    desc: "点左侧书库图标打开。只读同步 Zotero 文献和 PDF（不改原库），支持筛选、按项目归类和追踪阅读进度；数据目录可在设置 →「Zotero」调整。",
    alt: "文献中心界面示意图",
  },
  reader: {
    title: "PDF 精读与沉浸双语",
    desc: "顶部工具栏切换「原文 / 译文 / 并排」，按 Alt 临时看原文，按 f 进入专注模式。自动记住上次页码，划词批注无损保存。",
    alt: "双语 PDF 阅读器示意图",
  },
  ocr: {
    title: "版面解析（OCR）与语义检索",
    desc: "纯文字 PDF 直接本地提取；扫描件、公式和表格用 PaddleOCR（百度 AI Studio 有每日免费额度）或 MinerU 解析。现在就能配，也可以跳过，之后随时在设置 →「解析与检索」配置。",
    alt: "OCR 版面解析与语义检索示意图",
  },
  ai: {
    title: "AI 助手联动（MCP）",
    desc: "在设置 →「概览」一键写入配置，即可在 Claude、Cursor、Codex、Antigravity 中直接检索文献库并定位原页。",
    alt: "AI 助手联动示意图",
  },
};

const FAQ_ITEMS: ReadonlyArray<{
  q: string;
  a: string;
  actionLabel?: string;
  actionTab?: string;
}> = [
  {
    q: "需要花钱吗？",
    a: "插件本体免费，纯文字 PDF 解析与本地检索零费用；云端 PaddleOCR 每天自带免费额度，按需配置即可。",
  },
  {
    q: "会弄坏我的 Zotero 吗？",
    a: "不会。PaperForge 只读同步 Zotero 数据库与 PDF，绝不会修改或删除你的原库文件。",
  },
  {
    q: "无 PDF 怎么补？",
    a: "在设置 →「抓取」通过开放获取或学校 WebVPN 获取，也可以直接手动拖入 PDF。",
  },
  {
    q: "文献数偏高或有重复笔记？",
    a: "在设置 →「存储与维护」运行「文献库体检」，对比差异后可将旧重复项移入可恢复回收站。",
  },
  {
    q: "下载被拦截怎么办？",
    a: "下载受阻或被杀毒误报时，可在设置 →「存储与维护」手动导入官方离线引擎包。",
    actionLabel: "前往存储与维护",
    actionTab: "kernel_storage",
  },
  {
    q: "之后从哪重开本导览？",
    a: "随时可从设置顶栏「? 使用指南」或命令面板「打开使用指南」重新打开。",
  },
];

function normalizeSlide(tab?: QuickGuideTabId): CanonicalSlideId {
  if (tab === "reader") return "reader";
  if (tab === "ocr") return "ocr";
  if (tab === "ai") return "ai";
  if (tab === "faq" || tab === "troubleshoot" || tab === "fetch") return "faq";
  return "hub";
}

/**
 * Visual product tour modal inspired by Notebook Navigator & Excalidraw.
 * Uses offline-safe compressed WebP illustrations and concise practical copy.
 */
export class QuickGuideModal extends PaperForgeModal {
  private readonly opts: QuickGuideModalOptions;
  private activeSlide: CanonicalSlideId;
  private ocrConfigured: boolean;
  private completedFired = false;

  constructor(app: App, opts: QuickGuideModalOptions = {}) {
    super(app);
    this.opts = opts;
    this.activeSlide = normalizeSlide(opts.initialTab);
    this.ocrConfigured = Boolean(opts.ocrConfigured);
  }

  private fireComplete(): void {
    if (this.completedFired) return;
    this.completedFired = true;
    this.opts.onComplete?.();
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

    const header = contentEl.createDiv({ cls: "pf-guide-header" });
    header.createEl("h2", {
      attr: { id: "pf-guide-modal-title" },
      text: "欢迎使用 PaperForge",
    });
    header.createEl("p", {
      text: "Zotero 文献管理 · 双语 PDF 精读 · OCR 与 AI 检索",
    });

    const tabsEl = contentEl.createDiv({
      cls: "pf-guide-tabs",
      attr: { role: "tablist", "aria-label": "功能导览" },
    });
    const tabBtns = new Map<CanonicalSlideId, HTMLButtonElement>();
    const bodyEl = contentEl.createDiv({
      cls: "pf-guide-body",
      attr: { role: "tabpanel" },
    });

    const footer = contentEl.createDiv({ cls: "pf-guide-footer" });
    const stepRail = footer.createDiv({ cls: "pf-step-rail" });
    const stepDots = SLIDES.map((_, i) =>
      stepRail.createEl("span", {
        cls: `pf-step-dot${i === 0 ? " is-current" : ""}`,
        attr: { "aria-hidden": "true" },
      })
    );
    const stepIndicator = stepRail.createEl("span", {
      cls: "pf-guide-step-indicator",
      text: `1 / ${SLIDES.length}`,
      attr: { "data-pf-testid": "quick-guide-step-indicator" },
    });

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
      bodyEl.classList.toggle("pf-guide-scroll-fade", slide === "faq");

      if (slide === "faq") {
        this.renderFaqSlide(bodyEl);
      } else {
        this.renderVisualSlide(bodyEl, slide);
      }

      stepDots.forEach((dot, i) => {
        dot.classList.toggle("is-done", i < idx);
        dot.classList.toggle("is-current", i === idx);
      });
      stepIndicator.textContent = `${idx + 1} / ${SLIDES.length}`;
      prevBtn.disabled = idx <= 0;
      prevBtn.classList.toggle("pf-is-hidden", idx <= 0);
      nextBtn.textContent = idx >= SLIDES.length - 1 ? "开始使用" : "下一步";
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
      this.opts.onAcknowledge?.({ version });
      this.fireComplete();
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

  private renderVisualSlide(parent: HTMLElement, slide: GuideImageKey): void {
    const content = SLIDE_CONTENT[slide];
    const stage = parent.createDiv({ cls: "pf-guide-stage" });
    const visual = stage.createDiv({ cls: "pf-guide-visual" });
    const img = visual.createEl("img", {
      cls: "pf-guide-img",
      attr: {
        src: GUIDE_IMAGES[slide],
        alt: content.alt,
        width: "960",
        height: "540",
        decoding: "async",
      },
    });
    img.setAttribute("data-pf-guide-img", slide);

    const caption = stage.createDiv({ cls: "pf-guide-caption" });
    const head = caption.createDiv({ cls: "pf-guide-step-head" });
    head.createEl("strong", { text: content.title });
    if (slide === "hub") {
      head.createEl("span", {
        cls: "pf-welcome-trust-pill",
        text: "不会修改原 Zotero",
        attr: { "data-pf-testid": "quick-guide-readonly-badge" },
      });
    }
    if (slide === "ocr") {
      const btn = head.createEl("button", {
        cls: "pf-set-btn is-ghost pf-guide-inline-btn",
        text: this.ocrConfigured ? "✓ 已配置（更换令牌）" : "现在配置 OCR",
        attr: {
          type: "button",
          "data-pf-testid": "quick-guide-open-ocr-key",
        },
      }) as HTMLButtonElement;
      btn.addEventListener("click", () => {
        // Keep the tour open underneath so saving returns smoothly to Slide 3.
        this.opts.onOpenQuickKey?.(() => {
          this.ocrConfigured = true;
          btn.textContent = "✓ 已配置（更换令牌）";
        });
      });
    } else if (content.action) {
      const action = content.action;
      const btn = head.createEl("button", {
        cls: "pf-set-btn is-ghost pf-guide-inline-btn",
        text: action.label,
        attr: { type: "button", "data-pf-testid": action.testId },
      });
      btn.addEventListener("click", () => {
        this.close();
        action.run(this.opts);
      });
    }
    caption.createEl("p", { text: content.desc });
  }

  private renderFaqSlide(parent: HTMLElement): void {
    for (const item of FAQ_ITEMS) {
      const card = parent.createDiv({ cls: "pf-guide-step" });
      card.createEl("strong", { text: item.q });
      card.createEl("p", { text: item.a });
      if (item.actionLabel && item.actionTab && this.opts.onOpenSettingsTab) {
        const btn = card.createEl("button", {
          cls: "pf-set-btn is-ghost pf-guide-inline-btn",
          text: item.actionLabel,
          attr: {
            type: "button",
            "data-pf-testid": `quick-guide-faq-goto-${item.actionTab}`,
          },
        });
        const targetTab = item.actionTab;
        btn.addEventListener("click", () => {
          this.close();
          this.opts.onOpenSettingsTab?.(targetTab);
        });
      }
    }
  }

  onClose(): void {
    this.fireComplete();
    this.cleanupA11y();
    this.contentEl.empty();
  }
}
