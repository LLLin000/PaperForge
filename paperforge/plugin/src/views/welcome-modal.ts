import { App } from "obsidian";
import { getActiveLang } from "../i18n";
import { LAYER_PRIORITY } from "../uikit/layer-stack";
import { PaperForgeModal, type ModalLayerStackLike } from "./modals";

export interface WelcomeModalOptions {
  /** Whether the local helper engine is already installed on disk. */
  engineInstalled?: boolean;
  /** Optional explicit locale override ("zh" | "en"); falls back to active i18n locale. */
  lang?: "zh" | "en";
  /** Invoked when the user clicks the primary CTA after reviewing opt-in consent. */
  onStartSetup?: (opts: { consentDownload: boolean }) => void;
  /** Invoked when the user chooses "Remind me later" or dismisses without starting. */
  onRemindLater?: () => void;
}

function isChineseLocale(app: App, explicit?: "zh" | "en"): boolean {
  if (explicit === "zh") return true;
  if (explicit === "en") return false;
  return getActiveLang(app) === "zh";
}

/**
 * Calm, centered first-run Welcome Modal (Apple × Raycast aesthetic).
 * Replaces the easily-dismissed raw Obsidian Notice toast on first open and
 * captures explicit opt-in consent before any helper binary download.
 */
export class PaperForgeWelcomeModal extends PaperForgeModal {
  private readonly opts: WelcomeModalOptions;
  private _settled = false;

  constructor(app: App, opts: WelcomeModalOptions = {}) {
    super(app);
    this.opts = opts;
  }

  onOpen(): void {
    const isZh = isChineseLocale(this.app, this.opts.lang);
    // Widen the parent Obsidian .modal shell directly (prevents horizontal clipping)
    const modalShell = (this as unknown as { modalEl?: HTMLElement }).modalEl;
    modalShell?.addClass?.("pf-welcome-modal");
    modalShell?.classList?.add("pf-welcome-modal");

    const { contentEl } = this;
    contentEl.empty();
    contentEl.classList.add("pf-welcome-content");
    contentEl.setAttribute("data-pf-testid", "welcome-modal");

    const header = contentEl.createDiv({ cls: "pf-welcome-header" });
    header.createEl("h2", {
      cls: "pf-welcome-title",
      attr: { id: "pf-welcome-modal-title" },
      text: isZh ? "欢迎使用 PaperForge" : "Welcome to PaperForge",
    });
    header.createEl("p", {
      cls: "pf-welcome-subtitle",
      text: isZh
        ? "在 Obsidian 中阅读、批注与整理你的 Zotero 文献库。你的原始 Zotero 数据库与 PDF 文件全程只读，绝不会被修改。"
        : "Read, annotate, and organize your Zotero library inside Obsidian. Your Zotero database and PDFs stay strictly read-only and are never modified.",
    });

    const trustStrip = contentEl.createDiv({ cls: "pf-welcome-trust-strip" });
    const pills = isZh
      ? ["Zotero 全程只读 · 零风险", "本地优先 · 离线可用", "AI 与解析按需可选"]
      : [
          "Read-only on Zotero",
          "Local-first & offline-ready",
          "Optional AI enhancements",
        ];
    for (const label of pills) {
      trustStrip.createEl("span", {
        cls: "pf-welcome-trust-pill",
        text: label,
      });
    }

    // Explicit opt-in consent card (Obsidian Community Store compliance)
    const consentCard = contentEl.createDiv({ cls: "pf-welcome-card" });
    const consentRow = consentCard.createEl("label", {
      cls: "pf-welcome-consent-row",
    });
    const consentCheckbox = consentRow.createEl("input", {
      type: "checkbox",
      attr: {
        "data-pf-testid": "welcome-consent-checkbox",
      },
    }) as HTMLInputElement;
    consentCheckbox.checked = Boolean(this.opts.engineInstalled);
    consentRow.createEl("span", {
      text: this.opts.engineInstalled
        ? isZh
          ? "使用已安装的本地 PaperForge 辅助服务连接 Zotero 并保持文献同步。"
          : "Use the installed local PaperForge helper engine to connect Zotero and keep your library in sync."
        : isZh
          ? "允许 PaperForge 从 GitHub Releases 下载并启动本地辅助服务（用于安全读取 Zotero 题录、建立索引与本地检索；不会在未经同意时自动联网）。"
          : "Allow PaperForge to download and run its local helper engine from GitHub Releases (used to read your Zotero library and build local search indexes; nothing is downloaded without your consent).",
    });

    const consentHint = consentCard.createEl("p", {
      cls: "setting-item-description pf-welcome-consent-hint",
      text: isZh ? "勾选上方允许后即可继续" : "Check the box above to continue",
      attr: { "data-pf-testid": "welcome-consent-hint" },
    });

    const footer = contentEl.createDiv({ cls: "pf-welcome-footer" });
    const laterBtn = footer.createEl("button", {
      cls: "pf-btn pf-btn-ghost",
      text: isZh ? "稍后设置" : "Remind me later",
      attr: {
        type: "button",
        "data-pf-testid": "welcome-remind-later",
      },
    });
    laterBtn.addEventListener("click", () => {
      this._settled = true;
      this.close();
      this.opts.onRemindLater?.();
    });

    const startBtn = footer.createEl("button", {
      cls: "pf-btn pf-btn-primary mod-cta",
      text: isZh ? "开始引导设置" : "Set Up PaperForge",
      attr: {
        type: "button",
        "data-pf-testid": "welcome-start-setup",
      },
    }) as HTMLButtonElement;

    const syncStartState = () => {
      const allowed = consentCheckbox.checked;
      startBtn.disabled = !allowed;
      startBtn.setAttribute("aria-disabled", String(!allowed));
      consentHint.hidden = allowed;
      consentHint.classList.toggle("pf-is-hidden", allowed);
    };
    syncStartState();
    consentCheckbox.addEventListener("change", syncStartState);

    startBtn.addEventListener("click", () => {
      const consentDownload = consentCheckbox.checked;
      if (!consentDownload) return;
      this._settled = true;
      this.close();
      this.opts.onStartSetup?.({ consentDownload });
    });

    const appPlugin = ((
      this.app as unknown as {
        plugins?: {
          plugins?: Record<string, { layerStack?: ModalLayerStackLike }>;
        };
      }
    )?.plugins?.plugins ?? {})["paperforge"];
    const layerStack = appPlugin?.layerStack ?? null;

    this.installA11y({
      role: "dialog",
      titleId: "pf-welcome-modal-title",
      initialFocusEl: this.opts.engineInstalled ? startBtn : consentCheckbox,
      layerStack,
      layerId: "welcome-modal",
      layerPriority: LAYER_PRIORITY.modal,
      onLayerDismiss: () => this.close(),
    });
  }

  onClose(): void {
    this.cleanupA11y();
    this.contentEl.empty();
    if (!this._settled) {
      this._settled = true;
      this.opts.onRemindLater?.();
    }
  }
}

export { PaperForgeWelcomeModal as WelcomeModal };
