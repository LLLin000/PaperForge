import { App } from "obsidian";
import {
  buildCompactDaemonSummary,
  buildDiagnosticsBundle,
  collectRedactedEnvironmentSummary,
  type DiagnosticsBundleResult,
} from "../services/diagnostics-bundle";
import { pfNotify } from "../services/notify";
import {
  redactSensitiveObject,
  redactSensitiveText,
  runtimeLogger,
} from "../services/runtime-logger";
import { LAYER_PRIORITY } from "../uikit/layer-stack";
import { PaperForgeModal, type ModalLayerStackLike } from "./modals";

export type FeedbackCategory = "bug" | "feature" | "fetch_ocr";

export interface FeedbackDaemonClientLike {
  diagnosticsBundle?: (params?: {
    include_vault_stats?: boolean;
    limit?: number;
  }) => Promise<unknown>;
}

export interface FeedbackModalOptions {
  pluginVersion?: string;
  daemonVersion?: string | null;
  obsidianVersion?: string | null;
  ocrConfigured?: boolean;
  ocrEngine?: string;
  fetchMode?: string;
  vaultNoteCount?: number;
  /** Optional configurable relay POST endpoint URL. Empty triggers offline `.zip` fallback. */
  relayUrl?: string;
  /** Optional write-only key sent via `X-Feedback-Key` when user configures a relay. */
  relayKey?: string;
  defaultCategory?: FeedbackCategory;
  defaultIncludeDiagnostics?: boolean;
  initialTitle?: string;
  initialDescription?: string;
  getClient?: () => FeedbackDaemonClientLike | null;
  /** Optional callback to persist offline ZIP into the Vault or OS path. */
  saveBundleToVault?: (
    filename: string,
    zipBytes: Uint8Array
  ) => Promise<string | null>;
  /** Optional custom fetch implementation (useful for tests or requestUrl bridges). */
  fetchFn?: typeof fetch;
  /** Optional host passed to `pfNotify`. */
  notifyHost?: unknown;
  onSubmitted?: (res: {
    ok: boolean;
    id?: string;
    offlineFallback?: boolean;
    filename?: string;
    savedPath?: string | null;
  }) => void;
}

const CATEGORY_LABELS: Record<FeedbackCategory, string> = {
  bug: "问题反馈",
  feature: "功能建议",
  fetch_ocr: "下载/OCR 异常",
};

function formatHumanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(0.1, bytes / 1024).toFixed(1)} KB`;
}

function humanizeBundleFileName(name: string): string {
  if (name === "report.md") return "问题说明";
  if (name === "summary.json") return "环境信息（已隐藏密钥与笔记内容）";
  if (name === "logs.txt") return "运行日志";
  if (name === "daemon-diagnostics.json") return "本地服务状态";
  if (name.startsWith("screenshot.")) return "截图附件";
  return name;
}

function mimeToScreenshotExt(mime: string): "png" | "jpg" | "webp" {
  const lower = mime.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  return "png";
}

function triggerBrowserDownload(filename: string, bytes: Uint8Array): boolean {
  try {
    if (
      typeof Blob === "undefined" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function" ||
      typeof document === "undefined"
    ) {
      return false;
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: "application/zip" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.classList.add("pf-is-hidden");
    document.body?.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore revoke failures
      }
    }, 1000);
    return true;
  } catch {
    return false;
  }
}

/**
 * In-app feedback & redacted diagnostic bundle modal.
 * Always provides an offline `.zip` fallback when no relay URL is configured
 * or when the relay is unreachable.
 */
export class FeedbackModal extends PaperForgeModal {
  private readonly opts: FeedbackModalOptions;
  private category: FeedbackCategory;
  private titleValue: string;
  private descValue: string;
  private includeDiagnostics: boolean;
  private screenshotBytes: Uint8Array | null = null;
  private screenshotExt: "png" | "jpg" | "webp" = "png";
  private screenshotObjectUrl: string | null = null;
  private daemonBundleCache: Record<string, unknown> | null = null;
  private _busy = false;
  private previewEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;

  constructor(app: App, opts: FeedbackModalOptions = {}) {
    super(app);
    this.opts = opts;
    this.category = opts.defaultCategory ?? "bug";
    this.titleValue = opts.initialTitle ?? "";
    this.descValue = opts.initialDescription ?? "";
    this.includeDiagnostics = opts.defaultIncludeDiagnostics !== false;
  }

  /** Build the current redacted diagnostics `.zip` bundle synchronously. */
  buildBundle(
    extraDaemonSummary?: Record<string, unknown> | null
  ): DiagnosticsBundleResult {
    const pluginVersion = this.opts.pluginVersion ?? "unknown";
    const recentErrs = runtimeLogger.recentErrors(10);
    const daemonData = extraDaemonSummary ?? this.daemonBundleCache;
    const daemonSummary =
      this.includeDiagnostics && daemonData
        ? buildCompactDaemonSummary(daemonData)
        : null;
    const daemonHasErrors =
      daemonSummary !== null &&
      typeof daemonSummary.recent_error_count === "number" &&
      daemonSummary.recent_error_count > 0;
    const resolvedDaemonVersion =
      this.opts.daemonVersion ??
      (daemonSummary && typeof daemonSummary.daemon_version === "string"
        ? daemonSummary.daemon_version
        : null);
    const envSummary = collectRedactedEnvironmentSummary({
      pluginVersion,
      daemonVersion: resolvedDaemonVersion,
      obsidianVersion: this.opts.obsidianVersion ?? null,
      ocrConfigured: this.opts.ocrConfigured,
      ocrEngine: this.opts.ocrEngine,
      fetchMode: this.opts.fetchMode,
      vaultNoteCount: this.opts.vaultNoteCount,
      hasErrors: recentErrs.length > 0 || daemonHasErrors,
    });

    const summaryJson: Record<string, unknown> = {
      ...envSummary,
      feedback_category: this.category,
      feedback_title: redactSensitiveText(this.titleValue.trim()).slice(0, 160),
      include_diagnostics: this.includeDiagnostics,
    };

    if (daemonSummary) {
      summaryJson.daemon_summary = daemonSummary;
    }

    const reportLines = [
      `# PaperForge 反馈单`,
      "",
      `- 类型：${CATEGORY_LABELS[this.category]} (\`${this.category}\`)`,
      `- 标题：${redactSensitiveText(this.titleValue.trim() || "（未填写标题）")}`,
      `- 版本：${pluginVersion}`,
      `- 附带诊断包：${this.includeDiagnostics ? "是" : "否"}`,
      "",
      "## 问题描述",
      redactSensitiveText(this.descValue.trim() || "（未填写详情）"),
    ];

    const logsText = this.includeDiagnostics
      ? runtimeLogger.formatAsText({ limit: 300 })
      : "";

    const extraFiles: Array<{ name: string; data: Uint8Array }> = [];
    if (this.includeDiagnostics && daemonData) {
      extraFiles.push({
        name: "daemon-diagnostics.json",
        data: Buffer.from(
          JSON.stringify(redactSensitiveObject(daemonData), null, 2),
          "utf-8"
        ),
      });
    }

    return buildDiagnosticsBundle({
      reportMarkdown: reportLines.join("\n"),
      summaryJson,
      logsText,
      screenshotBytes: this.screenshotBytes,
      screenshotExt: this.screenshotExt,
      extraFiles,
    });
  }

  private async fetchDaemonDiagnosticsSafe(): Promise<Record<
    string,
    unknown
  > | null> {
    if (!this.includeDiagnostics) return null;
    const cli = this.opts.getClient?.();
    if (!cli || typeof cli.diagnosticsBundle !== "function") return null;
    try {
      const res = await cli.diagnosticsBundle({
        include_vault_stats: true,
        limit: 200,
      });
      if (res && typeof res === "object") {
        this.daemonBundleCache = redactSensitiveObject(
          res as Record<string, unknown>
        );
        return this.daemonBundleCache;
      }
    } catch {
      // Gracefully fall back to plugin-only redacted logs when daemon is unavailable.
    }
    return null;
  }

  private refreshPreview(): void {
    if (!this.previewEl) return;
    this.previewEl.empty();

    const addRow = (
      key: string,
      val: string,
      opts?: { midTrunc?: boolean }
    ) => {
      const row = this.previewEl!.createDiv({ cls: "pf-kv-row" });
      row.createDiv({ cls: "pf-kv-key", text: key });
      const valEl = row.createDiv({ cls: "pf-kv-val" });
      const safeVal = redactSensitiveText(val);
      if (opts?.midTrunc) {
        valEl.createEl("span", {
          cls: "pf-mid-trunc",
          text: safeVal,
          attr: { title: safeVal },
        });
      } else {
        valEl.textContent = safeVal;
      }
    };

    if (!this.includeDiagnostics) {
      addRow("导出模式", "仅反馈说明（未附带诊断日志）");
      addRow("类型", CATEGORY_LABELS[this.category]);
      addRow("标题", this.titleValue.trim() || "（未填写）");
      addRow("描述", this.descValue.trim() || "（未填写）");
      return;
    }

    const bundle = this.buildBundle();
    const contents = bundle.fileNames.map(humanizeBundleFileName).join(" / ");
    const trimmedTitle = this.titleValue.trim();
    const trimmedDesc = this.descValue.trim();
    addRow("文件名", bundle.filename, { midTrunc: true });
    addRow("包含内容", contents);
    addRow("大小", `约 ${formatHumanBytes(bundle.totalBytes)}`);
    addRow("类型", CATEGORY_LABELS[this.category]);
    if (trimmedTitle) addRow("标题", trimmedTitle);
    if (trimmedDesc) addRow("描述", trimmedDesc);
    addRow("隐私保护", "已自动隐藏密钥、密码、邮箱、本地用户名与笔记正文");
  }

  private setStatus(
    msg: string,
    tone: "idle" | "ok" | "warn" | "err" = "idle"
  ): void {
    if (!this.statusEl) return;
    this.statusEl.textContent = msg;
    this.statusEl.setAttribute("data-tone", tone);
    this.statusEl.classList.toggle("is-ok", tone === "ok");
    this.statusEl.classList.toggle("is-error", tone === "err");
  }

  private revokeScreenshotUrl(): void {
    if (this.screenshotObjectUrl) {
      try {
        URL.revokeObjectURL(this.screenshotObjectUrl);
      } catch {
        // ignore
      }
      this.screenshotObjectUrl = null;
    }
  }

  private async exportOfflineZip(
    bundle: DiagnosticsBundleResult
  ): Promise<string | null> {
    let savedPath: string | null = null;
    if (typeof this.opts.saveBundleToVault === "function") {
      try {
        savedPath = await this.opts.saveBundleToVault(
          bundle.filename,
          bundle.zipBytes
        );
      } catch {
        savedPath = null;
      }
    }
    if (!savedPath) {
      const downloaded = triggerBrowserDownload(
        bundle.filename,
        bundle.zipBytes
      );
      if (downloaded) {
        savedPath = bundle.filename;
      }
    }
    return savedPath;
  }

  onOpen(): void {
    const modalShell = (this as unknown as { modalEl?: HTMLElement }).modalEl;
    modalShell?.addClass?.("pf-feedback-modal");
    modalShell?.classList?.add("pf-feedback-modal");

    const { contentEl } = this;
    contentEl.empty();
    contentEl.classList.add("pf-feedback-modal");
    contentEl.setAttribute("data-pf-testid", "feedback-modal");

    contentEl.createEl("h2", {
      attr: { id: "pf-feedback-modal-title" },
      text: "反馈问题与脱敏诊断包",
    });

    // Category selector
    const catField = contentEl.createDiv({ cls: "pf-feedback-field" });
    catField.createEl("label", {
      text: "反馈类型",
      attr: { for: "pf-feedback-category" },
    });
    const catSelect = catField.createEl("select", {
      cls: "pf-input-compact",
      attr: {
        id: "pf-feedback-category",
        "data-pf-testid": "feedback-category-select",
      },
    }) as HTMLSelectElement;
    for (const [val, label] of Object.entries(CATEGORY_LABELS) as Array<
      [FeedbackCategory, string]
    >) {
      const opt = catSelect.createEl("option", { value: val, text: label });
      if (val === this.category) opt.selected = true;
    }
    catSelect.addEventListener("change", () => {
      this.category = (catSelect.value as FeedbackCategory) || "bug";
      this.refreshPreview();
    });

    // Title
    const titleField = contentEl.createDiv({ cls: "pf-feedback-field" });
    titleField.createEl("label", {
      text: "简短标题",
      attr: { for: "pf-feedback-title" },
    });
    const titleInput = titleField.createEl("input", {
      type: "text",
      placeholder: "例如：PaddleOCR 报错 / 某校 WebVPN 无法通过网关检查",
      attr: {
        id: "pf-feedback-title",
        "data-pf-testid": "feedback-title-input",
      },
    }) as HTMLInputElement;
    titleInput.value = this.titleValue;
    titleInput.addEventListener("input", () => {
      this.titleValue = titleInput.value;
      this.refreshPreview();
    });

    // Description (supports screenshot paste!)
    const descField = contentEl.createDiv({ cls: "pf-feedback-field" });
    descField.createEl("label", {
      text: "问题描述（可直接 Ctrl+V 粘贴截图）",
      attr: { for: "pf-feedback-desc" },
    });
    const descArea = descField.createEl("textarea", {
      cls: "pf-feedback-textarea",
      placeholder: "请描述你做了什么、预期结果和实际报错…",
      attr: {
        id: "pf-feedback-desc",
        rows: "3",
        "data-pf-testid": "feedback-desc-textarea",
      },
    }) as HTMLTextAreaElement;
    descArea.value = this.descValue;
    descArea.addEventListener("input", () => {
      this.descValue = descArea.value;
      this.refreshPreview();
    });

    // Screenshot preview slot
    const shotWrap = contentEl.createDiv({
      cls: "pf-feedback-screenshot",
      attr: { "data-pf-testid": "feedback-screenshot-wrap" },
    });
    const renderScreenshot = () => {
      shotWrap.empty();
      if (!this.screenshotBytes) return;
      shotWrap.createEl("span", {
        text: `已附带截图（screenshot.${this.screenshotExt} · ${Math.max(1, Math.round(this.screenshotBytes.byteLength / 1024))} KB）`,
      });
      if (this.screenshotObjectUrl) {
        shotWrap.createEl("img", {
          attr: {
            src: this.screenshotObjectUrl,
            alt: "反馈截图预览",
          },
        });
      }
      const clearBtn = shotWrap.createEl("button", {
        cls: "pf-set-btn is-ghost",
        text: "移除截图",
        attr: { type: "button", "data-pf-testid": "feedback-screenshot-clear" },
      });
      clearBtn.addEventListener("click", () => {
        this.revokeScreenshotUrl();
        this.screenshotBytes = null;
        renderScreenshot();
        this.refreshPreview();
      });
    };

    const handlePaste = (ev: ClipboardEvent) => {
      const items = ev.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item.type.startsWith("image/")) continue;
        const file = item.getAsFile?.();
        if (!file) continue;
        ev.preventDefault();
        const ext = mimeToScreenshotExt(item.type);
        void file.arrayBuffer().then((buf) => {
          this.revokeScreenshotUrl();
          this.screenshotBytes = new Uint8Array(buf);
          this.screenshotExt = ext;
          try {
            if (typeof URL.createObjectURL === "function") {
              this.screenshotObjectUrl = URL.createObjectURL(file);
            }
          } catch {
            this.screenshotObjectUrl = null;
          }
          renderScreenshot();
          this.refreshPreview();
          this.setStatus("已粘贴截图附件。", "ok");
        });
        break;
      }
    };
    contentEl.addEventListener("paste", handlePaste);

    // Diagnostics toggle
    const diagField = contentEl.createDiv({ cls: "pf-feedback-field" });
    const diagLabel = diagField.createEl("label");
    const diagCheckbox = diagLabel.createEl("input", {
      type: "checkbox",
      attr: { "data-pf-testid": "feedback-include-diagnostics" },
    }) as HTMLInputElement;
    diagCheckbox.checked = this.includeDiagnostics;
    diagLabel.createEl("span", {
      text: "附带脱敏诊断包（日志 + 环境摘要，不含笔记正文/密钥/密码）",
    });
    diagCheckbox.addEventListener("change", () => {
      this.includeDiagnostics = diagCheckbox.checked;
      this.refreshPreview();
    });

    // Live redacted metadata preview
    this.previewEl = contentEl.createDiv({
      cls: "pf-kv-grid",
      attr: {
        role: "region",
        "aria-label": "将生成的脱敏诊断包内容预览",
        "data-pf-testid": "feedback-preview",
      },
    });
    this.refreshPreview();

    // Status line
    this.statusEl = contentEl.createDiv({
      cls: "pf-feedback-status",
      attr: {
        role: "status",
        "aria-live": "polite",
        "data-pf-testid": "feedback-status",
      },
    });

    const hasRelay = Boolean(String(this.opts.relayUrl ?? "").trim());

    // Actions (sticky footer — offline helper sits inside so it is never clipped)
    const actions = contentEl.createDiv({ cls: "pf-feedback-actions" });

    if (!hasRelay) {
      actions.createDiv({
        cls: "pf-feedback-status",
        text: "当前为离线模式：点击生成压缩包后，可发给开发者或提交到 GitHub Issues",
        attr: { "data-pf-testid": "feedback-offline-hint" },
      });
    }

    const downloadBtn = hasRelay
      ? (actions.createEl("button", {
          cls: "pf-set-btn is-ghost",
          text: "下载脱敏诊断包 (.zip)",
          attr: { type: "button", "data-pf-testid": "feedback-download-zip" },
        }) as HTMLButtonElement)
      : null;

    const submitBtn = actions.createEl("button", {
      cls: "pf-set-btn mod-cta",
      text: hasRelay ? "发送反馈" : "保存诊断包 (.zip)",
      attr: { type: "button", "data-pf-testid": "feedback-submit-btn" },
    }) as HTMLButtonElement;

    const setBusy = (busy: boolean) => {
      this._busy = busy;
      if (downloadBtn) downloadBtn.disabled = busy;
      submitBtn.disabled = busy;
    };

    downloadBtn?.addEventListener("click", () => {
      if (this._busy) return;
      setBusy(true);
      this.setStatus("正在生成脱敏诊断包…", "idle");
      void this.fetchDaemonDiagnosticsSafe()
        .then((daemonData) => {
          const bundle = this.buildBundle(daemonData);
          this.refreshPreview();
          return this.exportOfflineZip(bundle).then((savedPath) => ({
            bundle,
            savedPath,
          }));
        })
        .then(({ bundle, savedPath }) => {
          if (savedPath) {
            const msg = `已保存脱敏诊断包：${savedPath}（${formatHumanBytes(bundle.totalBytes)}）`;
            this.setStatus(msg, "ok");
            pfNotify(this.opts.notifyHost ?? this.app, msg, 5000);
          } else {
            const msg = `已生成脱敏诊断包：${bundle.filename}（${formatHumanBytes(bundle.totalBytes)}）`;
            this.setStatus(msg, "warn");
            pfNotify(this.opts.notifyHost ?? this.app, msg, 5000);
          }
          this.opts.onSubmitted?.({
            ok: true,
            offlineFallback: true,
            filename: bundle.filename,
            savedPath,
          });
        })
        .catch(() => {
          this.setStatus("生成诊断包失败，请稍后重试。", "err");
        })
        .finally(() => setBusy(false));
    });

    submitBtn.addEventListener("click", () => {
      if (this._busy) return;
      setBusy(true);
      const relayUrl = String(this.opts.relayUrl ?? "").trim();
      void (async () => {
        const daemonData = await this.fetchDaemonDiagnosticsSafe();
        const bundle = this.buildBundle(daemonData);
        this.refreshPreview();

        if (!relayUrl) {
          const savedPath = await this.exportOfflineZip(bundle);
          const msg = savedPath
            ? `已保存脱敏诊断包：${savedPath}（${formatHumanBytes(bundle.totalBytes)}）`
            : `已生成离线诊断包：${bundle.filename}（${formatHumanBytes(bundle.totalBytes)}）`;
          this.setStatus(msg, "ok");
          pfNotify(this.opts.notifyHost ?? this.app, msg, 6000);
          this.opts.onSubmitted?.({
            ok: true,
            offlineFallback: true,
            filename: bundle.filename,
            savedPath,
          });
          return;
        }

        this.setStatus("正在上传脱敏反馈包…", "idle");
        try {
          const fetchImpl =
            this.opts.fetchFn ??
            (typeof fetch === "function" ? fetch : undefined);
          if (!fetchImpl) {
            throw new Error("当前环境不支持网络上传");
          }
          const copy = new Uint8Array(bundle.zipBytes.byteLength);
          copy.set(bundle.zipBytes);
          const form = new FormData();
          form.append(
            "bundle",
            new Blob([copy.buffer], { type: "application/zip" }),
            bundle.filename
          );
          form.append("category", this.category);
          form.append("version", this.opts.pluginVersion ?? "unknown");
          form.append(
            "platform",
            typeof process !== "undefined" ? process.platform : "unknown"
          );
          form.append("title", redactSensitiveText(this.titleValue.trim()));
          form.append(
            "summary",
            redactSensitiveText(this.descValue.trim()).slice(0, 360)
          );
          form.append("include_diagnostics", String(this.includeDiagnostics));

          const headers: Record<string, string> = {};
          const relayKey = String(this.opts.relayKey ?? "").trim();
          if (relayKey) {
            headers["X-Feedback-Key"] = relayKey;
          }

          const resp = await fetchImpl(relayUrl, {
            method: "POST",
            headers,
            body: form,
          });
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }
          let id = "";
          try {
            const payload = (await resp.json()) as { id?: string };
            id = String(payload?.id ?? "");
          } catch {
            id = "";
          }
          const msg = id
            ? `反馈已发送（编号：${id}）`
            : "反馈已发送，感谢反馈！";
          this.setStatus(msg, "ok");
          pfNotify(this.opts.notifyHost ?? this.app, msg, 5000);
          this.opts.onSubmitted?.({ ok: true, id, offlineFallback: false });
          this.close();
        } catch (err) {
          const savedPath = await this.exportOfflineZip(bundle);
          const reason = err instanceof Error ? err.message : String(err ?? "");
          const msg = savedPath
            ? `在线发送失败（${reason}），已自动导出离线诊断包：${savedPath}`
            : `在线发送失败（${reason}），请点击「下载脱敏诊断包 (.zip)」手动发送。`;
          this.setStatus(msg, "warn");
          pfNotify(this.opts.notifyHost ?? this.app, msg, 6000);
          this.opts.onSubmitted?.({
            ok: false,
            offlineFallback: true,
            filename: bundle.filename,
            savedPath,
          });
        }
      })().finally(() => setBusy(false));
    });

    // Best-effort prefetch of daemon diagnostics to enrich live preview
    if (this.includeDiagnostics) {
      void this.fetchDaemonDiagnosticsSafe().then((d) => {
        if (d) this.refreshPreview();
      });
    }

    const appPlugin = ((
      this.app as unknown as {
        plugins?: {
          plugins?: Record<string, { layerStack?: ModalLayerStackLike }>;
        };
      }
    )?.plugins?.plugins ?? {})["paperforge"];
    this.installA11y({
      role: "dialog",
      titleId: "pf-feedback-modal-title",
      initialFocusEl: titleInput,
      canClose: () => !this._busy,
      layerStack: appPlugin?.layerStack ?? null,
      layerId: "pf-feedback-modal",
      layerPriority: LAYER_PRIORITY.modal,
      onLayerDismiss: () => {
        if (!this._busy) this.close();
      },
    });
  }

  onClose(): void {
    this.revokeScreenshotUrl();
    this.cleanupA11y();
    this.contentEl.empty();
  }
}
