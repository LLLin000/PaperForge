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

function isZhDiag(): boolean {
  return t("nav_close") === "关闭";
}

function formatOcrStatusLabel(
  status: string | undefined,
  isZh: boolean
): string {
  const s = String(status ?? "")
    .trim()
    .toLowerCase();
  if (!s) return "";
  switch (s) {
    case "done":
    case "completed":
    case "ready":
      return isZh ? "解析完成" : "Parsed";
    case "running":
    case "processing":
      return isZh ? "解析中" : "Parsing";
    case "pending":
    case "queued":
      return isZh ? "待解析" : "Pending";
    case "failed":
    case "error":
      return isZh ? "解析失败" : "Failed";
    case "no_pdf":
    case "nopdf":
      return isZh ? "无 PDF" : "No PDF";
    default:
      return s;
  }
}

function formatOcrHealthLabel(
  health: string | undefined,
  isZh: boolean
): string {
  const h = String(health ?? "")
    .trim()
    .toLowerCase();
  if (!h) return "";
  switch (h) {
    case "healthy":
    case "ok":
    case "ready":
    case "current":
      return isZh ? "状态健康" : "Healthy";
    case "outdated":
    case "stale":
    case "upgrade":
      return isZh ? "可本地免费升级" : "Local upgrade available";
    case "incomplete":
    case "repair":
    case "degraded":
      return isZh ? "需本地修复" : "Needs local repair";
    case "conflict":
    case "source_conflict":
      return isZh ? "源文件待核对" : "Source conflict";
    case "quarantined":
      return isZh ? "已异常隔离" : "Quarantined";
    case "missing":
    case "pdf_missing":
      return isZh ? "缺少 PDF 文件" : "PDF missing";
    default:
      return h;
  }
}

function formatRecommendedActionSentence(
  recommendedAction: string | undefined,
  primaryAction: OcrDiagnosticPrimaryAction,
  isZh: boolean
): string {
  const rec = String(recommendedAction ?? "")
    .trim()
    .toLowerCase();
  if (rec === "upgrade" || primaryAction === "local_upgrade") {
    return isZh
      ? "检测到新版排版规则，可直接零费用在本地升级全文与图表结构。"
      : "A newer layout version is available. Upgrade locally at zero OCR cost.";
  }
  if (
    rec === "rebuild" ||
    rec === "repair" ||
    primaryAction === "local_repair"
  ) {
    return isZh
      ? "部分本地产物缺失，可直接零费用本地修复，无需重新调用云端 OCR。"
      : "Some derived local artifacts are missing. Repair locally without re-running cloud OCR.";
  }
  if (rec === "re_ocr" || rec === "rerun" || rec === "run") {
    return isZh
      ? "建议重新运行 PDF 解析以生成完整的正文与图表结构。"
      : "Re-run PDF parsing to regenerate structured full text and figures.";
  }
  if (rec === "accept_existing") {
    return isZh
      ? "PDF 页数未变，可直接保留现有 OCR 结果（零费用）。"
      : "Page count is unchanged — keep the existing OCR output at no cost.";
  }
  if (rec === "lock_pdf") {
    return isZh
      ? "该条目包含多个 PDF 附件，请指定主 PDF 后继续。"
      : "Multiple PDF attachments found — select the primary PDF to continue.";
  }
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
    const client = this._opts.getClient();
    const capabilityPromise =
      typeof client.sdkOcrCapability === "function"
        ? client.sdkOcrCapability().catch(() => null)
        : Promise.resolve(null);

    let row: OcrPaperRow | null = null;
    try {
      const rows = await client.queryOcrPapers([this._opts.paperKey]);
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

    const sdkCap = await capabilityPromise;

    body.empty();
    if (!row) {
      body.createDiv({
        cls: "pf-ocr-diag-empty",
        text: t("ocr_diag_no_record"),
      });
      this._renderActions(body, null);
      return;
    }

    const isZh = isZhDiag();
    const card = body.createDiv({ cls: "pf-ocr-diag-card" });
    card.createDiv({
      cls: "pf-ocr-diag-title",
      text: String(row.title_full || row.title || row.key),
    });

    const badges = card.createDiv({ cls: "pf-ocr-diag-badges" });
    const statusText = formatOcrStatusLabel(row.status, isZh);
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

    if (this._opts.onOpenPdf) {
      const pdfBtn = actions.createEl("button", {
        text: isZhDiag() ? "打开 PDF" : "Open PDF",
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

  onClose(): void {
    this.contentEl.empty();
  }
}
