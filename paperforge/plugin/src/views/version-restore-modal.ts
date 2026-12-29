import { Notice, MarkdownRenderer, Component } from "obsidian";
import * as fs from "fs";
import { diffParagraphs } from "../services/version-diff";
import type {
  PaperForgeClient,
  VersionEntryDTO,
} from "../client/paperforge-client";
import { getActiveLang, t } from "../i18n";
import { formatHumanError } from "../services/feedback";
import { PaperForgeModal } from "./modals";

/* ── Version Restore Modal ── */

export class VersionRestoreModal extends PaperForgeModal {
  private versions: VersionEntryDTO[];
  private currentLabel: string;
  private paperKey: string;
  private currentPath: string;
  private restore: (
    label: string
  ) => ReturnType<PaperForgeClient["versionsRestore"]>;
  private resetLive:
    (() => ReturnType<PaperForgeClient["versionsResetLive"]>) | null;
  private restoreFeedback: string | null = null;
  private pendingRestoreVer: VersionEntryDTO | null = null;
  private pendingResetLive = false;
  private _busy = false;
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
    this.versions = Array.isArray(versions) ? versions : [];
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

  /** Presentation only: read the daemon-returned canonical artifact path. */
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

    // Cache current render content (daemon-returned canonical path)
    try {
      if (this.currentPath && fs.existsSync(this.currentPath)) {
        this.contentCache.set(
          "__current__",
          fs.readFileSync(this.currentPath, "utf-8")
        );
      }
    } catch {}

    this.renderAll();
    this.installA11y({
      role: "dialog",
      canClose: () => !this._busy,
    });
    this._a11yHandle?.focusInitial();
  }

  private renderAll(focusEntryIdx?: number) {
    const { contentEl } = this;
    const isZhVr = getActiveLang(this.app) === "zh";
    contentEl.empty();
    if (this.restoreFeedback) {
      contentEl.createEl("p", {
        cls: "pf-version-restore-status",
        text: this.restoreFeedback,
        attr: { role: "alert" },
      });
    }

    // Empty versions array guard (prevents TypeError when no backups exist)
    if (this.versions.length === 0) {
      const emptyWrap = contentEl.createDiv({ cls: "pf-vr-empty" });
      emptyWrap.createEl("h2", {
        text:
          t("ocr_ws_restore_versions") || (isZhVr ? "版本历史" : "Versions"),
      });
      emptyWrap.createEl("p", {
        cls: "paperforge-meta",
        text:
          t("ocr_ws_restore_unavailable") ||
          (isZhVr ? "暂无可恢复的备份版本" : "No backup versions available"),
      });
      const closeBtn = emptyWrap.createEl("button", {
        cls: "btn-secondary pf-vr-btn",
        attr: { type: "button" },
        text: t("nav_close") || (isZhVr ? "关闭" : "Close"),
      });
      closeBtn.addEventListener("click", () => this.close());
      return;
    }

    if (this.selectedIdx < 0 || this.selectedIdx >= this.versions.length) {
      this.selectedIdx = 0;
    }

    const layout = contentEl.createDiv({ cls: "pf-vr-layout" });
    const sidebar = layout.createDiv({ cls: "pf-vr-sidebar" });
    const preview = layout.createDiv({ cls: "pf-vr-preview" });

    // ── Sidebar ──
    sidebar.createEl("h2", {
      cls: "pf-vr-sidebar-title",
      text: t("ocr_ws_restore_versions") || "Versions",
    });
    const timeline = sidebar.createDiv({
      cls: "pf-vr-timeline",
      attr: {
        role: "listbox",
        "aria-label": t("ocr_ws_restore_versions") || "Versions",
      },
    });
    const entryEls: HTMLElement[] = [];
    this.versions.forEach((ver, i) => {
      const date = new Date(ver.created_at).toLocaleDateString();
      const isSelected = i === this.selectedIdx;
      const entry = timeline.createDiv({
        cls:
          "pf-vr-entry" +
          (isSelected ? " pf-vr-entry--active" : "") +
          (ver.label === this.currentLabel ? " pf-vr-entry--current" : ""),
        attr: {
          "data-idx": String(i),
          role: "option",
          tabindex: isSelected ? "0" : "-1",
          "aria-selected": isSelected ? "true" : "false",
        },
      });
      entryEls.push(entry);
      entry.createEl("span", { cls: "pf-vr-entry-label", text: ver.label });
      entry.createEl("span", { cls: "pf-vr-entry-date pf-tnum", text: date });
      if (ver.label === this.currentLabel)
        entry.createEl("span", {
          cls: "pf-vr-entry-badge",
          text: t("ocr_ws_restore_current") || "current",
        });
      const selectIndex = (nextIdx: number, focusTarget = false) => {
        if (this._busy) return;
        const clamped = Math.max(
          0,
          Math.min(this.versions.length - 1, nextIdx)
        );
        this.selectedIdx = clamped;
        this.pendingRestoreVer = null;
        this.pendingResetLive = false;
        this.renderAll(focusTarget ? clamped : undefined);
      };
      entry.addEventListener("click", () => selectIndex(i, false));
      entry.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          selectIndex((i + 1) % this.versions.length, true);
        } else if (ev.key === "ArrowUp") {
          ev.preventDefault();
          selectIndex(
            (i - 1 + this.versions.length) % this.versions.length,
            true
          );
        } else if (ev.key === "Home") {
          ev.preventDefault();
          selectIndex(0, true);
        } else if (ev.key === "End") {
          ev.preventDefault();
          selectIndex(this.versions.length - 1, true);
        } else if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          selectIndex(i, true);
        }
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
      cls: "pf-vr-info-meta pf-tnum",
      text: `${date} · ${sizeStr}`,
    });

    // Inline confirmation bar for version restore (eliminates modal-over-modal stacking!)
    if (
      this.pendingRestoreVer &&
      this.pendingRestoreVer.label === ver.label &&
      !isCurrent
    ) {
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
      }) as HTMLButtonElement;
      cancelBtn.disabled = this._busy;
      cancelBtn.addEventListener("click", () => {
        if (this._busy) return;
        this.pendingRestoreVer = null;
        this.renderAll();
      });
      const confirmBtn = cActions.createEl("button", {
        cls: "pf-vr-btn mod-warning pf-btn-danger",
        attr: { type: "button", "data-pf-testid": "version-restore-confirm" },
        text: this._busy
          ? isZhVr
            ? "恢复中…"
            : "Restoring…"
          : t("ocr_ws_restore_confirm_btn"),
      }) as HTMLButtonElement;
      confirmBtn.disabled = this._busy;
      confirmBtn.addEventListener("click", () => {
        if (this._busy) return;
        const target = this.pendingRestoreVer;
        if (target) void this._executeRestore(target);
      });
    }

    // Inline confirmation bar for destructive resetLive ("Restore latest auto-parsed version")
    if (this.pendingResetLive && this.resetLive) {
      const confirmBar = preview.createDiv({
        cls: "pf-inline-confirm-bar",
        attr: {
          role: "alert",
          "data-pf-testid": "version-reset-live-inline-confirm",
        },
      });
      confirmBar.createEl("span", {
        cls: "pf-inline-confirm-msg",
        text: isZhVr
          ? "确认用最新自动解析版本覆盖当前全文？当前恢复的版本标记将被清除。"
          : "Overwrite the live fulltext with the latest auto-parsed version? The current restored version pin will be cleared.",
      });
      const cActions = confirmBar.createDiv({
        cls: "pf-inline-confirm-actions",
      });
      const cancelBtn = cActions.createEl("button", {
        cls: "btn-secondary pf-vr-btn",
        text: isZhVr ? "取消" : "Cancel",
        attr: { type: "button", "data-pf-testid": "version-reset-live-cancel" },
      }) as HTMLButtonElement;
      cancelBtn.disabled = this._busy;
      cancelBtn.addEventListener("click", () => {
        if (this._busy) return;
        this.pendingResetLive = false;
        this.renderAll();
      });
      const confirmBtn = cActions.createEl("button", {
        cls: "pf-vr-btn mod-warning pf-btn-danger",
        attr: {
          type: "button",
          "data-pf-testid": "version-reset-live-confirm",
        },
        text: this._busy
          ? isZhVr
            ? "恢复中…"
            : "Restoring…"
          : isZhVr
            ? "确认覆盖恢复"
            : "Confirm Reset",
      }) as HTMLButtonElement;
      confirmBtn.disabled = this._busy;
      confirmBtn.addEventListener("click", () => {
        if (this._busy) return;
        void this._executeResetLive();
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
        attr: { type: "button" },
        text: t("ocr_ws_restore_compare") || "Compare with current",
      }) as HTMLButtonElement;
      compareBtn.disabled = this._busy;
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
          attr: { type: "button" },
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
        attr: { type: "button", "data-pf-testid": "version-restore" },
        text: t("ocr_ws_restore_btn") || "Restore this version",
      }) as HTMLButtonElement;
      restoreBtn.disabled = this._busy;
      restoreBtn.addEventListener("click", () => this.doRestore(ver));
    }
    if (this.resetLive) {
      const resetLiveBtn = actionsDiv.createEl("button", {
        cls: "btn-secondary pf-vr-btn pf-vr-reset-live-btn",
        attr: { type: "button", "data-pf-testid": "version-reset-live" },
        text: isZhVr
          ? "恢复最新解析版本"
          : "Restore latest auto-parsed version",
      }) as HTMLButtonElement;
      resetLiveBtn.disabled = this._busy;
      resetLiveBtn.addEventListener("click", () => {
        if (this._busy) return;
        this.pendingRestoreVer = null;
        this.pendingResetLive = true;
        this.renderAll();
      });
    }

    if (
      focusEntryIdx !== undefined &&
      entryEls[focusEntryIdx] &&
      typeof entryEls[focusEntryIdx].focus === "function"
    ) {
      entryEls[focusEntryIdx].focus();
    }
  }

  private doRestore(ver: VersionEntryDTO) {
    if (this._busy || ver.label === this.currentLabel) return;
    // Inline confirmation inside the same modal — never stack modal-over-modal
    this.pendingResetLive = false;
    this.pendingRestoreVer = ver;
    this.renderAll();
  }

  private async _executeRestore(ver: VersionEntryDTO): Promise<void> {
    if (this._busy || ver.label === this.currentLabel) return;
    this._busy = true;
    this.renderAll();
    try {
      const result = await this.restore(ver.label);
      this.currentLabel = result.label;
      this.pendingRestoreVer = null;
      this._busy = false;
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
          this.renderAll();
        } else {
          new Notice(message, 6000);
        }
      }
      this.onRestored?.();
    } catch (err: any) {
      this._busy = false;
      this.pendingRestoreVer = null;
      const msg = t("ocr_ws_restore_failed").replace(
        "{detail}",
        formatHumanError(err)
      );
      this.restoreFeedback = msg;
      new Notice(msg, 6000);
      if (this.contentEl.isConnected) this.renderAll();
    }
  }

  private async _executeResetLive(): Promise<void> {
    if (this._busy || !this.resetLive) return;
    this._busy = true;
    this.renderAll();
    try {
      await this.resetLive();
      this.contentCache.delete("__current__");
      this.restoreFeedback = null;
      this.pendingResetLive = false;
      this._busy = false;
      new Notice(t("ocr_ws_reset_done"));
      this.close();
      this.onRestored?.();
    } catch (err: any) {
      this._busy = false;
      this.pendingResetLive = false;
      const msg = t("ocr_ws_reset_failed").replace(
        "{detail}",
        formatHumanError(err)
      );
      this.restoreFeedback = msg;
      new Notice(msg, 6000);
      if (this.contentEl.isConnected) this.renderAll();
    }
  }

  onClose() {
    this.cleanupA11y();
    try {
      this.contentEl.empty();
    } catch {}
    this.contentCache.clear();
    this.mdComponent.unload();
  }
}
