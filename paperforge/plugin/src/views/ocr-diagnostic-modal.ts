import { App } from "obsidian";
import type {
  OcrPaperRow,
  PaperForgeClient,
} from "../client/paperforge-client";
import { getActiveLang, t } from "../i18n";
import { formatHumanError } from "../services/feedback";
import { PaperForgeModal } from "./modals";
import {
  formatCanonicalIndexStatusLabel,
  type CanonicalIndexStatus,
} from "./paper-interactions";

export type OcrDiagnosticPrimaryAction =
  "local_upgrade" | "local_repair" | "rerun_ocr" | "healthy";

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
        health === "green" ||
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

function isZhDiag(app?: App): boolean {
  return getActiveLang(app) === "zh";
}

const CANONICAL_STATUS_SET = new Set<CanonicalIndexStatus>([
  "no_pdf",
  "pdf_only",
  "indexing",
  "needs_repair",
  "indexed_text_only",
  "indexed",
]);

/**
 * Derive the canonical 6-state index status from an OCR diagnostic row.
 * Never labels bare OCR `done` / `indexed_text_only` as `indexed` unless
 * valid semantic vectors are confirmed present.
 */
export function resolveOcrRowCanonicalStatus(
  row: OcrPaperRow | null | undefined
): CanonicalIndexStatus | null {
  if (!row) return null;
  const idx = String(row.index_status ?? "")
    .trim()
    .toLowerCase();
  const validVectors = Number(row.valid_vector_count ?? 0);
  const semanticReady =
    row.semantic_ready === true ||
    (Number.isFinite(validVectors) && validVectors > 0);
  if (CANONICAL_STATUS_SET.has(idx as CanonicalIndexStatus)) {
    if (idx === "indexed_text_only" && semanticReady) return "indexed";
    return idx as CanonicalIndexStatus;
  }
  const s = String(row.status ?? "")
    .trim()
    .toLowerCase();
  if (s === "indexed") return "indexed";
  if (s === "indexed_text_only") {
    return semanticReady ? "indexed" : "indexed_text_only";
  }
  if (s === "done" || s === "completed" || s === "ready") {
    return semanticReady ? "indexed" : "indexed_text_only";
  }
  if (
    s === "done_degraded" ||
    s === "done_incomplete" ||
    s === "needs_repair" ||
    s === "failed" ||
    s === "error"
  ) {
    return "needs_repair";
  }
  if (
    s === "indexing" ||
    s === "running" ||
    s === "processing" ||
    s === "queued"
  ) {
    return "indexing";
  }
  if (s === "pdf_only" || s === "pending") {
    return "pdf_only";
  }
  if (
    s === "no_pdf" ||
    s === "nopdf" ||
    row.has_pdf === false ||
    row.pdf_file_missing === true
  ) {
    return "no_pdf";
  }
  return null;
}

export function formatOcrDiagnosticStatusLabel(
  row: OcrPaperRow,
  isZh: boolean
): string {
  const canonical = resolveOcrRowCanonicalStatus(row);
  if (canonical) {
    return formatCanonicalIndexStatusLabel(canonical, isZh ? "zh" : "en");
  }
  return String(row.status ?? "").trim();
}

const OCR_HEALTH_LABELS: Record<string, [string, string]> = {
  green: ["正常", "Healthy"],
  yellow: ["需关注", "Attention"],
  red: ["异常", "Error"],
  healthy: ["状态健康", "Healthy"],
  ok: ["状态健康", "Healthy"],
  ready: ["状态健康", "Healthy"],
  current: ["状态健康", "Healthy"],
  outdated: ["可本地免费升级", "Local upgrade available"],
  stale: ["可本地免费升级", "Local upgrade available"],
  upgrade: ["可本地免费升级", "Local upgrade available"],
  incomplete: ["需本地修复", "Needs local repair"],
  repair: ["需本地修复", "Needs local repair"],
  degraded: ["需本地修复", "Needs local repair"],
  conflict: ["源文件待核对", "Source conflict"],
  source_conflict: ["源文件待核对", "Source conflict"],
  quarantined: ["已异常隔离", "Quarantined"],
  missing: ["缺少 PDF 文件", "PDF missing"],
  pdf_missing: ["缺少 PDF 文件", "PDF missing"],
};

const OCR_REC_COPY: Record<string, [string, string]> = {
  none: [
    "当前解析产物状态正常，无需额外处理。",
    "OCR artifacts are healthy — no action needed.",
  ],
  add_pdf: [
    "当前条目缺少 PDF 文件，请先在 Zotero 中补充附件。",
    "No PDF attached — add the PDF in Zotero first.",
  ],
  review_source: [
    "检测到 PDF 源文件变动或冲突，请先核对来源文件。",
    "Source PDF changed or conflicts — review the source file first.",
  ],
  upgrade: [
    "检测到新版排版规则，可直接零费用在本地升级全文与图表结构。",
    "A newer layout version is available. Upgrade locally at zero OCR cost.",
  ],
  rebuild: [
    "部分本地产物缺失，可直接零费用本地修复，无需重新调用云端 OCR。",
    "Some derived local artifacts are missing. Repair locally without re-running cloud OCR.",
  ],
  re_ocr: [
    "建议重新运行 PDF 解析以生成完整的正文与图表结构。",
    "Re-run PDF parsing to regenerate structured full text and figures.",
  ],
  accept_existing: [
    "PDF 页数未变，可直接保留现有 OCR 结果（零费用）。",
    "Page count is unchanged — keep the existing OCR output at no cost.",
  ],
  lock_pdf: [
    "该条目包含多个 PDF 附件，请指定主 PDF 后继续。",
    "Multiple PDF attachments found — select the primary PDF to continue.",
  ],
};

function formatOcrHealthLabel(
  health: string | undefined,
  isZh: boolean
): string {
  const h = String(health ?? "")
    .trim()
    .toLowerCase();
  return h ? (OCR_HEALTH_LABELS[h]?.[isZh ? 0 : 1] ?? h) : "";
}

function formatRecommendedActionSentence(
  recommendedAction: string | undefined,
  primaryAction: OcrDiagnosticPrimaryAction,
  isZh: boolean
): string {
  const rec = String(recommendedAction ?? "")
    .trim()
    .toLowerCase();
  const key =
    rec in OCR_REC_COPY
      ? rec
      : rec === "rebuild_result" || rec === "repair"
        ? "rebuild"
        : rec === "retry_ocr" || rec === "rerun" || rec === "run"
          ? "re_ocr"
          : primaryAction === "local_upgrade"
            ? "upgrade"
            : primaryAction === "local_repair"
              ? "rebuild"
              : "";
  const pair = OCR_REC_COPY[key];
  if (pair) return pair[isZh ? 0 : 1];
  return isZh
    ? "建议先检查 PDF 来源，然后按需本地修复或重新解析。"
    : "Review the source PDF, then repair locally or re-run parsing as needed.";
}

export interface OcrPaperDiagnosticModalOptions {
  paperKey: string;
  getClient: () => PaperForgeClient;
  onLocalRebuild?: (paperKey: string) => Promise<void> | void;
  onRerunOcr: (paperKey: string) => Promise<void> | void;
  onOpenPdf?: (paperKey: string) => void;
  onOpenNote?: (paperKey: string) => void;
  onOpenVersions?: (paperKey: string) => void;
}

export class OcrPaperDiagnosticModal extends PaperForgeModal {
  private _opts: OcrPaperDiagnosticModalOptions;
  private _closed = false;
  private _loadSeq = 0;

  constructor(app: App, opts: OcrPaperDiagnosticModalOptions) {
    super(app);
    this._opts = opts;
  }

  onOpen(): void {
    this._closed = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pf-ocr-diag-modal");
    contentEl.createEl("h3", { text: t("ocr_diag_modal_title") });
    const statusBody = contentEl.createDiv({
      cls: "pf-ocr-diag-body",
      text: t("ocr_diag_loading"),
    });
    this.installA11y({ role: "dialog" });
    void this._loadAndRender(statusBody);
  }

  onClose(): void {
    this._closed = true;
    this._loadSeq += 1;
    this.cleanupA11y();
    this.contentEl.empty();
  }

  private async _loadAndRender(body: HTMLElement): Promise<void> {
    const seq = ++this._loadSeq;
    const client = this._opts.getClient();
    const capabilityPromise =
      typeof client.sdkOcrCapability === "function"
        ? client.sdkOcrCapability().catch(() => null)
        : Promise.resolve(null);

    let row: OcrPaperRow | null = null;
    try {
      const rows = await client.queryOcrPapers([this._opts.paperKey]);
      if (this._closed || seq !== this._loadSeq) return;
      row = rows.find((r) => r.key === this._opts.paperKey) ?? rows[0] ?? null;
    } catch (err: unknown) {
      if (this._closed || seq !== this._loadSeq) return;
      const isZh = isZhDiag(this.app);
      body.empty();
      body.createDiv({
        cls: "pf-ocr-diag-error",
        attr: { role: "alert", "data-pf-testid": "ocr-diag-error" },
        text: formatHumanError(err),
      });
      const retryWrap = body.createDiv({ cls: "pf-ocr-diag-retry-row" });
      const retryBtn = retryWrap.createEl("button", {
        cls: "pf-btn pf-btn-secondary",
        text: t("retry") || (isZh ? "重试" : "Retry"),
        attr: { type: "button", "data-pf-testid": "ocr-diag-retry" },
      });
      retryBtn.addEventListener("click", () => {
        body.empty();
        body.textContent = t("ocr_diag_loading");
        void this._loadAndRender(body);
      });
      this._renderActions(body, null);
      this._a11yHandle?.focusInitial(retryBtn);
      return;
    }

    const sdkCap = await capabilityPromise;
    if (this._closed || seq !== this._loadSeq) return;

    body.empty();
    if (!row) {
      body.createDiv({
        cls: "pf-ocr-diag-empty",
        text: t("ocr_diag_no_record"),
      });
      this._renderActions(body, null);
      this._a11yHandle?.focusInitial();
      return;
    }

    const isZh = isZhDiag(this.app);
    const card = body.createDiv({ cls: "pf-ocr-diag-card" });
    card.createDiv({
      cls: "pf-ocr-diag-title",
      text: String(row.title_full || row.title || row.key),
    });

    const badges = card.createDiv({ cls: "pf-ocr-diag-badges" });
    const statusText = formatOcrDiagnosticStatusLabel(row, isZh);
    const healthText = formatOcrHealthLabel(row.health, isZh);
    if (statusText) {
      badges.createSpan({
        cls: "pf-asset-upgrade-chip",
        text: isZh ? `解析：${statusText}` : `Status: ${statusText}`,
      });
    }
    if (healthText) {
      badges.createSpan({
        cls: "pf-asset-upgrade-chip",
        text: isZh ? `健康度：${healthText}` : `Health: ${healthText}`,
      });
    }
    if (sdkCap?.capability?.available === true) {
      const ver = String(sdkCap.capability.tool_version ?? "").trim();
      badges.createSpan({
        cls: "pf-asset-upgrade-chip",
        attr: { "data-pf-testid": "ocr-diag-native-engine" },
        text: ver
          ? t("ocr_diag_native_engine_ready").replace("{version}", ver)
          : t("ocr_diag_native_engine_ready_no_ver"),
      });
    }

    const metaParts = [row.key, row.model ? String(row.model) : ""].filter(
      Boolean
    );
    if (metaParts.length > 0) {
      card.createDiv({
        cls: "pf-ocr-diag-meta",
        text: metaParts.join(" · "),
      });
    }

    const statsParts = [
      typeof row.pages === "number"
        ? isZh
          ? `${row.pages} 页`
          : `${row.pages} pages`
        : "",
      typeof row.figures === "number"
        ? isZh
          ? `${row.figures} 张图`
          : `${row.figures} figures`
        : "",
      typeof row.tables === "number"
        ? isZh
          ? `${row.tables} 个表`
          : `${row.tables} tables`
        : "",
      row.finished_at ? String(row.finished_at) : "",
    ].filter(Boolean);
    if (statsParts.length > 0) {
      card.createDiv({
        cls: "pf-ocr-diag-stats",
        text: statsParts.join(" · "),
      });
    }

    const errReason = String(row.error_summary ?? "").trim();
    if (errReason) {
      card.createDiv({
        cls: "pf-ocr-diag-error",
        text: errReason,
      });
    }

    const action = resolveOcrDiagnosticAction(row);
    if (action === "healthy") {
      card.createDiv({
        cls: "pf-ocr-diag-healthy pf-ocr-diag-rec",
        text: t("ocr_diag_healthy_hint"),
      });
    } else if (row.recommended_action && row.recommended_action !== "none") {
      card.createDiv({
        cls: "pf-ocr-diag-hint pf-ocr-diag-rec",
        text: formatRecommendedActionSentence(
          row.recommended_action,
          action,
          isZh
        ),
      });
    }

    this._renderActions(body, row);
    this._a11yHandle?.focusInitial();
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

    if (row?.can_redo !== false) {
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

    if (this._opts.onOpenPdf) {
      const pdfBtn = actions.createEl("button", {
        text: isZhDiag(this.app) ? "打开 PDF" : "Open PDF",
        attr: { type: "button", "data-pf-testid": "ocr-diag-open-pdf" },
      });
      pdfBtn.addEventListener("click", () => {
        this.close();
        this._opts.onOpenPdf?.(this._opts.paperKey);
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
}
