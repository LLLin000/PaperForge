import { Modal, App } from "obsidian";
import { pfNotify } from "../services/notify";
import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import { getActiveLang, t } from "../i18n";
import { formatHumanError } from "../services/feedback";
import { PaperForgeSettings } from "../constants";
import type { PythonResult } from "../services/python-bridge";
import { getVisibleFocusable, trapModalFocus } from "../uikit/focus-trap";

export { getVisibleFocusable, trapModalFocus };

// ── Shared Modal A11y Lifecycle ──

export interface ModalLayerStackLike {
  register?: (
    id: string,
    onDismiss: () => void,
    priorityOrOpts?:
      | "inline"
      | "popover"
      | "drawer"
      | "lightbox"
      | "modal"
      | number
      | {
          priority?:
            | "inline"
            | "popover"
            | "drawer"
            | "lightbox"
            | "modal"
            | number;
          element?: HTMLElement;
        }
  ) => void;
  unregister?: (id: string) => void;
}

export interface ModalA11yOptions {
  role?: "dialog" | "alertdialog";
  titleId?: string;
  returnFocusEl?: HTMLElement | null;
  fallbackFocusId?: string;
  initialFocusEl?: HTMLElement | null;
  canClose?: () => boolean;
  onBlockedClose?: () => void;
  layerStack?: ModalLayerStackLike | null;
  layerId?: string;
  layerPriority?: number;
  onLayerDismiss?: () => void;
}

export interface ModalA11yHandle {
  focusInitial: (el?: HTMLElement | null) => void;
  cleanup: () => void;
}

export function installModalA11y(
  contentEl: HTMLElement,
  opts: ModalA11yOptions = {}
): ModalA11yHandle {
  const doc = contentEl.ownerDocument || document;
  const role = opts.role ?? "dialog";
  contentEl.setAttribute("role", role);
  contentEl.setAttribute("aria-modal", "true");

  const heading = contentEl.querySelector<HTMLElement>("h1, h2, h3");
  if (opts.titleId) {
    if (heading && !heading.id) heading.id = opts.titleId;
    contentEl.setAttribute("aria-labelledby", opts.titleId);
  } else if (heading) {
    if (!heading.id) {
      heading.id = `pf-modal-title-${Math.random().toString(36).slice(2, 9)}`;
    }
    contentEl.setAttribute("aria-labelledby", heading.id);
  }

  const returnFocusEl =
    opts.returnFocusEl !== undefined
      ? opts.returnFocusEl
      : (doc.activeElement as HTMLElement | null);

  const inertedEls: HTMLElement[] = [];
  const modalContainer =
    typeof contentEl.closest === "function"
      ? (contentEl.closest(".modal-container") as HTMLElement | null)
      : null;
  if (modalContainer?.parentElement) {
    for (const child of Array.from(modalContainer.parentElement.children)) {
      if (child !== modalContainer && !child.hasAttribute("inert")) {
        child.setAttribute("inert", "");
        inertedEls.push(child as HTMLElement);
      }
    }
  }

  const onTrapKeydown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    trapModalFocus(contentEl, e);
  };
  contentEl.addEventListener("keydown", onTrapKeydown);

  const onGuardEsc = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" && opts.canClose && !opts.canClose()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      opts.onBlockedClose?.();
    }
  };
  const onGuardBackdrop = (e: MouseEvent) => {
    if (!opts.canClose || opts.canClose()) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (
      target.classList.contains("modal-bg") ||
      Boolean(target.closest(".modal-close-button"))
    ) {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      opts.onBlockedClose?.();
    }
  };
  const backdropGuardHost: Document | HTMLElement = modalContainer ?? doc;
  if (opts.canClose) {
    doc.addEventListener("keydown", onGuardEsc, true);
    backdropGuardHost.addEventListener(
      "mousedown",
      onGuardBackdrop as EventListener,
      true
    );
    backdropGuardHost.addEventListener(
      "click",
      onGuardBackdrop as EventListener,
      true
    );
  }

  if (opts.layerStack && opts.layerId && opts.onLayerDismiss) {
    const ls = opts.layerStack;
    const lid = opts.layerId;
    const prio = opts.layerPriority ?? 50;
    const layerOpts = { priority: prio, element: modalContainer ?? contentEl };
    const onDismiss = (): void => {
      if (opts.canClose && !opts.canClose()) {
        opts.onBlockedClose?.();
        ls.register?.(lid, onDismiss, layerOpts);
        return;
      }
      opts.onLayerDismiss?.();
    };
    ls.register?.(lid, onDismiss, layerOpts);
  }

  const focusInitial = (target?: HTMLElement | null) => {
    const candidate =
      target ??
      opts.initialFocusEl ??
      getVisibleFocusable(contentEl)[0] ??
      null;
    if (candidate && typeof candidate.focus === "function") {
      try {
        candidate.focus();
      } catch {}
    }
  };

  if (opts.initialFocusEl) {
    focusInitial(opts.initialFocusEl);
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const el of inertedEls) {
      el.removeAttribute("inert");
    }
    inertedEls.length = 0;
    contentEl.removeEventListener("keydown", onTrapKeydown);
    if (opts.canClose) {
      doc.removeEventListener("keydown", onGuardEsc, true);
      backdropGuardHost.removeEventListener(
        "mousedown",
        onGuardBackdrop as EventListener,
        true
      );
      backdropGuardHost.removeEventListener(
        "click",
        onGuardBackdrop as EventListener,
        true
      );
    }
    if (opts.layerStack && opts.layerId) {
      opts.layerStack.unregister?.(opts.layerId);
    }
    const fallbackEl = opts.fallbackFocusId
      ? doc.getElementById(opts.fallbackFocusId)
      : null;
    const target = returnFocusEl?.isConnected ? returnFocusEl : fallbackEl;
    if (target && typeof target.focus === "function") {
      try {
        target.focus();
      } catch {}
    }
  };

  return { focusInitial, cleanup };
}

/**
 * Unified PaperForge Modal base class providing standard dialog semantics,
 * background inerting, Tab focus trapping, focus return, and busy close guards.
 */
export class PaperForgeModal extends Modal {
  protected _returnFocusEl: HTMLElement | null = null;
  protected _a11yHandle: ModalA11yHandle | null = null;

  constructor(app: App) {
    super(app);
    this._returnFocusEl =
      typeof document !== "undefined"
        ? (document.activeElement as HTMLElement | null)
        : null;
  }

  protected installA11y(
    opts: Omit<ModalA11yOptions, "returnFocusEl"> = {}
  ): void {
    this._a11yHandle?.cleanup();
    this._a11yHandle = installModalA11y(
      this.contentEl as unknown as HTMLElement,
      {
        ...opts,
        returnFocusEl: this._returnFocusEl,
      }
    );
  }

  protected cleanupA11y(): void {
    this._a11yHandle?.cleanup();
    this._a11yHandle = null;
  }
}

// ── Interfaces ──

export interface IPluginRef {
  settings: PaperForgeSettings;
  saveSettings(): Promise<void>;
  loadSettings(): Promise<void>;
  manifest: { version: string };
  getClient?: () => { probe: (module: string) => Promise<unknown> };
}

export interface ISettingTab {
  display(): void;
}

export interface OrphanItem {
  citation_key?: string;
  key: string;
  has_pdf?: boolean;
  collection_path?: string;
  title?: string;
  authors?: string;
  year?: string;
}

/* ── Orphan Paper Cleanup Modal ── */

export class PaperForgeOrphanModal extends PaperForgeModal {
  private orphans: (OrphanItem & { _selected: boolean; _idx: number })[];
  private vaultPath: string;
  private py: PythonResult | null;
  private _rowEls: HTMLElement[] = [];
  private _headingEl!: HTMLElement;
  private _countEl!: HTMLButtonElement;
  private _selectAllBtn!: HTMLButtonElement;
  private _keepAllBtn!: HTMLButtonElement;
  private _confirmWrapEl: HTMLElement | null = null;
  private _errorEl: HTMLElement | null = null;
  private _pruning = false;
  private _closed = false;

  constructor(
    app: App,
    orphans: OrphanItem[],
    vaultPath: string,
    py: PythonResult | null
  ) {
    super(app);
    // Default to unselected so accidental clicks can never wipe orphan records.
    this.orphans = orphans.map((o, i) => ({ ...o, _selected: false, _idx: i }));
    this.vaultPath = vaultPath;
    this.py = py;
  }

  private _isZh(): boolean {
    return getActiveLang(this.app) === "zh";
  }

  _updateUI() {
    const sel = this.orphans.filter((o) => o._selected);
    this._countEl.setText(
      t("orphan_delete_selected").replace("{count}", String(sel.length))
    );
    this._countEl.disabled = this._pruning || sel.length === 0;
    this._selectAllBtn.disabled = this._pruning || this.orphans.length === 0;
    if (this._keepAllBtn) this._keepAllBtn.disabled = this._pruning;
    this._selectAllBtn.setText(
      this.orphans.length > 0 && sel.length === this.orphans.length
        ? t("orphan_deselect_all")
        : t("orphan_select_all")
    );
    for (const o of this.orphans) {
      const row = this._rowEls[o._idx];
      if (!row) continue;
      row.toggleClass("paperforge-orphan-dimmed", !o._selected);
      row.setAttr("aria-checked", String(o._selected));
    }
    if (sel.length === 0 && this._confirmWrapEl) {
      this._confirmWrapEl.empty();
      this._confirmWrapEl.classList.add("pf-is-hidden");
    }
  }

  private _setInlineError(msg: string | null): void {
    if (!this._errorEl) return;
    if (!msg) {
      this._errorEl.textContent = "";
      this._errorEl.classList.add("pf-is-hidden");
      return;
    }
    this._errorEl.textContent = msg;
    this._errorEl.classList.remove("pf-is-hidden");
  }

  private _showConfirmBar(selected: OrphanItem[]): void {
    if (!this._confirmWrapEl) return;
    const zh = this._isZh();
    this._confirmWrapEl.empty();
    this._confirmWrapEl.classList.remove("pf-is-hidden");
    const bar = this._confirmWrapEl.createEl("div", {
      cls: "pf-inline-confirm-bar",
      attr: {
        role: "alert",
        "data-pf-testid": "orphan-prune-inline-confirm",
      },
    });
    bar.createEl("span", {
      cls: "pf-inline-confirm-msg",
      text: zh
        ? `即将把选中的 ${selected.length} 篇孤儿文献记录与本地派生文件移入 PaperForge 回收站（可随时还原），不会删除 Zotero 外部文件或手写笔记正文。`
        : `Move ${selected.length} selected orphan record(s) and local derived files to PaperForge Trash? You can restore them anytime; Zotero files and handwritten notes are untouched.`,
    });
    const actions = bar.createEl("div", { cls: "pf-inline-confirm-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "paperforge-step-btn",
      attr: { type: "button", "data-pf-testid": "orphan-prune-cancel" },
      text: zh ? "取消" : "Cancel",
    }) as HTMLButtonElement;
    cancelBtn.addEventListener("click", () => {
      this._confirmWrapEl?.empty();
      this._confirmWrapEl?.classList.add("pf-is-hidden");
      this._countEl.focus();
    });
    const confirmBtn = actions.createEl("button", {
      cls: "paperforge-step-btn pf-btn-danger paperforge-orphan-delete-btn",
      attr: { type: "button", "data-pf-testid": "orphan-prune-confirm" },
      text: zh
        ? `确认删除 (${selected.length})`
        : `Confirm Delete (${selected.length})`,
    }) as HTMLButtonElement;
    confirmBtn.addEventListener("click", () => {
      void this._executePrune(selected);
    });
    cancelBtn.focus();
  }

  private async _executePrune(selected: OrphanItem[]): Promise<void> {
    if (this._pruning || selected.length === 0) return;
    this._pruning = true;
    this._setInlineError(null);
    if (this._confirmWrapEl) {
      this._confirmWrapEl.empty();
      this._confirmWrapEl.classList.add("pf-is-hidden");
    }
    this._countEl.setText(t("orphan_deleting"));
    this._countEl.disabled = true;
    this._selectAllBtn.disabled = true;
    if (this._keepAllBtn) this._keepAllBtn.disabled = true;

    const keys = selected.map((o) => o.key);
    const plugin = ((this.app as any).plugins?.plugins as any)?.["paperforge"];
    const client = plugin?.getClient?.();
    if (!client) {
      const msg = t("orphan_client_unavailable");
      this._pruning = false;
      this._setInlineError(msg);
      pfNotify({ app: this.app }, msg, 6000);
      this._updateUI();
      return;
    }

    try {
      const desc: any = await client.describeAction("library.prune");
      if (this._closed) return;
      const actionId = desc?.action_id ?? "library.prune";
      const confirm = desc?.confirmation === "required" ? actionId : undefined;
      const res: any = await client.runAction({
        action_id: actionId,
        scope: { kind: "papers", keys },
        confirm,
      });
      if (this._closed) return;
      const data = (res?.payload?.data ?? {}) as {
        deleted?: unknown;
        failed_keys?: unknown;
      };
      const deleted = Array.isArray(data.deleted)
        ? data.deleted.map(String)
        : [];
      const failed = Array.isArray(data.failed_keys)
        ? data.failed_keys.map(String)
        : [];
      if (res?.ok && failed.length === 0) {
        pfNotify(
          { app: this.app },
          t("orphan_deleted_notice").replace("{count}", String(deleted.length))
        );
        try {
          (
            this.app?.workspace as unknown as {
              trigger?: (ev: string, payload?: unknown) => void;
            }
          )?.trigger?.("paperforge:state-changed", { source: "orphan-prune" });
          void plugin?.refreshBaseSnapshot?.();
        } catch {
          // Non-fatal refresh trigger
        }
        this._pruning = false;
        this.close();
        return;
      }
      // Keep modal open on failure or partial failure so the user can retry in place.
      const deletedSet = new Set(deleted);
      if (deletedSet.size > 0) {
        for (const o of this.orphans) {
          if (deletedSet.has(o.key)) {
            o._selected = false;
            const row = this._rowEls[o._idx];
            if (row) row.classList.add("pf-is-hidden");
          }
        }
        this.orphans = this.orphans.filter((o) => !deletedSet.has(o.key));
        this._headingEl?.setText(
          t("orphan_title").replace("{count}", String(this.orphans.length))
        );
      }
      const errMsg =
        failed.length > 0
          ? t("orphan_prune_incomplete")
              .replace("{count}", String(failed.length))
              .replace("{keys}", failed.join(", "))
          : t("orphan_prune_failed");
      this._setInlineError(errMsg);
      pfNotify({ app: this.app }, errMsg, 8000);
    } catch (err: unknown) {
      if (this._closed) return;
      const errMsg = t("orphan_prune_failed_detail").replace(
        "{detail}",
        formatHumanError(err)
      );
      this._setInlineError(errMsg);
      pfNotify({ app: this.app }, errMsg, 6000);
    } finally {
      this._pruning = false;
      if (!this._closed) this._updateUI();
    }
  }

  onOpen() {
    this._closed = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("paperforge-modal");
    contentEl.addClass("paperforge-orphan-modal");
    this._headingEl = contentEl.createEl("h2", {
      text: t("orphan_title").replace("{count}", String(this.orphans.length)),
    });
    this._headingEl.setAttr("id", "paperforge-orphan-title");
    contentEl.createEl("p", {
      cls: "paperforge-modal-desc",
      text: t("orphan_desc"),
    });

    this._errorEl = contentEl.createEl("div", {
      cls: "pf-ocr-diag-error pf-is-hidden",
      attr: { role: "alert", "data-pf-testid": "orphan-prune-error" },
    });

    this._rowEls = [];
    const listEl = contentEl.createEl("div", { cls: "paperforge-orphan-list" });
    for (const o of this.orphans) {
      const row = listEl.createEl("div", {
        cls:
          "paperforge-orphan-row" +
          (o._selected ? "" : " paperforge-orphan-dimmed"),
        attr: {
          role: "checkbox",
          tabindex: "0",
          "aria-checked": String(o._selected),
        },
      });
      this._rowEls.push(row);

      const left = row.createEl("div", { cls: "paperforge-orphan-info" });

      // Header: paper title first (fall back to citekey/key only if title missing)
      const hdr = left.createEl("div", { cls: "paperforge-orphan-header" });
      hdr.createEl("span", {
        cls: "paperforge-orphan-key",
        text: o.title || o.citation_key || o.key,
      });
      const tags = hdr.createEl("span", { cls: "paperforge-orphan-tags" });
      tags.createEl("span", {
        cls: "paperforge-tag " + (o.has_pdf ? "tag-pdf" : "tag-nopdf"),
        text: o.has_pdf ? t("modal_pdf_badge") : t("modal_no_pdf_badge"),
      });
      if (o.collection_path)
        tags.createEl("span", {
          cls: "paperforge-tag tag-collection",
          text: o.collection_path,
        });

      const meta = [];
      if (o.title && (o.citation_key || o.key))
        meta.push(o.citation_key || o.key);
      if (o.authors) meta.push(o.authors);
      if (o.year) meta.push(o.year);
      if (meta.length > 0)
        left.createEl("div", {
          cls: "paperforge-orphan-meta",
          text: meta.join(" \u00B7 "),
        });
      left.createEl("div", {
        cls: "paperforge-orphan-explain",
        text: t("orphan_explain"),
      });

      const toggle = () => {
        if (this._pruning) return;
        o._selected = !o._selected;
        this._updateUI();
      };
      row.addEventListener("click", toggle);
      row.addEventListener("keydown", (event: KeyboardEvent) => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        toggle();
      });
    }

    this._confirmWrapEl = contentEl.createEl("div", {
      cls: "pf-is-hidden",
    });

    const btnRow = contentEl.createEl("div", {
      cls: "paperforge-modal-actions",
    });
    this._selectAllBtn = btnRow.createEl("button", {
      cls: "paperforge-step-btn",
      attr: { type: "button" },
      text: t("orphan_select_all"),
    }) as HTMLButtonElement;
    this._selectAllBtn.addEventListener("click", () => {
      if (this._pruning) return;
      const allSel = this.orphans.every((o) => o._selected);
      for (const o of this.orphans) o._selected = !allSel;
      this._updateUI();
    });

    // Danger delete button never stacks `mod-cta` — uses semantic danger styling.
    this._countEl = btnRow.createEl("button", {
      cls: "paperforge-step-btn pf-btn-danger paperforge-orphan-delete-btn",
      attr: { type: "button", "data-pf-testid": "orphan-delete-btn" },
      text: t("orphan_delete_selected").replace("{count}", "0"),
    }) as HTMLButtonElement;

    this._keepAllBtn = btnRow.createEl("button", {
      cls: "paperforge-step-btn",
      attr: { type: "button" },
      text: t("modal_keep_all"),
    }) as HTMLButtonElement;
    this._keepAllBtn.addEventListener("click", () => {
      if (this._pruning) return;
      this.close();
    });

    this._updateUI();
    this.installA11y({
      role: "dialog",
      titleId: "paperforge-orphan-title",
      initialFocusEl: this._selectAllBtn,
      canClose: () => !this._pruning,
    });

    this._countEl.addEventListener("click", () => {
      const selected = this.orphans.filter((o) => o._selected);
      if (selected.length === 0) {
        pfNotify({ app: this.app }, t("orphan_none_selected"));
        return;
      }
      this._showConfirmBar(selected);
    });
  }

  onClose() {
    this._closed = true;
    this.cleanupA11y();
    this.contentEl.empty();
  }
}

/* ── Orphan state checker ── */

export function checkOrphanState(app: App, plugin: IPluginRef, vp: string) {
  const client = plugin?.getClient?.();
  if (!client) {
    pfNotify({ app, plugin }, t("orphan_client_unavailable"), 5000);
    return;
  }

  // The residual report is Python's authority for "this key is in a carrier but
  // gone from Zotero", and it is exactly what `library.prune` acts on. The
  // previous implementation read a `deficits[].paper_keys` field on the
  // reconcile payload — a shape reconcile never emits — so the modal could
  // never open (#222).
  client
    .probe("lineage")
    .then((envelope: any) => {
      const papers: Array<{
        key?: string;
        title?: string;
        has_pdf?: boolean;
        citation_key?: string;
        authors?: string;
        year?: string;
        collection_path?: string;
      }> = Array.isArray(envelope?.residuals?.papers)
        ? envelope.residuals.papers
        : [];
      const resolved = papers
        .map((p: any) => ({
          key: String(p?.key ?? "").trim(),
          title: p?.title,
          has_pdf: typeof p?.has_pdf === "boolean" ? p.has_pdf : undefined,
          citation_key:
            typeof p?.citation_key === "string" ? p.citation_key : undefined,
          authors: typeof p?.authors === "string" ? p.authors : undefined,
          year: typeof p?.year === "string" ? p.year : undefined,
          collection_path:
            typeof p?.collection_path === "string"
              ? p.collection_path
              : undefined,
        }))
        .filter((p: { key: string }) => p.key.length > 0);
      if (resolved.length === 0) {
        const isZh = getActiveLang(app) === "zh";
        const translated = t("orphan_none_found");
        const msg =
          translated && translated !== "orphan_none_found"
            ? translated
            : isZh
              ? "当前无孤儿文献，文献库很干净。"
              : "No orphan papers found. Your library is clean.";
        pfNotify({ app, plugin }, msg, 4000);
        return;
      }
      if (document.querySelector(".paperforge-orphan-modal")) return;
      const orphans: OrphanItem[] = resolved.map((p) => ({
        key: p.key,
        title: p.title || p.key,
        has_pdf: p.has_pdf,
        citation_key: p.citation_key,
        authors: p.authors,
        year: p.year,
        collection_path: p.collection_path,
      }));
      new PaperForgeOrphanModal(app, orphans, vp, null).open();
    })
    .catch(() => {
      pfNotify({ app, plugin }, t("orphan_detect_failed"), 6000);
    });
}

/* ── Setup Wizard Modal ── */

export interface ConfirmModalConfig {
  title: string;
  effectLabel: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmTone?: "warning" | "primary";
}

export class PaperForgeConfirmModal extends PaperForgeModal {
  private _config: ConfirmModalConfig;
  private _onConfirm: (() => void) | undefined;

  constructor(app: App, config: ConfirmModalConfig, onConfirm?: () => void) {
    super(app);
    this._config = config;
    this._onConfirm = onConfirm;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("paperforge-modal");
    contentEl.addClass("paperforge-confirm-modal");

    contentEl.createEl("h2", { text: this._config.title });
    const effect = contentEl.createEl("div", {
      cls: "paperforge-confirm-effect",
    });
    effect.createEl("span", {
      cls: "paperforge-confirm-effect-label",
      text: t("confirm_effect_label") + ": ",
    });
    effect.createEl("span", { text: this._config.effectLabel });

    const btnRow = contentEl.createEl("div", {
      cls: "paperforge-confirm-actions",
    });
    const cancelBtn = btnRow.createEl("button", {
      attr: { type: "button" },
      text:
        this._config.cancelLabel || t("maintenance_confirm_cancel") || "Cancel",
    }) as HTMLButtonElement;
    cancelBtn.addEventListener("click", () => this.close());

    const confirmBtn = btnRow.createEl("button", {
      cls:
        this._config.confirmTone === "primary"
          ? "mod-cta"
          : "mod-warning pf-btn-danger",
      attr: { type: "button" },
      text:
        this._config.confirmLabel || t("maintenance_confirm_ok") || "Proceed",
    }) as HTMLButtonElement;
    confirmBtn.addEventListener("click", () => {
      try {
        if (this._onConfirm) this._onConfirm();
      } catch (err: unknown) {
        pfNotify({ app: this.app }, formatHumanError(err), 6000);
      } finally {
        this.close();
      }
    });

    this.installA11y({
      role: "alertdialog",
      initialFocusEl: cancelBtn,
    });
  }

  onClose() {
    this.cleanupA11y();
    this.contentEl.empty();
  }
}

/* ── OCR Issue Draft Modal (Issue #80) ── */

export interface IssueDraftFields {
  title: string;
  body: string;
  labels: string[];
}

const REDACT_PATTERNS: Array<{
  pattern: RegExp;
  label: string;
  labelZh: string;
  class_: string;
}> = [
  {
    pattern: /\bsk-[A-Za-z0-9_-]{12,}/g,
    label: "API key",
    labelZh: "API 密钥",
    class_: "credential",
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9_]{16,}/g,
    label: "API key",
    labelZh: "API 密钥",
    class_: "credential",
  },
  {
    pattern: /\bAIza[A-Za-z0-9_-]{20,}/g,
    label: "API key",
    labelZh: "API 密钥",
    class_: "credential",
  },
  {
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g,
    label: "Credential token",
    labelZh: "凭据令牌",
    class_: "credential",
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    label: "Bearer token",
    labelZh: "认证令牌",
    class_: "credential",
  },
  {
    pattern:
      /(?<![A-Za-z0-9_])(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{24,}={0,2}(?![A-Za-z0-9_])/g,
    label: "Credential token",
    labelZh: "凭据令牌",
    class_: "credential",
  },
  {
    pattern:
      /\b(?:api[_-]?key|token|secret|password|authorization)\s*[=:]\s*['"]?\S+['"]?/gi,
    label: "Credential",
    labelZh: "凭据",
    class_: "credential",
  },
  {
    pattern: /(?<![A-Za-z])[A-Za-z]:(?:\\|\/(?!\/))[^"'\n,;]+/gi,
    label: "Absolute path",
    labelZh: "本地路径",
    class_: "vault-path",
  },
  {
    pattern: /(?<=^|\s)\/[^/\s][^"'\n,;]*/g,
    label: "Absolute path",
    labelZh: "本地路径",
    class_: "vault-path",
  },
  {
    pattern: /Zotero[^"'\s,;]*/gi,
    label: "Zotero path",
    labelZh: "Zotero 路径",
    class_: "zotero-path",
  },
  {
    pattern: /Paper:\s*[^\n]+/gi,
    label: "Paper title",
    labelZh: "文献标题",
    class_: "paper-title",
  },
  {
    pattern: /Title:\s*[^\n]+/gi,
    label: "Paper title",
    labelZh: "文献标题",
    class_: "paper-title",
  },
];

function redactText(
  text: string,
  isZh = false
): {
  clean: string;
  redactions: Array<{ label: string; class_: string; count: number }>;
} {
  const byClass: Record<
    string,
    { label: string; class_: string; count: number }
  > = {};
  let clean = text;
  for (const { pattern, label, labelZh, class_ } of REDACT_PATTERNS) {
    let count = 0;
    clean = clean.replace(pattern, () => {
      count++;
      return "[REDACTED]";
    });
    if (count > 0) {
      if (!byClass[class_]) {
        byClass[class_] = {
          label: isZh ? labelZh : label,
          class_,
          count: 0,
        };
      }
      byClass[class_].count += count;
    }
  }
  return { clean, redactions: Object.values(byClass) };
}

/**
 * Public, externalizable issue draft. Only `buildRedactedDraft` can mint it:
 * the returned object carries allowlisted fields (validated reason code,
 * bounded paper count, static labels) — never raw reason text or a vault
 * path. The modal's `redactText` pass stays as defense in depth.
 */
declare const publicDraftBrand: unique symbol;
export type PublicIssueDraft = IssueDraftFields & {
  readonly [publicDraftBrand]: true;
};

/** Only probe-owned OCR codes can enter an external issue draft. */
const OCR_ISSUE_REASON_CODES: readonly string[] = [
  "ocr.config_corrupt",
  "ocr.config_missing",
  "ocr.probe_failed",
  "ocr.artifacts_missing",
  "ocr.failed",
  "ocr.incomplete",
  "ocr.blocks_missing",
  "ocr.pending",
  "ocr.no_pdf",
  "ocr.quality_failures",
  "ocr.redo_needed",
  "ocr.artifacts_stale",
  "ocr.unexpected_action",
  "ocr.quality_unacceptable",
  "ocr.api_key_missing",
  "ocr.api_unreachable",
  "ocr.ready",
];

export function buildRedactedDraft(
  reasonCode: string,
  paperCount: number
): PublicIssueDraft {
  const code = OCR_ISSUE_REASON_CODES.includes(reasonCode)
    ? reasonCode
    : "ocr.report_requested";
  const count =
    Number.isInteger(paperCount) && paperCount >= 0 && paperCount <= 999999
      ? paperCount
      : 0;
  const isZh = getActiveLang() === "zh";
  const title = isZh
    ? `OCR 问题反馈：${code}（涉及 ${count} 篇文献）`
    : `OCR: ${code} (${count} papers)`;
  const body = isZh
    ? [
        `## 诊断摘要`,
        `- 原因代码：${code}`,
        `- 受影响文献数：${count}`,
        "",
        `## 环境信息`,
        `- 文献库路径：[REDACTED]`,
        `- 插件：PaperForge`,
        "",
        `## 复现步骤`,
        `1. 对受影响文献执行 PDF 解析`,
        `2. 查看解析产物状态与内容质量`,
        `3. 核对本脱敏草稿后，在 GitHub 提交反馈`,
      ].join("\n")
    : [
        `## Diagnostic Summary`,
        `- Reason: ${code}`,
        `- Papers affected: ${count}`,
        "",
        `## Environment`,
        `- Vault: [REDACTED]`,
        `- Plugin version: PaperForge`,
        "",
        `## Steps to reproduce`,
        `1. Run OCR on affected papers`,
        `2. Review output quality`,
        `3. Review this draft, then open GitHub to submit`,
      ].join("\n");
  const labels = ["ocr", "quality", "auto-generated"];
  return { title, body, labels } as PublicIssueDraft;
}

export class PaperForgeIssueDraftModal extends PaperForgeModal {
  private _draft: PublicIssueDraft;
  private _githubUrl: string;
  private _titleInput!: HTMLInputElement;
  private _bodyTextarea!: HTMLTextAreaElement;

  constructor(app: App, draft: PublicIssueDraft, githubUrl: string) {
    super(app);
    this._draft = draft;
    this._githubUrl = githubUrl;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("paperforge-modal");
    contentEl.addClass("paperforge-issue-draft-modal");
    const isZhDraft = getActiveLang(this.app) === "zh";

    contentEl.createEl("h2", {
      text: t("maintenance_issue_draft_title") || "OCR Issue Draft",
    });
    contentEl.createEl("p", {
      cls: "paperforge-issue-draft-desc",
      text:
        t("maintenance_issue_draft_preview") ||
        "Review the issue draft below before opening GitHub.",
    });

    const titleRow = contentEl.createEl("div", {
      cls: "paperforge-issue-draft-field",
    });
    titleRow.createEl("label", {
      text: t("modal_issue_title_label"),
      attr: { for: "pf-issue-draft-title" },
    });
    const safeTitle = redactText(this._draft.title, isZhDraft).clean;
    this._titleInput = titleRow.createEl("input", {
      cls: "paperforge-issue-draft-input",
      attr: {
        id: "pf-issue-draft-title",
        type: "text",
        value: safeTitle,
      },
    }) as unknown as HTMLInputElement;

    const bodyRow = contentEl.createEl("div", {
      cls: "paperforge-issue-draft-field",
    });
    bodyRow.createEl("label", {
      text: t("modal_issue_body_label"),
      attr: { for: "pf-issue-draft-body" },
    });
    const safeBody = redactText(this._draft.body, isZhDraft).clean;
    this._bodyTextarea = bodyRow.createEl("textarea", {
      cls: "paperforge-issue-draft-textarea",
      attr: { id: "pf-issue-draft-body", rows: "12" },
      text: safeBody,
    }) as unknown as HTMLTextAreaElement;

    const { redactions } = redactText(
      this._draft.title + "\n" + this._draft.body,
      isZhDraft
    );
    const preview = contentEl.createEl("div", {
      cls: "paperforge-issue-draft-preview",
    });

    const includedEl = preview.createEl("div", {
      cls: "paperforge-issue-draft-included",
    });
    includedEl.createEl("span", {
      cls: "paperforge-issue-draft-preview-label",
      text: (t("maintenance_issue_draft_included") || "Included") + ": ",
    });
    includedEl.createEl("span", {
      text: isZhDraft
        ? `标题、正文、标签（${this._draft.labels.join("、")}）`
        : `Title, Body, Labels (${this._draft.labels.join(", ")})`,
    });

    const redactedEl = preview.createEl("div", {
      cls: "paperforge-issue-draft-redacted",
    });
    redactedEl.createEl("span", {
      cls: "paperforge-issue-draft-preview-label",
      text: (t("maintenance_issue_draft_redacted") || "Redacted") + ": ",
    });
    redactedEl.createEl("span", {
      text:
        t("modal_redaction_scope") +
        (redactions.length > 0
          ? " (" +
            redactions
              .map((r) => `${r.count} ${r.label}`)
              .join(isZhDraft ? "、" : ", ") +
            ")"
          : ""),
    });

    const btnRow = contentEl.createEl("div", {
      cls: "paperforge-issue-draft-actions",
    });
    const closeBtn = btnRow.createEl("button", {
      attr: { type: "button" },
      text: t("maintenance_confirm_cancel") || "Cancel",
    });
    closeBtn.addEventListener("click", () => this.close());

    const openBtn = btnRow.createEl("button", {
      cls: "mod-cta",
      attr: { type: "button" },
      text: t("maintenance_issue_draft_open_github") || "Open GitHub Issue",
    });
    openBtn.addEventListener("click", () => {
      const finalTitle = encodeURIComponent(
        redactText(this._titleInput.value, isZhDraft).clean
      );
      const finalBody = encodeURIComponent(
        redactText(this._bodyTextarea.value, isZhDraft).clean
      );
      const labels = encodeURIComponent(this._draft.labels.join(","));
      if (!/^https:\/\/github\.com\//i.test(this._githubUrl)) {
        pfNotify(
          { app: this.app },
          isZhDraft ? "无效的 GitHub 问题链接。" : "Invalid GitHub issue URL.",
          5000
        );
        return;
      }
      const rawUrl = `${this._githubUrl}?title=${finalTitle}&body=${finalBody}&labels=${labels}`;
      const url = rawUrl.length > 8000 ? rawUrl.slice(0, 8000) : rawUrl;
      window.open(url, "_blank", "noopener,noreferrer");
    });

    this.installA11y({
      role: "dialog",
      initialFocusEl: this._titleInput,
      fallbackFocusId: "pf-ocr-detail-heading",
    });
  }

  onClose() {
    this.cleanupA11y();
    this.contentEl.empty();
  }
}

export interface SetupJourneyModalHost {
  plugin?: { settings?: PaperForgeSettings };
  settings?: PaperForgeSettings;
  _renderSetupJourney(containerEl: HTMLElement): void;
  display(): void;
}

/**
 * Focused Setup Wizard modal so the 4-stage onboarding journey stays inside a
 * dedicated dialog instead of hijacking Settings' native single-page flow.
 */
export class PaperForgeSetupWizardModal extends PaperForgeModal {
  private readonly _settingTab: SetupJourneyModalHost;
  private _origDisplay: (() => void) | null = null;
  private _closing = false;
  private _lastStage: string | null = null;

  constructor(app: App, settingTab: SetupJourneyModalHost) {
    super(app);
    this._settingTab = settingTab;
  }

  private _isBusy(): boolean {
    const tabAny = this._settingTab as unknown as {
      _setupOperation?: string;
      _nativeEngineDownloading?: boolean;
      isRuntimeInstallPollingActive?: () => boolean;
    };
    return (
      tabAny._setupOperation === "running" ||
      Boolean(tabAny._nativeEngineDownloading) ||
      Boolean(tabAny.isRuntimeInstallPollingActive?.())
    );
  }

  private _renderBody(forceInitialFocus = false): void {
    const { contentEl } = this;
    const doc = contentEl.ownerDocument || document;
    const active = doc.activeElement as HTMLElement | null;
    const prevTestId =
      active && contentEl.contains(active)
        ? active.getAttribute("data-pf-testid")
        : null;
    const prevId =
      !prevTestId && active && contentEl.contains(active) ? active.id : null;
    const prevSelStart =
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement
        ? active.selectionStart
        : null;
    const prevSelEnd =
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement
        ? active.selectionEnd
        : null;
    const tabAny = this._settingTab as unknown as {
      _setupStage?: string | null;
    };
    const nextStage =
      typeof tabAny._setupStage === "string" ? tabAny._setupStage : null;
    const stageChanged =
      this._lastStage !== null && nextStage !== this._lastStage;
    this._lastStage = nextStage;

    contentEl.empty();
    this._settingTab._renderSetupJourney(contentEl);

    if (forceInitialFocus || stageChanged) {
      this._a11yHandle?.focusInitial();
      return;
    }
    if (prevTestId || prevId) {
      const target = prevTestId
        ? contentEl.querySelector<HTMLElement>(
            `[data-pf-testid="${prevTestId}"]`
          )
        : prevId
          ? contentEl.querySelector<HTMLElement>(`#${prevId}`)
          : null;
      if (target && typeof target.focus === "function") {
        target.focus();
        if (
          (target instanceof HTMLInputElement ||
            target instanceof HTMLTextAreaElement) &&
          prevSelStart !== null &&
          prevSelEnd !== null
        ) {
          try {
            target.setSelectionRange(prevSelStart, prevSelEnd);
          } catch {
            // Non-text inputs throw on setSelectionRange
          }
        }
      }
    }
  }

  onOpen(): void {
    const { contentEl } = this;
    const modalShell = (this as unknown as { modalEl?: HTMLElement }).modalEl;
    modalShell?.addClass?.("pf-setup-wizard-modal");
    modalShell?.classList?.add("pf-setup-wizard-modal");
    contentEl.addClass("paperforge-modal", "pf-setup-wizard-modal");
    this._origDisplay = this._settingTab.display;
    const origDisplay = this._origDisplay;
    const tabAny = this._settingTab as unknown as {
      _setupJourneyDismissedForSession?: boolean;
      _setupJourneyExplicitlyOpened?: boolean;
      _expressAiDraftKeys?: {
        ocr: string;
        embed: string;
        easyscholar: string;
      };
    };
    this._settingTab.display = () => {
      if (this._closing) return;
      const currentSettings =
        this._settingTab.plugin?.settings ?? this._settingTab.settings;
      if (
        (currentSettings?._setup_complete === true &&
          !tabAny._setupJourneyExplicitlyOpened) ||
        tabAny._setupJourneyDismissedForSession === true
      ) {
        this.close();
        origDisplay.call(this._settingTab);
        return;
      }
      this._renderBody(false);
    };
    this._renderBody(true);
    const pluginAny = this._settingTab.plugin as unknown as
      | { layerStack?: ModalLayerStackLike }
      | undefined;
    const appPlugin = ((
      this.app as unknown as {
        plugins?: {
          plugins?: Record<string, { layerStack?: ModalLayerStackLike }>;
        };
      }
    )?.plugins?.plugins ?? {})["paperforge"];
    const layerStack = pluginAny?.layerStack ?? appPlugin?.layerStack ?? null;
    this.installA11y({
      role: "dialog",
      canClose: () => !this._isBusy(),
      layerStack,
      layerId: "setup-wizard-modal",
      layerPriority: 50,
      onLayerDismiss: () => this.close(),
    });
    this._a11yHandle?.focusInitial();
  }

  onClose(): void {
    this._closing = true;
    const tabAny = this._settingTab as unknown as {
      _setupJourneyExplicitlyOpened?: boolean;
      _expressAiDraftKeys?: {
        ocr: string;
        embed: string;
        easyscholar: string;
      };
    };
    tabAny._setupJourneyExplicitlyOpened = false;
    if (tabAny._expressAiDraftKeys) {
      tabAny._expressAiDraftKeys = { ocr: "", embed: "", easyscholar: "" };
    }
    this.cleanupA11y();
    if (this._origDisplay) {
      this._settingTab.display = this._origDisplay;
      this._origDisplay = null;
    }
    this.contentEl.empty();
  }
}
