import { t } from "../i18n";
import { setPfIcon } from "./icons";

export interface RenderAssetUpgradeCardOptions {
  isRunning: boolean;
  localRebuildable: number;
  totalPapers: number;
  pipelineVersion?: string;
  progress?: { current: number; total: number; key: string } | null;
  canStop?: boolean;
  onStartUpgrade?: () => void;
  onStop?: () => void;
}

/**
 * Render the DS-4 zero-cost local asset upgrade card (idle & running states).
 * Uses AsterLab surface + hairline framing with zero UI emojis.
 */
export function renderAssetUpgradeCard(
  container: HTMLElement,
  opts: RenderAssetUpgradeCardOptions
): HTMLElement | null {
  if (!opts.isRunning && opts.localRebuildable <= 0) {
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

    const cur = Math.max(0, opts.progress?.current ?? 0);
    const total = Math.max(
      1,
      opts.progress?.total ?? Math.max(1, opts.localRebuildable)
    );
    const pct = Math.min(100, Math.round((cur / total) * 100));
    const keySuffix = opts.progress?.key ? ` — ${opts.progress.key}` : "";

    const metaRow = card.createDiv({ cls: "pf-asset-upgrade-progress-meta" });
    metaRow.createSpan({
      cls: "pf-tnum",
      text: `${cur}/${total}${keySuffix}`,
    });
    metaRow.createSpan({
      cls: "pf-asset-upgrade-pct pf-tnum",
      text: `${pct}%`,
    });

    const bar = card.createDiv({ cls: "pf-asset-upgrade-bar" });
    bar.createDiv({
      cls: "pf-asset-upgrade-bar-fill",
      attr: {
        style: `width: ${pct}%`,
        role: "progressbar",
        "aria-valuenow": String(cur),
        "aria-valuemin": "0",
        "aria-valuemax": String(total),
      },
    });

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

  const head = card.createDiv({ cls: "pf-asset-upgrade-head" });
  setPfIcon(head.createSpan({ cls: "pf-asset-upgrade-icon" }), "sparkles", 14);
  head.createSpan({
    cls: "pf-asset-upgrade-title pf-tnum",
    text: t("ocr_local_upgrade_title")
      .replace("{stale}", String(opts.localRebuildable))
      .replace(
        "{total}",
        String(Math.max(opts.totalPapers, opts.localRebuildable))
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
      String(opts.localRebuildable)
    ),
  });
  btn.addEventListener("click", () => opts.onStartUpgrade?.());

  return card;
}
