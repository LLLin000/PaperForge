import { App } from "obsidian";
import { getActiveLang, t } from "../i18n";
import { formatHumanError } from "../services/feedback";
import { PaperForgeModal, type ModalLayerStackLike } from "./modals";
import type {
  PaperForgeClient,
  ResearchRecord,
  ResearchSource,
} from "../client/paperforge-client";

export interface ResearchRecordDraft {
  excerpt?: string;
  usage?: string;
  section?: string;
  context?: string;
  note?: string;
  page?: number;
  printed?: string;
}

function getPluginLayerStack(app: App): ModalLayerStackLike | null {
  const pf = (
    app as unknown as {
      plugins?: {
        plugins?: Record<string, { layerStack?: ModalLayerStackLike }>;
      };
    }
  )?.plugins?.plugins?.paperforge;
  return pf?.layerStack ?? null;
}

export class ResearchRecordCaptureModal extends PaperForgeModal {
  constructor(
    app: App,
    private client: PaperForgeClient,
    private readonly paper: string,
    private readonly pdfPath: string,
    private saved: () => void,
    private readonly initialDraft?: ResearchRecordDraft
  ) {
    super(app);
  }

  onOpen() {
    const el = this.contentEl;
    el.empty();
    el.addClass("paperforge-record-modal", "pf-record-modal-v2");
    const isZh = getActiveLang(this.app) === "zh";

    const head = el.createDiv({ cls: "pf-record-modal-head" });
    head.createEl("h2", {
      cls: "pf-record-modal-title",
      text: t("record_save"),
    });
    head.createEl("span", {
      cls: "pf-record-paper-pill pf-tnum",
      text: this.paper,
    });

    const form = el.createEl("form", { cls: "pf-record-form" });
    const fields: Record<string, HTMLInputElement | HTMLTextAreaElement> = {};

    const createField = (
      parent: HTMLElement,
      name: string,
      opts: {
        multiline?: boolean;
        required?: boolean;
        placeholder?: string;
      } = {}
    ) => {
      const wrap = parent.createEl("label", {
        cls: `pf-record-field pf-record-field--${name}`,
      });
      wrap.createEl("span", {
        cls: "pf-record-field-label",
        text: t("record_" + name),
      });
      const input = opts.multiline
        ? wrap.createEl("textarea", {
            cls: "pf-record-textarea",
            attr: {
              name,
              "aria-label": t("record_" + name),
              rows: name === "excerpt" ? "3" : "2",
              ...(opts.placeholder ? { placeholder: opts.placeholder } : {}),
            },
          })
        : wrap.createEl("input", {
            cls: "pf-record-input",
            attr: {
              name,
              "aria-label": t("record_" + name),
              type: name === "page" ? "number" : "text",
              ...(opts.placeholder ? { placeholder: opts.placeholder } : {}),
            },
          });
      if (opts.required) input.required = true;
      if (name === "page") {
        input.setAttribute("min", "1");
        input.setAttribute("step", "1");
      }
      fields[name] = input;
      return input;
    };

    // Primary 2-field focus: Quote + Research Use
    const primaryGroup = form.createDiv({ cls: "pf-record-primary-group" });
    createField(primaryGroup, "excerpt", {
      multiline: true,
      required: true,
      placeholder: isZh
        ? "粘贴或输入论文原句…"
        : "Paste or enter the exact quote from the paper…",
    });
    createField(primaryGroup, "usage", {
      multiline: true,
      required: true,
      placeholder: isZh
        ? "说明该证据将如何用于你的研究或稿件…"
        : "How will this evidence be used in your study or manuscript?",
    });

    // Secondary metadata & source provenance (neatly collapsible, always in DOM for accessibility)
    const metaDetails = form.createEl("details", {
      cls: "pf-record-meta-details",
    });
    metaDetails.open = Boolean(
      this.pdfPath || this.initialDraft?.page || this.initialDraft?.section
    );
    metaDetails.createEl("summary", {
      cls: "pf-record-meta-summary",
      text: isZh ? "来源定位与补充上下文" : "Source location & extra context",
    });
    const metaGrid = metaDetails.createDiv({ cls: "pf-record-meta-grid" });
    createField(metaGrid, "section");
    createField(metaGrid, "page");
    createField(metaGrid, "printed");
    createField(metaGrid, "pdf");
    createField(metaGrid, "context", { multiline: true });
    createField(metaGrid, "note", { multiline: true });

    const basisLabel = metaGrid.createEl("label", {
      cls: "pf-record-field pf-record-field--basis",
    });
    basisLabel.createEl("span", {
      cls: "pf-record-field-label",
      text: t("record_basis"),
    });
    const basis = basisLabel.createEl("select", {
      cls: "pf-record-select",
      attr: { name: "basis", "aria-label": t("record_basis") },
    });
    for (const value of ["recorded", "user_confirmed", "exact_text"]) {
      basis.createEl("option", { text: t("record_" + value), value });
    }

    fields.pdf.value = this.pdfPath;
    if (this.initialDraft) {
      if (this.initialDraft.excerpt)
        fields.excerpt.value = this.initialDraft.excerpt;
      if (this.initialDraft.usage) fields.usage.value = this.initialDraft.usage;
      if (this.initialDraft.section)
        fields.section.value = this.initialDraft.section;
      if (this.initialDraft.context)
        fields.context.value = this.initialDraft.context;
      if (this.initialDraft.note) fields.note.value = this.initialDraft.note;
      if (this.initialDraft.page)
        fields.page.value = String(this.initialDraft.page);
      if (this.initialDraft.printed)
        fields.printed.value = this.initialDraft.printed;
    }

    const status = el.createEl("p", {
      cls: "pf-record-status",
      attr: { role: "status", "aria-live": "polite" },
    });

    const footer = form.createDiv({ cls: "pf-record-footer" });
    const close = footer.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: t("record_cancel"),
      attr: { type: "button" },
    });
    const submit = footer.createEl("button", {
      cls: "pf-btn pf-btn-primary",
      text: t("record_save"),
      attr: { type: "submit" },
    });
    let saving = false;
    close.onclick = () => {
      if (!saving) this.close();
    };

    form.addEventListener("keydown", (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        submit.click();
      }
    });

    form.onsubmit = async (event) => {
      event.preventDefault();
      if (saving) return;
      if (!form.reportValidity()) return;
      saving = true;
      submit.disabled = true;
      close.disabled = true;
      try {
        const rawPage = fields.page.value.trim();
        const parsedPage = rawPage === "" ? undefined : Number(rawPage);
        const validPage =
          parsedPage !== undefined &&
          Number.isFinite(parsedPage) &&
          parsedPage > 0
            ? Math.trunc(parsedPage)
            : undefined;
        const source = (
          fields.pdf.value.trim()
            ? {
                path: fields.pdf.value.trim(),
                ...(validPage !== undefined
                  ? { physical_page: validPage }
                  : {}),
                printed_page: fields.printed.value,
                basis: basis.value as ResearchSource["basis"],
                anchor: fields.excerpt.value,
              }
            : undefined
        ) as ResearchSource | undefined;
        const values = Object.fromEntries(
          Object.entries(fields).map(([key, value]) => [key, value.value])
        );
        const result = await this.client.saveReadingRecord(
          this.paper,
          values,
          source
        );
        if (!this.contentEl.isConnected) return;
        status.setText(
          `${t("record_saved")}: ${result.id} — ${t("record_" + result.provenance.status)}`
        );
        status.classList.remove("is-error");
        status.classList.add("is-ok");
        // Prevent accidental duplicate submits after durable save and make dismissal explicit.
        for (const field of Object.values(fields)) field.disabled = true;
        basis.disabled = true;
        submit.setText(t("record_saved") || (isZh ? "已保存" : "Saved"));
        submit.classList.remove("pf-btn-primary");
        submit.classList.add("pf-btn-secondary");
        close.setText(isZh ? "关闭" : "Close");
        close.classList.remove("pf-btn-secondary");
        close.classList.add("pf-btn-primary");
        close.disabled = false;
        close.focus?.();
        this.saved();
      } catch (error) {
        if (!this.contentEl.isConnected) return;
        status.setText(`${t("record_failed")}: ${formatHumanError(error)}`);
        status.classList.add("is-error");
        submit.disabled = false;
        close.disabled = false;
      } finally {
        saving = false;
      }
    };

    this.installA11y({
      role: "dialog",
      initialFocusEl: fields.excerpt,
      canClose: () => !saving,
      layerStack: getPluginLayerStack(this.app),
      layerId: "modal:research-record-capture",
      onLayerDismiss: () => this.close(),
    });
  }

  onClose() {
    this.cleanupA11y();
    this.contentEl.empty();
  }
}

export class ResearchRecordModal extends PaperForgeModal {
  private _focusLastCorrection = false;

  constructor(
    app: App,
    private client: PaperForgeClient,
    private record: ResearchRecord,
    private openParent: (key: string) => void,
    private changed: () => void
  ) {
    super(app);
  }

  onOpen() {
    const el = this.contentEl;
    el.empty();
    el.addClass("paperforge-record-modal", "pf-record-modal-v2");
    const isZh = getActiveLang(this.app) === "zh";
    const record = this.record;

    const head = el.createDiv({ cls: "pf-record-modal-head" });
    head.createEl("h2", {
      cls: "pf-record-modal-title",
      text: isZh ? "研究记录详情" : "Research Record",
    });
    head.createEl("span", {
      cls: `pf-badge-outline ${record.record_status === "corrected" ? "is-warn" : "is-done"}`,
      text: `${record.paper_id} — ${t("record_" + record.record_status)}`,
    });

    if (record.excerpt) {
      const bq = el.createEl("blockquote", { cls: "pf-record-excerpt-quote" });
      bq.createEl("p", { text: record.excerpt });
    }

    const detailGrid = el.createDiv({ cls: "pf-record-kv-list" });
    for (const field of ["usage", "context", "section", "note"] as const) {
      const val = String(record[field] || "").trim();
      if (!val) continue;
      const row = detailGrid.createDiv({ cls: "pf-record-kv-row" });
      row.createEl("span", {
        cls: "pf-record-kv-key",
        text: t("record_" + field),
      });
      row.createEl("span", { cls: "pf-record-kv-val", text: val });
    }

    const provCard = el.createDiv({ cls: "pf-record-prov-card" });
    provCard.createEl("div", {
      cls: "pf-record-prov-status",
      text: t("record_" + record.provenance.status),
    });
    if (record.source) {
      provCard.createEl("div", {
        cls: "pf-record-prov-source pf-tnum",
        text: `${record.source.path} — ${t("record_page")}: ${record.source.physical_page}; ${t("record_printed")}: ${record.source.printed_page || "—"}`,
      });
    }

    // Structured human-readable details (replaces raw JSON <pre> dump)
    const details = el.createEl("details", { cls: "pf-record-meta-details" });
    details.createEl("summary", {
      cls: "pf-record-meta-summary",
      text: t("record_details"),
    });
    const provDl = details.createEl("dl", {
      cls: "pf-record-prov-dl",
      attr: { "data-pf-testid": "record-provenance-summary" },
    });
    const addDl = (k: string, v: string) => {
      provDl.createEl("dt", { text: k });
      provDl.createEl("dd", { cls: "pf-tnum", text: v || "—" });
    };
    addDl(
      isZh ? "溯源状态" : "Verification",
      t("record_" + record.provenance.status)
    );
    if (record.source) {
      addDl(isZh ? "源文件" : "Source PDF", record.source.path);
      addDl(
        isZh ? "物理页码" : "Physical page",
        String(record.source.physical_page)
      );
      addDl(isZh ? "依据方式" : "Basis", t("record_" + record.source.basis));
    }
    addDl(
      isZh ? "更正记录数" : "Corrections",
      String(record.corrections?.length ?? 0)
    );
    if (record.id) {
      addDl(isZh ? "内部标识" : "Record ID", record.id);
    }

    let lastCorrectionEl: HTMLElement | null = null;
    if (record.corrections.length > 0) {
      const corrList = el.createDiv({ cls: "pf-record-corrections" });
      for (const correction of record.corrections) {
        lastCorrectionEl = corrList.createEl("p", {
          cls: "pf-record-correction-item",
          text: `${correction.correction} — ${correction.reason}`,
        });
      }
    }

    const status = el.createEl("p", {
      cls: "pf-record-status",
      attr: { role: "status", "aria-live": "polite" },
    });

    const actionRow = el.createDiv({ cls: "pf-record-actions-row" });
    const parent = actionRow.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      type: "button",
      text: t("record_parent"),
    });
    parent.onclick = () => {
      this.openParent(record.paper_id);
      this.close();
    };
    const source = actionRow.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      type: "button",
      text: t("record_open_source"),
    });
    source.onclick = async () => {
      source.disabled = true;
      try {
        const checked = await this.client.readingRecordSource(record);
        const pfPlugin = (
          this.app as unknown as {
            plugins?: { plugins?: Record<string, unknown> };
          }
        ).plugins?.plugins?.paperforge as
          | {
              openPaperPdf?: (
                key: string,
                opts?: { page?: number }
              ) => Promise<void>;
            }
          | undefined;
        if (typeof pfPlugin?.openPaperPdf === "function") {
          await pfPlugin.openPaperPdf(record.paper_id, {
            page: checked.physical_page,
          });
        } else {
          await this.app.workspace.openLinkText(
            `${checked.path}#page=${checked.physical_page}`,
            "",
            true
          );
        }
        status.setText(t("record_" + checked.provenance.status));
      } catch (error) {
        status.setText(`${t("record_failed")}: ${formatHumanError(error)}`);
      } finally {
        source.disabled = false;
      }
    };
    const closeBtn = actionRow.createEl("button", {
      cls: "pf-btn pf-btn-ghost",
      type: "button",
      text: isZh ? "关闭" : "Close",
      attr: { "data-pf-testid": "record-detail-close" },
    });
    closeBtn.onclick = () => this.close();

    const form = el.createEl("form", {
      cls: "pf-record-form pf-record-correction-form",
    });
    const correctionLabel = form.createEl("label", { cls: "pf-record-field" });
    correctionLabel.createEl("span", {
      cls: "pf-record-field-label",
      text: t("record_correction"),
    });
    const correction = correctionLabel.createEl("textarea", {
      cls: "pf-record-textarea",
      attr: {
        name: "correction",
        required: "",
        rows: "2",
        "aria-label": t("record_correction"),
      },
    });
    const reasonLabel = form.createEl("label", { cls: "pf-record-field" });
    reasonLabel.createEl("span", {
      cls: "pf-record-field-label",
      text: t("record_reason"),
    });
    const reason = reasonLabel.createEl("input", {
      cls: "pf-record-input",
      attr: { name: "reason", "aria-label": t("record_reason") },
    });
    const submit = form.createEl("button", {
      cls: "pf-btn pf-btn-primary",
      text: t("record_append_correction"),
      attr: { type: "submit" },
    });
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      submit.disabled = true;
      try {
        const saved = await this.client.correctReadingRecord(
          record,
          correction.value,
          reason.value
        );
        record.record_status = "corrected";
        record.corrections.push({
          id: saved.jsonl_id,
          correction: correction.value,
          reason: reason.value,
        });
        this.changed();
        this._focusLastCorrection = true;
        this.onOpen();
      } catch (error) {
        status.setText(`${t("record_failed")}: ${formatHumanError(error)}`);
        submit.disabled = false;
      }
    };

    let initialFocusEl: HTMLElement = parent;
    if (this._focusLastCorrection) {
      this._focusLastCorrection = false;
      if (lastCorrectionEl) {
        lastCorrectionEl.setAttribute("tabindex", "-1");
        initialFocusEl = lastCorrectionEl;
      } else {
        initialFocusEl = closeBtn;
      }
    }

    this.installA11y({
      role: "dialog",
      initialFocusEl,
      layerStack: getPluginLayerStack(this.app),
      layerId: "modal:research-record-detail",
      onLayerDismiss: () => this.close(),
    });
  }

  onClose() {
    this.cleanupA11y();
    this.contentEl.empty();
  }
}
