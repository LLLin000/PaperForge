import { Modal, Notice, MarkdownRenderer, Component } from "obsidian";
import * as fs from "fs";
import { diffParagraphs } from "../services/version-diff";
import type {
  PaperForgeClient,
  VersionEntryDTO,
} from "../client/paperforge-client";
import { t } from "../i18n";
import { formatHumanError } from "../services/feedback";

/* ── Version Restore Modal ── */

interface VersionEntry {
  label: string;
  created_at: string;
  source: string;
  renderer_version?: string;
  fulltext_size: number;
}

export class VersionRestoreModal extends Modal {
  private versions: VersionEntryDTO[];
  private currentLabel: string;
  private paperKey: string;
  private currentPath: string;
  private restore: (
    label: string
  ) => ReturnType<PaperForgeClient["versionsRestore"]>;
  private resetLive:
    | (() => ReturnType<PaperForgeClient["versionsResetLive"]>)
    | null;
  private restoreFeedback: string | null = null;
  private pendingRestoreVer: VersionEntryDTO | null = null;
  private selectedIdx: number = 0;
  private onRestored: (() => void) | null;
  private contentCache: Map<string, string> = new Map();
  private mdComponent: Component;

  constructor(
    app: any,
    paperKey: string,
    versions: VersionEntryDTO[],
    currentLabel: string,
    currentPath: string,
    restore: (label: string) => ReturnType<PaperForgeClient["versionsRestore"]>,
    onRestored?: () => void,
    resetLive?: () => ReturnType<PaperForgeClient["versionsResetLive"]>,
    previewContentByLabel?: Record<string, string>
  ) {
    super(app);
    this.paperKey = paperKey;
    this.versions = versions;
    this.currentLabel = currentLabel;
    this.currentPath = currentPath;
    this.restore = restore;
    this.resetLive = resetLive ?? null;
    this.onRestored = onRestored ?? null;
    this.mdComponent = new Component();
    this.mdComponent.load();
    if (previewContentByLabel) {
      for (const [k, v] of Object.entries(previewContentByLabel)) {
        this.contentCache.set(k, v);
      }
      if (currentLabel && previewContentByLabel[currentLabel]) {
        this.contentCache.set(
          "__current__",
          previewContentByLabel[currentLabel]
        );
      }
    }
  }

  /** Presentation only: read the Python-returned canonical artifact path. */
  private getContent(label: string): string {
    const cached = this.contentCache.get(label);
    if (cached !== undefined) return cached;
    try {
      const entry = this.versions.find((v) => v.label === label);
      const fp = entry?.source_path ?? "";
      if (fp && fs.existsSync(fp)) {
        const text = fs.readFileSync(fp, "utf-8");
        this.contentCache.set(label, text);
        return text;
      }
    } catch {}
    this.contentCache.set(label, "");
    return "";
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("paperforge-modal");
    try {
      // Only widen the inner .modal, NOT .modal-container (which is fullscreen overlay)
      const innerModal = contentEl.closest(".modal") as HTMLElement;
      if (innerModal) innerModal.classList.add("pf-modal-wide");
    } catch {}

    // Cache current render content (Python-returned canonical path)
    try {
      if (this.currentPath && fs.existsSync(this.currentPath)) {
        this.contentCache.set(
          "__current__",
          fs.readFileSync(this.currentPath, "utf-8")
        );
      }
    } catch {}

    this.renderAll();
  }

  private renderAll() {
    const { contentEl } = this;
    contentEl.empty();
    if (this.restoreFeedback) {
      contentEl.createEl("p", {
        cls: "pf-version-restore-status",
        text: this.restoreFeedback,
        attr: { role: "alert" },
      });
    }

    const layout = contentEl.createDiv({ cls: "pf-vr-layout" });
    const sidebar = layout.createDiv({ cls: "pf-vr-sidebar" });
    const preview = layout.createDiv({ cls: "pf-vr-preview" });

    // ── Sidebar ──
    sidebar.createEl("div", {
      cls: "pf-vr-sidebar-title",
      text: t("ocr_ws_restore_versions") || "Versions",
    });
    const timeline = sidebar.createDiv({ cls: "pf-vr-timeline" });
    this.versions.forEach((ver, i) => {
      const date = new Date(ver.created_at).toLocaleDateString();
      const entry = timeline.createDiv({
        cls:
          "pf-vr-entry" +
          (i === this.selectedIdx ? " pf-vr-entry--active" : "") +
          (ver.label === this.currentLabel ? " pf-vr-entry--current" : ""),
        attr: { "data-idx": String(i) },
      });
      entry.createEl("span", { cls: "pf-vr-entry-label", text: ver.label });
      entry.createEl("span", { cls: "pf-vr-entry-date", text: date });
      if (ver.label === this.currentLabel)
        entry.createEl("span", {
          cls: "pf-vr-entry-badge",
          text: t("ocr_ws_restore_current") || "current",
        });
      entry.addEventListener("click", () => {
        this.selectedIdx = i;
        this.pendingRestoreVer = null;
        this.renderAll();
      });
    });

    // ── Preview ──
    const ver = this.versions[this.selectedIdx];
    const isCurrent = ver.label === this.currentLabel;

    const toolbar = preview.createDiv({ cls: "pf-vr-toolbar" });
    const info = toolbar.createDiv({ cls: "pf-vr-info" });
    const actionsDiv = toolbar.createDiv({ cls: "pf-vr-actions" });

    const date = new Date(ver.created_at).toLocaleString();
    const sizeStr =
      ver.fulltext_size > 1024
        ? (ver.fulltext_size / 1024).toFixed(0) + "KB"
        : ver.fulltext_size + "B";
    info.empty();
    info.createEl("strong", { text: ver.label });
    if (isCurrent) {
      info.appendChild(document.createTextNode(" "));
      info.createEl("span", {
        cls: "pf-vr-current-tag",
        text: t("ocr_ws_restore_current") || "current",
      });
    }
    info.createEl("br");
    info.createEl("span", {
      cls: "pf-vr-info-meta",
      text: `${date} · ${sizeStr}`,
    });

    // Inline confirmation bar (eliminates modal-over-modal stacking!)
    if (
      this.pendingRestoreVer &&
      this.pendingRestoreVer.label === ver.label &&
      !isCurrent
    ) {
      const isZhVr = t("nav_close") === "关闭";
      const confirmBar = preview.createDiv({
        cls: "pf-inline-confirm-bar",
        attr: {
          role: "alert",
          "data-pf-testid": "version-restore-inline-confirm",
        },
      });
      confirmBar.createEl("span", {
        cls: "pf-inline-confirm-msg",
        text: t("ocr_ws_restore_confirm_body"),
      });
      const cActions = confirmBar.createDiv({
        cls: "pf-inline-confirm-actions",
      });
      const cancelBtn = cActions.createEl("button", {
        cls: "btn-secondary pf-vr-btn",
        text: isZhVr ? "取消" : "Cancel",
        attr: { type: "button" },
      });
      cancelBtn.addEventListener("click", () => {
        this.pendingRestoreVer = null;
        this.renderAll();
      });
      const confirmBtn = cActions.createEl("button", {
        cls: "btn-primary pf-vr-btn mod-warning",
        attr: { type: "button", "data-pf-testid": "version-restore-confirm" },
        text: t("ocr_ws_restore_confirm_btn"),
      });
      confirmBtn.addEventListener("click", () => {
        const target = this.pendingRestoreVer;
        this.pendingRestoreVer = null;
        if (target) void this._executeRestore(target);
      });
    }

    const contentArea = preview.createDiv({ cls: "pf-vr-content" });
    const diffArea = preview.createDiv({ cls: "pf-vr-diff" });
    MarkdownRenderer.render(
      this.app,
      this.getContent(ver.label),
      contentArea,
      ver.source_path ?? "",
      this.mdComponent
    );
    diffArea.classList.add("pf-is-hidden");

    if (!isCurrent) {
      const compareBtn = actionsDiv.createEl("button", {
        cls: "btn-secondary pf-vr-btn",
        text: t("ocr_ws_restore_compare") || "Compare with current",
      });
      compareBtn.addEventListener("click", () => {
        const textA = this.getContent("__current__");
        const textB = this.getContent(ver.label);
        contentArea.classList.add("pf-is-hidden");
        diffArea.classList.remove("pf-is-hidden");
        diffArea.empty();
        const hdr = diffArea.createEl("div", { cls: "pf-vr-diff-header" });
        hdr.setText(
          (t("ocr_ws_restore_diff_title") || "Changes from current").replace(
            "{v}",
            ver.label
          )
        );
        const body = diffArea.createEl("div", { cls: "pf-vr-diff-body" });
        const diffs = diffParagraphs(textA, textB);
        for (const d of diffs) {
          const line = body.createEl("div", {
            cls: "pf-vr-diff-line pf-vr-diff-" + d.type,
          });
          line.createEl("span", {
            cls: "pf-vr-diff-prefix",
            text:
              d.type === "added"
                ? "+ "
                : d.type === "removed"
                  ? "\u2212 "
                  : "  ",
          });
          line.createEl("span", {
            cls: "pf-vr-diff-text",
            text: d.text.slice(0, 200) + (d.text.length > 200 ? "\u2026" : ""),
          });
        }
        if (diffs.length === 0)
          body.createEl("div", {
            cls: "pf-vr-diff-empty",
            text: t("ocr_ws_restore_no_diff") || "No differences",
          });
        const backBtn = diffArea.createEl("button", {
          cls: "btn-secondary pf-vr-btn",
          text: t("ocr_ws_restore_back") || "Back",
        });
        backBtn.addEventListener("click", () => {
          contentArea.classList.remove("pf-is-hidden");
          diffArea.classList.add("pf-is-hidden");
          diffArea.empty();
        });
      });

      const restoreBtn = actionsDiv.createEl("button", {
        cls: "btn-primary pf-vr-btn",
        attr: { "data-pf-testid": "version-restore" },
        text: t("ocr_ws_restore_btn") || "Restore this version",
      });
      restoreBtn.addEventListener("click", () => this.doRestore(ver));
    }
    if (this.resetLive) {
      const isZhVr = t("nav_close") === "关闭";
      const resetLiveBtn = actionsDiv.createEl("button", {
        cls: "btn-secondary pf-vr-btn pf-vr-reset-live-btn",
        attr: { "data-pf-testid": "version-reset-live" },
        text: isZhVr ? "恢复最新解析版本" : "Restore latest auto-parsed version",
      });
      resetLiveBtn.addEventListener("click", () => {
        void this._executeResetLive();
      });
    }
  }

  private doRestore(ver: VersionEntryDTO) {
    if (ver.label === this.currentLabel) return;
    // Inline confirmation inside the same modal — never stack modal-over-modal
    this.pendingRestoreVer = ver;
    this.renderAll();
  }

  private async _executeRestore(ver: VersionEntryDTO): Promise<void> {
    if (ver.label === this.currentLabel) return;
    try {
      // Python owns the copy AND the restore-provenance mutation.
      const result = await this.restore(ver.label);
      this.currentLabel = result.label;
      if (result.provenance_persisted) {
        this.restoreFeedback = null;
        new Notice(
          t("ocr_ws_detail_restore_done").replace("{label}", ver.label)
        );
        this.close();
      } else {
        const message = t("version_restore_partial").replace(
          "{label}",
          ver.label
        );
        this.restoreFeedback = message;
        this.contentCache.delete("__current__");
        this.contentCache.delete(ver.label);
        if (this.contentEl.isConnected) {
          this.onOpen();
        } else {
          new Notice(message, 6000);
        }
      }
      this.onRestored?.();
    } catch (err: any) {
      new Notice(
        t("ocr_ws_restore_failed").replace("{detail}", formatHumanError(err)),
        6000
      );
    }
  }

  private async _executeResetLive(): Promise<void> {
    if (!this.resetLive) return;
    try {
      await this.resetLive();
      this.contentCache.delete("__current__");
      this.restoreFeedback = null;
      new Notice(t("ocr_ws_reset_done"));
      this.close();
      this.onRestored?.();
    } catch (err: any) {
      new Notice(
        t("ocr_ws_reset_failed").replace("{detail}", formatHumanError(err)),
        6000
      );
    }
  }

  onClose() {
    try {
      this.contentEl.empty();
    } catch {}
    this.contentCache.clear();
    this.mdComponent.unload();
  }
}
