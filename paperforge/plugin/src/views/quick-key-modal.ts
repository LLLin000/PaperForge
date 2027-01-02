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
  /** Optional callback fired right after `onSaveToken` succeeds (e.g. to refresh underlying guide badge). */
  onSaved?: () => void;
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
      text: "配置免费 OCR 密钥（Access Token）",
    });

    const steps = contentEl.createDiv({ cls: "pf-quick-key-steps" });
    const step1 = steps.createEl("p");
    step1.createEl("span", {
      text: "1. 登录百度 AI Studio 获取每日免费额度：",
    });
    const link = step1.createEl("a", {
      cls: "pf-help-link",
      text: "前往百度 AI Studio 复制 Access Token ↗",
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
      text: "2. 直接复制粘贴到下方输入框，点击保存即可自动去除多余空格。",
    });
    steps.createEl("p", {
      cls: "setting-item-description",
      text: "隐私说明：密钥仅保存在本机系统钥匙串中，不会上传或写入笔记文件。",
    });

    const input = contentEl.createEl("input", {
      cls: "pf-quick-key-input",
      type: "password",
      placeholder: this.opts.hasExistingToken
        ? "已保存密钥，粘贴新密钥即可覆盖"
        : "在此粘贴免费 OCR 密钥（Access Token）",
      attr: {
        autocomplete: "off",
        spellcheck: "false",
        "aria-label": "免费 OCR 密钥（Access Token）",
        "data-pf-testid": "quick-key-input",
      },
    }) as HTMLInputElement;

    const inlineErrEl = contentEl.createDiv({
      cls: "pf-inline-err pf-is-hidden",
      attr: {
        id: "pf-quick-key-inline-err",
        role: "alert",
        "data-pf-testid": "quick-key-inline-err",
      },
    });
    inlineErrEl.hidden = true;

    const setInlineErr = (msg: string) => {
      const hasErr = Boolean(msg);
      inlineErrEl.textContent = msg;
      inlineErrEl.hidden = !hasErr;
      inlineErrEl.classList.toggle("pf-is-hidden", !hasErr);
      if (hasErr) {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", "pf-quick-key-inline-err");
      } else {
        input.removeAttribute("aria-invalid");
        input.removeAttribute("aria-describedby");
      }
    };

    input.addEventListener("input", () => {
      if (!inlineErrEl.hidden) {
        setInlineErr("");
      }
    });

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
      statusEl.classList.toggle("is-ok", tone === "ok");
      statusEl.classList.toggle("is-error", tone === "err");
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
      cls: "pf-set-btn mod-cta pf-loading-btn",
      attr: { type: "button", "data-pf-testid": "quick-key-save" },
    }) as HTMLButtonElement;
    saveBtn.createEl("span", { text: "保存密钥" });

    const submit = async () => {
      if (this._saving) return;
      const sanitized = sanitizeApiKeyInput(input.value);
      if (!sanitized) {
        setInlineErr("请先粘贴有效的免费 OCR 密钥（Access Token）。");
        setStatus("", "idle");
        input.focus();
        return;
      }
      if (/\s/.test(sanitized)) {
        setInlineErr(
          "密钥格式有误，请只粘贴 Access Token 本身（不含空格或说明文字）。"
        );
        setStatus("", "idle");
        input.focus();
        return;
      }
      setInlineErr("");
      this._saving = true;
      saveBtn.disabled = true;
      saveBtn.classList.add("is-loading");
      saveBtn.setAttribute("aria-busy", "true");
      cancelBtn.disabled = true;
      setStatus("正在安全保存到本机钥匙串…", "idle");
      try {
        await this.opts.onSaveToken(sanitized);
        input.value = "";
        setStatus("已保存免费 OCR 密钥。", "ok");
        this.opts.onSaved?.();
        pfNotify(this.opts.notifyHost ?? this.app, "已保存免费 OCR 密钥", 4000);
        this.close();
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : String(err ?? "保存失败");
        setStatus(`保存失败：${msg}`, "err");
      } finally {
        this._saving = false;
        saveBtn.disabled = false;
        saveBtn.classList.remove("is-loading");
        saveBtn.removeAttribute("aria-busy");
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
