import { App } from "obsidian";
import { sanitizeApiKeyInput } from "../services/feedback";
import { pfNotify } from "../services/notify";
import { LAYER_PRIORITY } from "../uikit/layer-stack";
import { PaperForgeModal, type ModalLayerStackLike } from "./modals";

const PADDLEOCR_TOKEN_PAGE_URL =
  "https://aistudio.baidu.com/account/accessToken";

export interface QuickKeyModalOptions {
  /** Existing masked hint or whether a token is already saved. */
  hasExistingToken?: boolean;
  /** Persist the sanitized token. Throw an Error with plain message on failure. */
  onSaveToken: (sanitizedToken: string) => Promise<void> | void;
  /** Optional hook to open external URL (defaults to `window.open`). */
  openExternalUrl?: (url: string) => void;
  /** Optional plugin-like host passed to `pfNotify`. */
  notifyHost?: unknown;
}

/**
 * 60-second PaddleOCR Access Token quick setup modal.
 * Sanitizes pasted input via `sanitizeApiKeyInput` before saving.
 */
export class QuickKeyModal extends PaperForgeModal {
  private readonly opts: QuickKeyModalOptions;
  private _saving = false;

  constructor(app: App, opts: QuickKeyModalOptions) {
    super(app);
    this.opts = opts;
  }

  onOpen(): void {
    const modalShell = (this as unknown as { modalEl?: HTMLElement }).modalEl;
    modalShell?.addClass?.("pf-quick-key-modal");
    modalShell?.classList?.add("pf-quick-key-modal");

    const { contentEl } = this;
    contentEl.empty();
    contentEl.classList.add("pf-quick-key-modal");
    contentEl.setAttribute("data-pf-testid", "quick-key-modal");

    contentEl.createEl("h2", {
      attr: { id: "pf-quick-key-modal-title" },
      text: "60 秒配置免费 OCR 令牌（PaddleOCR）",
    });

    const steps = contentEl.createDiv({ cls: "pf-quick-key-steps" });
    const step1 = steps.createEl("p");
    step1.createEl("span", {
      text: "1. 登录百度 AI Studio 获取免费 Access Token（每日自带免费额度）：",
    });
    const link = step1.createEl("a", {
      cls: "pf-help-link",
      text: "打开令牌页面",
      href: PADDLEOCR_TOKEN_PAGE_URL,
      attr: {
        target: "_blank",
        rel: "noopener noreferrer",
        "data-pf-testid": "quick-key-open-portal",
      },
    });
    link.addEventListener("click", (ev) => {
      if (this.opts.openExternalUrl) {
        ev.preventDefault();
        this.opts.openExternalUrl(PADDLEOCR_TOKEN_PAGE_URL);
      }
    });

    steps.createEl("p", {
      text: "2. 复制你的 Access Token 并粘贴到下方（若带 Bearer 前缀、引号或换行空格，会自动清洗）。",
    });
    steps.createEl("p", {
      text: "3. 点击保存后即可在扫描件、公式与复杂排版 PDF 上使用云端 PaddleOCR；纯文字原生 PDF 仍可随时切回本地免费 native_pdf。",
    });

    const input = contentEl.createEl("input", {
      cls: "pf-quick-key-input",
      type: "password",
      placeholder: this.opts.hasExistingToken
        ? "已保存令牌，粘贴新令牌即可覆盖"
        : "在此粘贴 PaddleOCR Access Token",
      attr: {
        autocomplete: "off",
        spellcheck: "false",
        "aria-label": "PaddleOCR Access Token",
        "data-pf-testid": "quick-key-input",
      },
    }) as HTMLInputElement;

    const statusEl = contentEl.createDiv({
      cls: "pf-quick-key-status",
      attr: {
        role: "status",
        "aria-live": "polite",
        "data-pf-testid": "quick-key-status",
      },
    });

    const setStatus = (msg: string, tone: "idle" | "ok" | "err" = "idle") => {
      statusEl.textContent = msg;
      statusEl.setAttribute("data-tone", tone);
    };

    const actions = contentEl.createDiv({ cls: "pf-quick-key-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "pf-set-btn is-ghost",
      text: "取消",
      attr: { type: "button", "data-pf-testid": "quick-key-cancel" },
    });
    cancelBtn.addEventListener("click", () => {
      if (!this._saving) this.close();
    });

    const saveBtn = actions.createEl("button", {
      cls: "pf-set-btn mod-cta",
      text: "清洗并保存令牌",
      attr: { type: "button", "data-pf-testid": "quick-key-save" },
    }) as HTMLButtonElement;

    const submit = async () => {
      if (this._saving) return;
      const sanitized = sanitizeApiKeyInput(input.value);
      if (!sanitized) {
        setStatus("请先粘贴有效的 PaddleOCR Access Token。", "err");
        return;
      }
      this._saving = true;
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      setStatus("正在安全保存令牌…", "idle");
      try {
        await this.opts.onSaveToken(sanitized);
        input.value = "";
        setStatus("已清洗并保存 PaddleOCR 令牌。", "ok");
        pfNotify(
          this.opts.notifyHost ?? this.app,
          "已保存 PaddleOCR 令牌",
          4000
        );
        this.close();
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : String(err ?? "保存失败");
        setStatus(`保存失败：${msg}`, "err");
      } finally {
        this._saving = false;
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    };

    saveBtn.addEventListener("click", () => {
      void submit();
    });
    input.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void submit();
      }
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
      titleId: "pf-quick-key-modal-title",
      initialFocusEl: input,
      canClose: () => !this._saving,
      layerStack: appPlugin?.layerStack ?? null,
      layerId: "pf-quick-key-modal",
      layerPriority: LAYER_PRIORITY.modal,
      onLayerDismiss: () => {
        if (!this._saving) this.close();
      },
    });
  }

  onClose(): void {
    this.cleanupA11y();
    this.contentEl.empty();
  }
}
