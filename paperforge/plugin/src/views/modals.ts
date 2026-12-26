import { Modal, App, Notice } from "obsidian";
import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import { t } from "../i18n";
import { formatHumanError } from "../services/feedback";
import { PaperForgeSettings } from "../constants";
import type { PythonResult } from "../services/python-bridge";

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

export class PaperForgeOrphanModal extends Modal {
  private orphans: (OrphanItem & { _selected: boolean; _idx: number })[];
  private vaultPath: string;
  private py: PythonResult | null;
  private _rowEls: HTMLElement[] = [];
  private _countEl!: HTMLElement;
  private _selectAllBtn!: HTMLElement;
  private _returnFocusEl: HTMLElement | null = null;
  private _inertedEls: HTMLElement[] = [];
  private _boundKeydown!: (e: KeyboardEvent) => void;

  constructor(
    app: App,
    orphans: OrphanItem[],
    vaultPath: string,
    py: PythonResult | null
  ) {
    super(app);
    this.orphans = orphans.map((o, i) => ({ ...o, _selected: true, _idx: i }));
    this.vaultPath = vaultPath;
    this.py = py;
    this._returnFocusEl = document.activeElement as HTMLElement | null;
  }

  _updateUI() {
    const sel = this.orphans.filter((o) => o._selected);
    this._countEl.setText(
      t("orphan_delete_selected").replace("{count}", String(sel.length))
    );
    this._selectAllBtn.setText(
      sel.length === this.orphans.length
        ? t("orphan_deselect_all")
        : t("orphan_select_all")
    );
    for (const o of this.orphans) {
      const row = this._rowEls[o._idx];
      if (!row) continue;
      row.toggleClass("paperforge-orphan-dimmed", !o._selected);
      row.setAttr("aria-checked", String(o._selected));
    }
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("paperforge-modal");
    contentEl.addClass("paperforge-orphan-modal");
    contentEl.setAttr("role", "dialog");
    contentEl.setAttr("aria-modal", "true");
    const heading = contentEl.createEl("h2", {
      text: t("orphan_title").replace("{count}", String(this.orphans.length)),
    });
    heading.setAttr("id", "paperforge-orphan-title");
    contentEl.setAttr("aria-labelledby", "paperforge-orphan-title");
    const modalContainer = (contentEl as unknown as HTMLElement).closest(
      ".modal-container"
    );
    if (modalContainer) {
      const bg = modalContainer.parentElement;
      if (bg) {
        for (const child of Array.from(bg.children)) {
          if (child !== modalContainer && !child.hasAttribute("inert")) {
            child.setAttribute("inert", "");
            this._inertedEls.push(child as HTMLElement);
          }
        }
      }
    }
    contentEl.createEl("p", {
      cls: "paperforge-modal-desc",
      text: t("orphan_desc"),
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
        o._selected = !o._selected;
        this._updateUI();
      };
      row.addEventListener("click", toggle);
      row.addEventListener("keydown", (event: KeyboardEvent) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        toggle();
      });
    }
    const btnRow = contentEl.createEl("div", {
      cls: "paperforge-modal-actions",
    });
    this._selectAllBtn = btnRow.createEl("button", {
      cls: "paperforge-step-btn",
      text: t("modal_deselect_all"),
    });
    this._selectAllBtn.addEventListener("click", () => {
      const allSel = this.orphans.every((o) => o._selected);
      for (const o of this.orphans) o._selected = !allSel;
      this._updateUI();
    });

    this._countEl = btnRow.createEl("button", {
      cls: "paperforge-step-btn mod-cta paperforge-orphan-delete-btn",
      text: t("orphan_delete_selected").replace(
        "{count}",
        String(this.orphans.length)
      ),
    });

    btnRow
      .createEl("button", {
        cls: "paperforge-step-btn",
        text: t("modal_keep_all"),
      })
      .addEventListener("click", () => this.close());
    this._boundKeydown = (e: KeyboardEvent) =>
      _trapFocus(contentEl as unknown as HTMLElement, e);
    contentEl.addEventListener("keydown", this._boundKeydown);
    this._selectAllBtn.focus();

    this._countEl.addEventListener("click", () => {
      const selected = this.orphans.filter((o) => o._selected);
      if (selected.length === 0) {
        new Notice(t("orphan_none_selected"));
        return;
      }
      this._countEl.setText(t("orphan_deleting"));
      this._countEl.setAttr("disabled", "");
      this._selectAllBtn.setAttr("disabled", "");
      const keys = selected.map((o) => o.key);
      const plugin = ((this.app as any).plugins?.plugins as any)?.[
        "paperforge"
      ];
      const client = plugin?.getClient?.();
      if (!client) {
        new Notice(t("orphan_client_unavailable"));
        this.close();
        return;
      }

      client
        .describeAction("library.prune")
        .then((desc: any) => {
          const actionId = desc?.action_id ?? "library.prune";
          const confirm =
            desc?.confirmation === "required" ? actionId : undefined;
          return client.runAction({
            action_id: actionId,
            scope: { kind: "papers", keys },
            confirm,
          });
        })
        .then((res: any) => {
          const data = (res?.payload?.data ?? {}) as {
            deleted?: unknown;
            failed_keys?: unknown;
          };
          const deleted = Array.isArray(data.deleted) ? data.deleted : [];
          const failed = Array.isArray(data.failed_keys)
            ? data.failed_keys.map(String)
            : [];
          if (res?.ok && failed.length === 0) {
            new Notice(
              t("orphan_deleted_notice").replace(
                "{count}",
                String(deleted.length)
              )
            );
          } else if (failed.length > 0) {
            new Notice(
              t("orphan_prune_incomplete")
                .replace("{count}", String(failed.length))
                .replace("{keys}", failed.join(", ")),
              8000
            );
          } else {
            new Notice(t("orphan_prune_failed"), 6000);
          }
          this.close();
        })
        .catch((err: unknown) => {
          new Notice(
            t("orphan_prune_failed_detail").replace(
              "{detail}",
              formatHumanError(err)
            ),
            6000
          );
          this.close();
        });
    });
  }

  onClose() {
    for (const el of this._inertedEls) {
      el.removeAttribute("inert");
    }
    this._inertedEls.length = 0;
    if (this._boundKeydown) {
      this.contentEl.removeEventListener("keydown", this._boundKeydown);
    }
    this.contentEl.empty();
    if (
      this._returnFocusEl &&
      typeof this._returnFocusEl.focus === "function"
    ) {
      try {
        this._returnFocusEl.focus();
      } catch {}
    }
  }
}

/* ── Orphan state checker ── */

export function checkOrphanState(app: App, plugin: IPluginRef, vp: string) {
  const client = plugin?.getClient?.();
  if (!client) {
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
      const papers: Array<{ key?: string; title?: string }> = Array.isArray(
        envelope?.residuals?.papers
      )
        ? envelope.residuals.papers
        : [];
      const resolved = papers
        .map((p: any) => ({
          key: String(p?.key ?? "").trim(),
          title: p?.title,
        }))
        .filter((p: { key: string }) => p.key.length > 0);
      if (resolved.length > 0) {
        if (document.querySelector(".paperforge-orphan-modal")) return;
        const orphans: OrphanItem[] = resolved.map(
          (p: { key: string; title?: string }) => ({
            key: p.key,
            title: p.title || p.key,
          })
        );
        new PaperForgeOrphanModal(app, orphans, vp, null).open();
      }
    })
    .catch(() => {
      new Notice(t("orphan_detect_failed"), 6000);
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

function _trapFocus(container: HTMLElement, e: KeyboardEvent): void {
  if (e.key !== "Tab") return;
  const focusable = container.querySelectorAll<HTMLElement>(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
  );
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (e.shiftKey) {
    if (document.activeElement === first) {
      e.preventDefault();
      last.focus();
    }
  } else {
    if (document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

export class PaperForgeConfirmModal extends Modal {
  private _config: ConfirmModalConfig;
  private _onConfirm: (() => void) | undefined;
  private _returnFocusEl: HTMLElement | null = null;
  private _inertedEls: HTMLElement[] = [];
  private _boundKeydown!: (e: KeyboardEvent) => void;

  constructor(app: App, config: ConfirmModalConfig, onConfirm?: () => void) {
    super(app);
    this._config = config;
    this._onConfirm = onConfirm;
    this._returnFocusEl = document.activeElement as HTMLElement | null;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("paperforge-modal");
    contentEl.addClass("paperforge-confirm-modal");
    contentEl.setAttr("role", "alertdialog");
    contentEl.setAttr("aria-modal", "true");

    const modalContainer = (contentEl as unknown as HTMLElement).closest(
      ".modal-container"
    );
    if (modalContainer) {
      const bg = modalContainer.parentElement;
      if (bg) {
        for (const child of Array.from(bg.children)) {
          if (child !== modalContainer && !child.hasAttribute("inert")) {
            child.setAttribute("inert", "");
            this._inertedEls.push(child as HTMLElement);
          }
        }
      }
    }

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
      text:
        this._config.cancelLabel || t("maintenance_confirm_cancel") || "Cancel",
    });
    cancelBtn.addEventListener("click", () => this.close());

    const confirmBtn = btnRow.createEl("button", {
      cls: this._config.confirmTone === "primary" ? "mod-cta" : "mod-warning",
      text:
        this._config.confirmLabel || t("maintenance_confirm_ok") || "Proceed",
    });
    confirmBtn.addEventListener("click", () => {
      if (this._onConfirm) this._onConfirm();
      this.close();
    });

    this._boundKeydown = (e: KeyboardEvent) =>
      _trapFocus(contentEl as unknown as HTMLElement, e);
    contentEl.addEventListener("keydown", this._boundKeydown);
    cancelBtn.focus();
  }

  onClose() {
    for (const el of this._inertedEls) {
      el.removeAttribute("inert");
    }
    this._inertedEls.length = 0;
    if (this._boundKeydown) {
      this.contentEl.removeEventListener("keydown", this._boundKeydown);
    }
    this.contentEl.empty();
    if (
      this._returnFocusEl &&
      typeof this._returnFocusEl.focus === "function"
    ) {
      try {
        this._returnFocusEl.focus();
      } catch {}
    }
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
  class_: string;
}> = [
  {
    pattern: /\bsk-[A-Za-z0-9_-]{12,}/g,
    label: "API key",
    class_: "credential",
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9_]{16,}/g,
    label: "API key",
    class_: "credential",
  },
  {
    pattern: /\bAIza[A-Za-z0-9_-]{20,}/g,
    label: "API key",
    class_: "credential",
  },
  {
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g,
    label: "Credential token",
    class_: "credential",
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    label: "Bearer token",
    class_: "credential",
  },
  {
    pattern: /[A-Za-z0-9+/]{20,}={0,2}/g,
    label: "Credential token",
    class_: "credential",
  },
  {
    pattern:
      /\b(?:api[_-]?key|token|secret|password|authorization)\s*[=:]\s*['"]?\S+['"]?/gi,
    label: "Credential",
    class_: "credential",
  },
  {
    pattern: /(?<![A-Za-z])[A-Za-z]:(?:\\|\/(?!\/))[^"'\n,;]+/gi,
    label: "Absolute path",
    class_: "vault-path",
  },
  {
    pattern: /(?<=^|\s)\/[^/\s][^"'\n,;]*/g,
    label: "Absolute path",
    class_: "vault-path",
  },
  {
    pattern: /Zotero[^"'\s,;]*/gi,
    label: "Zotero path",
    class_: "zotero-path",
  },
  { pattern: /Paper:\s*[^\n]+/gi, label: "Paper title", class_: "paper-title" },
  { pattern: /Title:\s*[^\n]+/gi, label: "Paper title", class_: "paper-title" },
];

function redactText(text: string): {
  clean: string;
  redactions: Array<{ label: string; class_: string; count: number }>;
} {
  const byClass: Record<
    string,
    { label: string; class_: string; count: number }
  > = {};
  let clean = text;
  for (const { pattern, label, class_ } of REDACT_PATTERNS) {
    let count = 0;
    clean = clean.replace(pattern, () => {
      count++;
      return "[REDACTED]";
    });
    if (count > 0) {
      if (!byClass[class_]) {
        byClass[class_] = { label, class_, count: 0 };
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
  const title = `OCR: ${code} (${count} papers)`;
  const body = [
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

export class PaperForgeIssueDraftModal extends Modal {
  private _draft: PublicIssueDraft;
  private _githubUrl: string;
  private _titleInput!: HTMLInputElement;
  private _bodyTextarea!: HTMLTextAreaElement;
  private _returnFocusEl: HTMLElement | null = null;
  private _inertedEls: HTMLElement[] = [];
  private _boundKeydown!: (e: KeyboardEvent) => void;

  constructor(app: App, draft: PublicIssueDraft, githubUrl: string) {
    super(app);
    this._draft = draft;
    this._githubUrl = githubUrl;
    this._returnFocusEl = document.activeElement as HTMLElement | null;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("paperforge-modal");
    contentEl.addClass("paperforge-issue-draft-modal");
    contentEl.setAttr("role", "dialog");
    contentEl.setAttr("aria-modal", "true");

    const modalContainer = (contentEl as unknown as HTMLElement).closest(
      ".modal-container"
    );
    if (modalContainer) {
      const bg = modalContainer.parentElement;
      if (bg) {
        for (const child of Array.from(bg.children)) {
          if (child !== modalContainer && !child.hasAttribute("inert")) {
            child.setAttribute("inert", "");
            this._inertedEls.push(child as HTMLElement);
          }
        }
      }
    }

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
    titleRow.createEl("label", { text: t("modal_issue_title_label") });
    const safeTitle = redactText(this._draft.title).clean;
    this._titleInput = titleRow.createEl("input", {
      cls: "paperforge-issue-draft-input",
      attr: { type: "text", value: safeTitle },
    }) as unknown as HTMLInputElement;

    const bodyRow = contentEl.createEl("div", {
      cls: "paperforge-issue-draft-field",
    });
    bodyRow.createEl("label", { text: t("modal_issue_body_label") });
    const safeBody = redactText(this._draft.body).clean;
    this._bodyTextarea = bodyRow.createEl("textarea", {
      cls: "paperforge-issue-draft-textarea",
      attr: { rows: "12" },
      text: safeBody,
    }) as unknown as HTMLTextAreaElement;

    const { redactions } = redactText(
      this._draft.title + "\n" + this._draft.body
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
    const isZhDraft = t("nav_close") === "关闭";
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
            redactions.map((r) => `${r.count} ${r.label}`).join(", ") +
            ")"
          : ""),
    });

    const btnRow = contentEl.createEl("div", {
      cls: "paperforge-issue-draft-actions",
    });
    const closeBtn = btnRow.createEl("button", {
      text: t("maintenance_confirm_cancel") || "Cancel",
    });
    closeBtn.addEventListener("click", () => this.close());

    const openBtn = btnRow.createEl("button", {
      cls: "mod-cta",
      text: t("maintenance_issue_draft_open_github") || "Open GitHub Issue",
    });
    openBtn.addEventListener("click", () => {
      const finalTitle = encodeURIComponent(
        redactText(this._titleInput.value).clean
      );
      const finalBody = encodeURIComponent(
        redactText(this._bodyTextarea.value).clean
      );
      const labels = encodeURIComponent(this._draft.labels.join(","));
      const url = `${this._githubUrl}?title=${finalTitle}&body=${finalBody}&labels=${labels}`;
      window.open(url, "_blank", "noopener,noreferrer");
    });

    this._boundKeydown = (e: KeyboardEvent) =>
      _trapFocus(contentEl as unknown as HTMLElement, e);
    contentEl.addEventListener("keydown", this._boundKeydown);
    this._titleInput.focus();
  }

  onClose() {
    for (const el of this._inertedEls) {
      el.removeAttribute("inert");
    }
    this._inertedEls.length = 0;
    if (this._boundKeydown) {
      this.contentEl.removeEventListener("keydown", this._boundKeydown);
    }
    this.contentEl.empty();
    // A background status refresh may replace the action button while this draft is open.
    const focusTarget = this._returnFocusEl?.isConnected
      ? this._returnFocusEl
      : document.getElementById("pf-ocr-detail-heading");
    if (focusTarget && typeof focusTarget.focus === "function") {
      try {
        focusTarget.focus();
      } catch {}
    }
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
export class PaperForgeSetupWizardModal extends Modal {
  private readonly _settingTab: SetupJourneyModalHost;
  private _origDisplay: (() => void) | null = null;
  private _closing = false;

  constructor(app: App, settingTab: SetupJourneyModalHost) {
    super(app);
    this._settingTab = settingTab;
  }

  private _renderBody(): void {
    const { contentEl } = this;
    contentEl.empty();
    this._settingTab._renderSetupJourney(contentEl);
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
    };
    this._settingTab.display = () => {
      if (this._closing) return;
      const currentSettings =
        this._settingTab.plugin?.settings ?? this._settingTab.settings;
      if (
        currentSettings?._setup_complete === true ||
        tabAny._setupJourneyDismissedForSession === true
      ) {
        this.close();
        origDisplay.call(this._settingTab);
        return;
      }
      this._renderBody();
    };
    this._renderBody();
  }

  onClose(): void {
    this._closing = true;
    if (this._origDisplay) {
      this._settingTab.display = this._origDisplay;
      this._origDisplay = null;
    }
    this.contentEl.empty();
  }
}
