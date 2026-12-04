import { App, Modal } from "obsidian";
import type {
  OcrPaperRow,
  PaperForgeClient,
} from "../client/paperforge-client";
import { t } from "../i18n";

export type OcrDiagnosticPrimaryAction =
  | "local_upgrade"
  | "local_repair"
  | "rerun_ocr"
  | "healthy";

export function resolveOcrDiagnosticAction(
  row: OcrPaperRow | null
): OcrDiagnosticPrimaryAction {
  if (!row) return "rerun_ocr";
  const rec = String(row.recommended_action ?? "")
    .trim()
    .toLowerCase();
  const health = String(row.health ?? "")
    .trim()
    .toLowerCase();
  const status = String(row.status ?? "")
    .trim()
    .toLowerCase();

  if (
    rec === "none" ||
    (status === "done" &&
      (health === "healthy" ||
        health === "ok" ||
        health === "ready" ||
        (!health && !row.can_rebuild)))
  ) {
    return "healthy";
  }

  if (row.can_rebuild) {
    if (
      rec === "upgrade" ||
      health.includes("outdated") ||
      health.includes("upgrade") ||
      health.includes("version") ||
      health.includes("stale")
    ) {
      return "local_upgrade";
    }
    return "local_repair";
  }

  return "rerun_ocr";
}

export interface OcrPaperDiagnosticModalOptions {
  paperKey: string;
  getClient: () => PaperForgeClient;
  onLocalRebuild?: (paperKey: string) => Promise<void> | void;
  onRerunOcr: (paperKey: string) => Promise<void> | void;
  onOpenNote?: (paperKey: string) => void;
  onOpenVersions?: (paperKey: string) => void;
}

export class OcrPaperDiagnosticModal extends Modal {
  private _opts: OcrPaperDiagnosticModalOptions;

  constructor(app: App, opts: OcrPaperDiagnosticModalOptions) {
    super(app);
    this._opts = opts;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pf-ocr-diag-modal");
    contentEl.createEl("h3", { text: t("ocr_diag_modal_title") });
    const statusBody = contentEl.createDiv({
      cls: "pf-ocr-diag-body",
      text: t("ocr_diag_loading"),
    });
    void this._loadAndRender(statusBody);
  }

  private async _loadAndRender(body: HTMLElement): Promise<void> {
    let row: OcrPaperRow | null = null;
    try {
      const rows = await this._opts
        .getClient()
        .queryOcrPapers([this._opts.paperKey]);
      row = rows.find((r) => r.key === this._opts.paperKey) ?? rows[0] ?? null;
    } catch (err: unknown) {
      body.empty();
      body.createDiv({
        cls: "pf-ocr-diag-error",
        text: err instanceof Error ? err.message : String(err),
      });
      this._renderActions(body, null);
      return;
    }

    body.empty();
    if (!row) {
      body.createDiv({
        cls: "pf-ocr-diag-empty",
        text: t("ocr_diag_no_record"),
      });
      this._renderActions(body, null);
      return;
    }

    body.createDiv({
      cls: "pf-ocr-diag-title",
      text: String(row.title_full || row.title || row.key),
    });

    const metaParts = [
      row.key,
      row.status ? `OCR: ${row.status}` : "",
      row.health ? `Health: ${row.health}` : "",
      row.model ? String(row.model) : "",
    ].filter(Boolean);
    if (metaParts.length > 0) {
      body.createDiv({
        cls: "pf-ocr-diag-meta",
        text: metaParts.join(" · "),
      });
    }

    const statsParts = [
      typeof row.pages === "number" ? `${row.pages} pages` : "",
      typeof row.figures === "number" ? `${row.figures} figures` : "",
      typeof row.tables === "number" ? `${row.tables} tables` : "",
      row.finished_at ? String(row.finished_at) : "",
    ].filter(Boolean);
    if (statsParts.length > 0) {
      body.createDiv({
        cls: "pf-ocr-diag-stats",
        text: statsParts.join(" · "),
      });
    }

    const action = resolveOcrDiagnosticAction(row);
    if (action === "healthy") {
      body.createDiv({
        cls: "pf-ocr-diag-healthy",
        text: t("ocr_diag_healthy_hint"),
      });
    } else if (row.recommended_action && row.recommended_action !== "none") {
      body.createDiv({
        cls: "pf-ocr-diag-hint",
        text: String(row.recommended_action),
      });
    }

    this._renderActions(body, row);
  }

  private _renderActions(
    container: HTMLElement,
    row: OcrPaperRow | null
  ): void {
    const actions = container.createDiv({ cls: "pf-ocr-diag-actions" });
    const primary = resolveOcrDiagnosticAction(row);

    if (
      (primary === "local_upgrade" || primary === "local_repair") &&
      this._opts.onLocalRebuild
    ) {
      const localBtn = actions.createEl("button", {
        cls: "mod-cta",
        text:
          primary === "local_upgrade"
            ? t("ocr_diag_local_upgrade")
            : t("ocr_diag_local_repair"),
        attr: { type: "button", "data-pf-testid": "ocr-diag-local-rebuild" },
      });
      localBtn.addEventListener("click", () => {
        this.close();
        void this._opts.onLocalRebuild?.(this._opts.paperKey);
      });
    }

    if (primary !== "healthy") {
      const rerunBtn = actions.createEl("button", {
        cls: primary === "rerun_ocr" ? "mod-cta" : "",
        text: t("ocr_diag_rerun"),
        attr: { type: "button", "data-pf-testid": "ocr-diag-rerun" },
      });
      rerunBtn.addEventListener("click", () => {
        this.close();
        void this._opts.onRerunOcr(this._opts.paperKey);
      });
    }

    if (this._opts.onOpenVersions) {
      const verBtn = actions.createEl("button", {
        text: t("ocr_diag_versions"),
        attr: { type: "button", "data-pf-testid": "ocr-diag-versions" },
      });
      verBtn.addEventListener("click", () => {
        this.close();
        this._opts.onOpenVersions?.(this._opts.paperKey);
      });
    }

    if (this._opts.onOpenNote) {
      const noteBtn = actions.createEl("button", {
        text: t("ocr_diag_open_note"),
        attr: { type: "button", "data-pf-testid": "ocr-diag-open-note" },
      });
      noteBtn.addEventListener("click", () => {
        this.close();
        this._opts.onOpenNote?.(this._opts.paperKey);
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
