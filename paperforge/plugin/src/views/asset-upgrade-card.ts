import { t } from "../i18n";
import { setPfIcon } from "./icons";

export interface RenderAssetUpgradeRuleDetail {
  id: string;
  summary_zh?: string;
  summary_en?: string;
  count: number;
}

export interface RenderAssetUpgradeQuarantinedItem {
  zotero_key: string;
  title?: string;
  error_class: string;
  error_code: string;
  error_msg: string;
  retry_count: number;
  remediation_zh: string;
  remediation_en: string;
}

export interface RenderAssetUpgradeCardOptions {
  isRunning: boolean;
  localRebuildable: number;
  totalPapers: number;
  pipelineVersion?: string;
  ruleDetails?: RenderAssetUpgradeRuleDetail[];
  quarantinedItems?: RenderAssetUpgradeQuarantinedItem[];
  needsReOcrCount?: number;
  needsReOcrItems?: { zotero_key: string; title?: string; reason_code?: string }[];
  onReOcrNeeds?: (keys: string[]) => void;
  quarantineOpen?: boolean;
  onToggleQuarantine?: (open: boolean) => void;
  resolvePaperTitle?: (key: string) => string;
  onOpenPaper?: (key: string) => void;
  progress?: { current: number; total: number; key: string } | null;
  canStop?: boolean;
  /** Exact execution list when known; overrides the count for display too. */
  upgradeKeys?: string[];
  /** plan_complete===false: no dispatch affordance, only re-detect. */
  planIncomplete?: boolean;
  /** Non-fatal refresh error detail when catalog calibration failed. */
  refreshError?: string;
  onRedetect?: () => void;
  onStartUpgrade?: (keys: string[]) => void;
  onStop?: () => void;
  onRetryQuarantined?: (keys?: string[]) => void;
}

export function updateAssetUpgradeProgress(
  card: HTMLElement,
  progress: RenderAssetUpgradeCardOptions["progress"]
): void {
  const meta = card.querySelector<HTMLElement>(
    ".pf-asset-upgrade-progress-meta"
  );
  const fill = card.querySelector<HTMLElement>(".pf-asset-upgrade-bar-fill");
  if (!meta || !fill) return;
  const { current = 0, total = 0, key } = progress ?? {};
  const known = total > 0 && current >= 0 && current <= total;
  const pct = known ? Math.round((current / total) * 100) : 0;
  meta.children[0].textContent =
    (known ? `${current}/${total}` : t("activity_ocr")) +
    (key ? ` — ${key}` : "");
  meta.children[1].textContent = known ? `${pct}%` : "";
  fill.style.width = known ? `${pct}%` : "";
  fill.parentElement!.hidden = !known;
  if (known) {
    fill.setAttribute("aria-valuenow", String(current));
    fill.setAttribute("aria-valuemax", String(total));
  } else {
    fill.removeAttribute("aria-valuenow");
    fill.removeAttribute("aria-valuemax");
  }
}

/**
 * Render the DS-4 zero-cost local asset upgrade card (idle, running, and quarantined states).
 * Uses AsterLab surface + hairline framing with zero UI emojis.
 */
export function renderAssetUpgradeCard(
  container: HTMLElement,
  opts: RenderAssetUpgradeCardOptions
): HTMLElement | null {
  const qItems = opts.quarantinedItems ?? [];
  const needsReOcr = opts.needsReOcrCount ?? 0;
  const planIncomplete = opts.planIncomplete === true;
  const upKeys = opts.upgradeKeys;
  const shownUpgradeCount = upKeys ? upKeys.length : opts.localRebuildable;
  if (
    !opts.isRunning &&
    shownUpgradeCount <= 0 &&
    qItems.length === 0 &&
    needsReOcr <= 0 &&
    !planIncomplete
  ) {
    return null;
  }

  const card = container.createDiv({
    cls: ["pf-asset-upgrade-card", opts.isRunning ? "is-running" : ""]
      .filter(Boolean)
      .join(" "),
  });

  if (opts.isRunning) {
    const head = card.createDiv({ cls: "pf-asset-upgrade-head" });
    setPfIcon(
      head.createSpan({ cls: "pf-asset-upgrade-icon is-spinning" }),
      "refresh-cw",
      14
    );
    head.createSpan({
      cls: "pf-asset-upgrade-title",
      text: t("ocr_local_upgrade_running"),
    });

    const metaRow = card.createDiv({ cls: "pf-asset-upgrade-progress-meta" });
    metaRow.createSpan({ cls: "pf-tnum" });
    metaRow.createSpan({ cls: "pf-asset-upgrade-pct pf-tnum" });
    const bar = card.createDiv({ cls: "pf-asset-upgrade-bar" });
    bar.createDiv({
      cls: "pf-asset-upgrade-bar-fill",
      attr: { role: "progressbar", "aria-valuemin": "0" },
    });
    updateAssetUpgradeProgress(card, opts.progress);

    if (Array.isArray(opts.ruleDetails) && opts.ruleDetails.length > 0) {
      const isZh = t("nav_close") === "关闭";
      const rulesWrap = card.createDiv({ cls: "pf-asset-upgrade-rules" });
      for (const rule of opts.ruleDetails) {
        const label =
          (isZh ? rule.summary_zh : rule.summary_en) ||
          rule.summary_zh ||
          rule.summary_en ||
          rule.id;
        rulesWrap.createSpan({
          cls: "pf-asset-upgrade-rule-pill pf-tnum",
          text: isZh
            ? `${label} · ${rule.count} 篇`
            : `${label} (${rule.count})`,
        });
      }
    }

    card.createEl("div", {
      cls: "pf-bg-safe-hint",
      text: t("bg_safe_close_hint"),
    });

    if (opts.canStop && opts.onStop) {
      const actions = card.createDiv({ cls: "pf-asset-upgrade-actions" });
      const stopBtn = actions.createEl("button", {
        cls: "pf-action-btn pf-action-btn--secondary mod-warning",
        attr: { type: "button" },
        text: t("ocr_stop_batch"),
      });
      stopBtn.addEventListener("click", () => opts.onStop?.());
    }
    return card;
  }

  const isZhCard = t("nav_close") === "关闭";
  if (planIncomplete) {
    card.createEl("p", {
      cls: "pf-asset-upgrade-desc",
      text: opts.refreshError || t("ocr_plan_incomplete"),
      attr: { "data-pf-testid": "ocr-plan-incomplete" },
    });
    if (opts.onRedetect) {
      const actions = card.createDiv({ cls: "pf-asset-upgrade-actions" });
      const btn = actions.createEl("button", {
        cls: "pf-action-btn",
        attr: { type: "button", "data-pf-testid": "ocr-plan-redetect" },
        text: t("ocr_ws_redetect"),
      });
      btn.addEventListener("click", () => opts.onRedetect?.());
    }
  }
  if (!planIncomplete && shownUpgradeCount > 0) {
    const head = card.createDiv({ cls: "pf-asset-upgrade-head" });
    setPfIcon(
      head.createSpan({ cls: "pf-asset-upgrade-icon" }),
      "sparkles",
      14
    );
    head.createSpan({
      cls: "pf-asset-upgrade-title pf-tnum",
      text: t("ocr_local_upgrade_title")
        .replace("{stale}", String(shownUpgradeCount))
        .replace(
          "{total}",
          String(Math.max(opts.totalPapers, shownUpgradeCount))
        ),
    });
    if (opts.pipelineVersion) {
      head.createSpan({
        cls: "pf-asset-upgrade-ver pf-tnum",
        text: `v${opts.pipelineVersion}`,
      });
    }

    card.createEl("p", {
      cls: "pf-asset-upgrade-desc",
      text: t("ocr_local_upgrade_desc"),
    });

    if (Array.isArray(opts.ruleDetails) && opts.ruleDetails.length > 0) {
      const rulesWrap = card.createDiv({ cls: "pf-asset-upgrade-rules" });
      for (const rule of opts.ruleDetails) {
        const label =
          (isZhCard ? rule.summary_zh : rule.summary_en) ||
          rule.summary_zh ||
          rule.summary_en ||
          rule.id;
        rulesWrap.createSpan({
          cls: "pf-asset-upgrade-rule-pill pf-tnum",
          text: isZhCard
            ? `${label} · ${rule.count} 篇`
            : `${label} (${rule.count})`,
        });
      }
    }

    const chips = card.createDiv({ cls: "pf-asset-upgrade-chips" });
    for (const key of [
      "ocr_local_upgrade_pill_free",
      "ocr_local_upgrade_pill_resume",
      "ocr_local_upgrade_pill_reuse",
    ] as const) {
      chips.createSpan({
        cls: "pf-asset-upgrade-chip",
        text: t(key),
      });
    }

    const actions = card.createDiv({ cls: "pf-asset-upgrade-actions" });
    const btn = actions.createEl("button", {
      cls: "pf-action-btn mod-cta pf-tnum",
      attr: { type: "button" },
      text: t("ocr_local_upgrade_btn").replace(
        "{stale}",
        String(shownUpgradeCount)
      ),
    });
    btn.disabled = upKeys !== undefined && upKeys.length === 0;
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      opts.onStartUpgrade?.(upKeys ?? []);
    });
  }

  if (qItems.length > 0 || needsReOcr > 0) {
    const qBox = card.createEl("details", {
      cls: "pf-asset-upgrade-quarantine",
      attr: { "data-pf-testid": "ocr-quarantine-details" },
    });
    if (opts.quarantineOpen) qBox.setAttribute("open", "");
    qBox.addEventListener("toggle", () => {
      opts.onToggleQuarantine?.(qBox.open);
    });
    const summaryText = isZhCard
      ? [
          qItems.length > 0 ? `${qItems.length} 篇异常隔离` : "",
          needsReOcr > 0 ? `${needsReOcr} 篇需重新解析 OCR` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : [
          qItems.length > 0 ? `${qItems.length} quarantined` : "",
          needsReOcr > 0 ? `${needsReOcr} need re-OCR` : "",
        ]
          .filter(Boolean)
          .join(" · ");
    qBox.createEl("summary", {
      cls: "pf-asset-upgrade-quarantine-summary pf-tnum",
      text: summaryText,
    });
    const reOcrItems = opts.needsReOcrItems ?? [];
    const showRetryAll =
      qItems.length > 0 && Boolean(opts.onRetryQuarantined) && !planIncomplete;
    const showReOcrAll =
      reOcrItems.length > 0 && Boolean(opts.onReOcrNeeds) && !planIncomplete;
    // Keep interactive <button> controls OUTSIDE <summary> (valid HTML / accessible)
    if (showRetryAll || showReOcrAll) {
      const toolbar = qBox.createDiv({ cls: "pf-quarantine-toolbar" });
      if (showRetryAll) {
        const retryAllBtn = toolbar.createEl("button", {
          cls: "pf-asset-upgrade-retry-btn",
          attr: {
            type: "button",
            "data-pf-testid": "ocr-quarantine-retry-all",
          },
          text: isZhCard ? "重试隔离文献" : "Retry quarantined",
        });
        retryAllBtn.addEventListener("click", () => {
          opts.onRetryQuarantined?.(qItems.map((q) => q.zotero_key));
        });
      }
      if (showReOcrAll) {
        const reOcrBtn = toolbar.createEl("button", {
          cls: "pf-asset-upgrade-retry-btn",
          attr: { type: "button", "data-pf-testid": "ocr-reocr-btn" },
          text: isZhCard
            ? `重新解析 OCR（${reOcrItems.length} 篇）`
            : `Re-OCR (${reOcrItems.length})`,
        });
        reOcrBtn.addEventListener("click", () => {
          opts.onReOcrNeeds?.(reOcrItems.map((q) => q.zotero_key));
        });
      }
    }
    const formatTitle = (key: string, explicitTitle?: string): string => {
      const tStr = explicitTitle?.trim();
      if (tStr) return tStr;
      const resolved = opts.resolvePaperTitle?.(key)?.trim();
      return resolved || key;
    };
    const formatReOcrReasonLabel = (code?: string): string => {
      if (code === "source_missing") {
        return isZhCard ? "缺少 PDF" : "Missing PDF";
      }
      if (code === "tier0_missing") {
        return isZhCard ? "原始解析缺失" : "Missing OCR source";
      }
      return isZhCard ? "需重新解析" : "Needs re-OCR";
    };
    const listEl = qBox.createDiv({ cls: "pf-asset-upgrade-quarantine-list" });
    for (const q of qItems.slice(0, 20)) {
      const row = listEl.createDiv({ cls: "pf-asset-upgrade-quarantine-row" });
      const top = row.createDiv({ cls: "pf-asset-upgrade-quarantine-top" });
      const label = formatTitle(q.zotero_key, q.title);
      if (opts.onOpenPaper) {
        const titleBtn = top.createEl("button", {
          cls: "pf-recovery-title-btn pf-quarantine-key",
          text: label,
          attr: {
            type: "button",
            title: label !== q.zotero_key ? `${label} (${q.zotero_key})` : q.zotero_key,
          },
        });
        titleBtn.addEventListener("click", () => opts.onOpenPaper?.(q.zotero_key));
      } else {
        top.createSpan({ cls: "pf-tnum pf-quarantine-key", text: label });
      }
      top.createSpan({
        cls: "pf-quarantine-badge",
        text: `${q.error_class}${q.error_code ? ` · ${q.error_code}` : ""}`,
      });
      if (opts.onRetryQuarantined && !planIncomplete) {
        const oneRetry = top.createEl("button", {
          cls: "pf-btn pf-btn-ghost",
          text: isZhCard ? "重试" : "Retry",
          attr: { type: "button" },
        });
        oneRetry.addEventListener("click", () => {
          opts.onRetryQuarantined?.([q.zotero_key]);
        });
      }
      row.createDiv({
        cls: "pf-quarantine-rem",
        text: isZhCard ? q.remediation_zh : q.remediation_en,
      });
      if (q.error_msg) {
        row.createDiv({ cls: "pf-quarantine-msg", text: q.error_msg });
      }
    }
    for (const item of reOcrItems.slice(0, 20)) {
      const row = listEl.createDiv({ cls: "pf-asset-upgrade-quarantine-row" });
      const top = row.createDiv({ cls: "pf-asset-upgrade-quarantine-top" });
      const label = formatTitle(item.zotero_key, item.title);
      if (opts.onOpenPaper) {
        const titleBtn = top.createEl("button", {
          cls: "pf-recovery-title-btn pf-quarantine-key",
          text: label,
          attr: {
            type: "button",
            title:
              label !== item.zotero_key
                ? `${label} (${item.zotero_key})`
                : item.zotero_key,
          },
        });
        titleBtn.addEventListener("click", () =>
          opts.onOpenPaper?.(item.zotero_key)
        );
      } else {
        top.createSpan({
          cls: "pf-tnum pf-quarantine-key",
          text: label,
        });
      }
      top.createSpan({
        cls: "pf-quarantine-badge",
        text: formatReOcrReasonLabel(item.reason_code),
      });
      if (opts.onReOcrNeeds && !planIncomplete) {
        const oneReOcr = top.createEl("button", {
          cls: "pf-btn pf-btn-ghost",
          text: isZhCard ? "重新解析" : "Re-OCR",
          attr: { type: "button" },
        });
        oneReOcr.addEventListener("click", () => {
          opts.onReOcrNeeds?.([item.zotero_key]);
        });
      }
      row.createDiv({
        cls: "pf-quarantine-rem",
        text:
          item.reason_code === "source_missing"
            ? isZhCard
              ? "缺少 PDF 来源，补齐 PDF 并同步后重新解析"
              : "Missing PDF source — add the PDF, sync, then re-OCR"
            : item.reason_code === "tier0_missing"
              ? isZhCard
                ? "原始 OCR 结果缺失，可重新解析"
                : "Raw OCR result missing — re-OCR available"
              : isZhCard
                ? "已标记需重新解析"
                : "Marked for re-OCR",
      });
    }
  }

  return card;
}
