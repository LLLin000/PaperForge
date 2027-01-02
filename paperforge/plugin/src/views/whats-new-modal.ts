import { App } from "obsidian";
import { GUIDE_IMAGES, type GuideImageKey } from "../assets/guide-images";
import {
  collectCompactItems,
  type ReleaseNoteHighlight,
  type ResolvedReleaseNotesPlan,
} from "../services/release-notes";
import { LAYER_PRIORITY } from "../uikit/layer-stack";
import { PaperForgeModal, type ModalLayerStackLike } from "./modals";

export interface WhatsNewModalOptions {
  plan: ResolvedReleaseNotesPlan;
  /** Optional layer stack override (falls back to plugin.layerStack). */
  layerStack?: ModalLayerStackLike | null;
  /** Subtle footer link allowing existing users to jump into the onboarding tour on demand. */
  onOpenQuickGuide?: () => void;
  /** Optional callback when an illustrated highlight's inline action button is clicked. */
  onAction?: (tabId: string) => void;
  /** Called once when the user acknowledges or closes the modal. */
  onAcknowledge?: () => void;
}

const KNOWN_GUIDE_IMAGES = new Set<string>(Object.keys(GUIDE_IMAGES));

function resolveHighlightImage(image: string): string {
  if (KNOWN_GUIDE_IMAGES.has(image)) {
    return GUIDE_IMAGES[image as GuideImageKey];
  }
  if (image.startsWith("data:image/")) {
    return image;
  }
  return GUIDE_IMAGES.hub;
}

/**
 * SemVer-tiered What's New modal strictly decoupled from onboarding (`QuickGuideModal`):
 * - `major` / `minor` (`X` or `Y` bump): illustrated card tour with optional inline actions.
 * - `patch` (`Z` bump): clean, compact bullet list without large banners.
 */
export class WhatsNewModal extends PaperForgeModal {
  private readonly opts: WhatsNewModalOptions;
  private activeIdx = 0;
  private acknowledged = false;
  private stepDots: HTMLElement[] = [];
  private stepIndicatorEl: HTMLElement | null = null;

  constructor(app: App, opts: WhatsNewModalOptions) {
    super(app);
    this.opts = opts;
  }

  onOpen(): void {
    const { plan } = this.opts;
    const isIllustrated =
      plan.displayMode === "illustrated" &&
      Boolean(plan.primaryEntry?.highlights?.length);
    const tierAttr = plan.primaryEntry?.tier ?? plan.upgradeTier ?? "patch";
    const modeCls = isIllustrated ? "is-illustrated" : "is-patch";

    const modalShell = (this as unknown as { modalEl?: HTMLElement }).modalEl;
    modalShell?.addClass?.("pf-whatsnew-modal", modeCls);
    modalShell?.classList?.add("pf-whatsnew-modal", modeCls);

    const { contentEl } = this;
    contentEl.empty();
    contentEl.classList.add("pf-whatsnew-modal", modeCls);
    contentEl.setAttribute("data-pf-testid", "whats-new-modal");
    contentEl.setAttribute("data-pf-whatsnew-tier", tierAttr);
    contentEl.setAttribute(
      "data-pf-whatsnew-mode",
      isIllustrated ? "illustrated" : "compact"
    );

    const displayVersion = plan.primaryEntry?.version || plan.currentBase;
    const header = contentEl.createDiv({ cls: "pf-whatsnew-header" });
    const titleRow = header.createDiv({ cls: "pf-whatsnew-title-row" });
    titleRow.createEl("h2", {
      attr: { id: "pf-whatsnew-modal-title" },
      text: `v${displayVersion} 更新说明`,
    });
    const badgeLabel =
      tierAttr === "major"
        ? "大版本"
        : tierAttr === "minor"
          ? "功能更新"
          : "修订更新";
    titleRow.createEl("span", {
      cls: `pf-whatsnew-tier-badge is-${tierAttr}`,
      text: badgeLabel,
    });
    if (plan.primaryEntry?.title) {
      header.createEl("p", {
        cls: "pf-whatsnew-subtitle",
        text: plan.primaryEntry.title,
      });
    }

    const bodyEl = contentEl.createDiv({ cls: "pf-whatsnew-body" });
    if (isIllustrated && plan.primaryEntry?.highlights) {
      this.renderIllustratedBody(bodyEl, plan.primaryEntry.highlights);
    } else {
      this.renderCompactBody(bodyEl);
    }

    const highlights = plan.primaryEntry?.highlights;
    const footer = contentEl.createDiv({ cls: "pf-whatsnew-footer" });
    if (isIllustrated && highlights && highlights.length > 1) {
      const stepRail = footer.createDiv({ cls: "pf-step-rail" });
      this.stepDots = highlights.map((_, i) =>
        stepRail.createEl("span", {
          cls: `pf-step-dot${i < this.activeIdx ? " is-done" : i === this.activeIdx ? " is-current" : ""}`,
          attr: { "aria-hidden": "true" },
        })
      );
      this.stepIndicatorEl = stepRail.createEl("span", {
        cls: "pf-guide-step-indicator",
        text: `${this.activeIdx + 1} / ${highlights.length}`,
        attr: { "data-pf-testid": "whats-new-step-indicator" },
      });
    } else {
      this.stepDots = [];
      this.stepIndicatorEl = null;
      footer.createDiv();
    }

    const footerActions = footer.createDiv({ cls: "pf-feedback-actions" });
    if (this.opts.onOpenQuickGuide) {
      const guideBtn = footerActions.createEl("button", {
        cls: "pf-help-link",
        text: "查看使用指南",
        attr: {
          type: "button",
          "data-pf-testid": "whats-new-open-guide",
        },
      });
      guideBtn.addEventListener("click", () => {
        this.markAcknowledged();
        this.close();
        this.opts.onOpenQuickGuide?.();
      });
    }

    const ackBtn = footerActions.createEl("button", {
      cls: "pf-set-btn mod-cta",
      text: "知道了",
      attr: {
        type: "button",
        "data-pf-testid": "whats-new-ack",
      },
    }) as HTMLButtonElement;
    ackBtn.addEventListener("click", () => {
      this.markAcknowledged();
      this.close();
    });

    const appPlugin = ((
      this.app as unknown as {
        plugins?: {
          plugins?: Record<string, { layerStack?: ModalLayerStackLike }>;
        };
      }
    )?.plugins?.plugins ?? {})["paperforge"];
    this.installA11y({
      role: "dialog",
      titleId: "pf-whatsnew-modal-title",
      initialFocusEl: ackBtn,
      layerStack: this.opts.layerStack ?? appPlugin?.layerStack ?? null,
      layerId: "pf-whats-new-modal",
      layerPriority: LAYER_PRIORITY.modal,
      onLayerDismiss: () => this.close(),
    });
  }

  private renderIllustratedBody(
    parent: HTMLElement,
    highlights: readonly ReleaseNoteHighlight[]
  ): void {
    const tabsEl = parent.createDiv({
      cls: "pf-guide-tabs pf-whatsnew-tabs",
      attr: { role: "tablist", "aria-label": "本版亮点" },
    });
    const stageHost = parent.createDiv({ cls: "pf-guide-stage" });
    const tabBtns: HTMLButtonElement[] = [];

    const renderSlide = (idx: number) => {
      const clamped = Math.max(0, Math.min(highlights.length - 1, idx));
      this.activeIdx = clamped;
      const h = highlights[clamped];

      tabBtns.forEach((btn, i) => {
        const active = i === clamped;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", String(active));
        btn.setAttribute("tabindex", active ? "0" : "-1");
      });

      stageHost.empty();
      const visual = stageHost.createDiv({ cls: "pf-guide-visual" });
      const img = visual.createEl("img", {
        cls: "pf-guide-img",
        attr: {
          src: resolveHighlightImage(h.image),
          alt: h.title,
          width: "960",
          height: "540",
          decoding: "async",
        },
      });
      img.setAttribute("data-pf-whatsnew-img", String(clamped));

      const caption = stageHost.createDiv({ cls: "pf-guide-caption" });
      const head = caption.createDiv({ cls: "pf-guide-step-head" });
      head.createEl("strong", { text: h.title });
      if (h.actionLabel && h.actionTab && this.opts.onAction) {
        const actionTab = h.actionTab;
        const actionBtn = head.createEl("button", {
          cls: "pf-set-btn is-ghost pf-guide-inline-btn",
          text: h.actionLabel,
          attr: {
            type: "button",
            "data-pf-testid": `whats-new-action-${clamped}`,
          },
        });
        actionBtn.addEventListener("click", () => {
          this.markAcknowledged();
          this.close();
          this.opts.onAction?.(actionTab);
        });
      }
      caption.createEl("p", { text: h.desc });
      this.stepDots.forEach((dot, i) => {
        dot.classList.toggle("is-done", i < clamped);
        dot.classList.toggle("is-current", i === clamped);
      });
      if (this.stepIndicatorEl) {
        this.stepIndicatorEl.textContent = `${clamped + 1} / ${highlights.length}`;
      }
    };

    highlights.forEach((h, i) => {
      const btn = tabsEl.createEl("button", {
        cls: `pf-guide-tab${i === this.activeIdx ? " is-active" : ""}`,
        text: h.tab || h.title,
        attr: {
          type: "button",
          role: "tab",
          "aria-selected": String(i === this.activeIdx),
          "data-pf-whatsnew-tab-btn": String(i),
        },
      }) as HTMLButtonElement;
      btn.addEventListener("click", () => renderSlide(i));
      tabBtns.push(btn);
    });

    renderSlide(this.activeIdx);
    this.renderSupplementaryBlocks(parent);
  }

  private renderCompactBody(parent: HTMLElement): void {
    const entry = this.opts.plan.primaryEntry;
    if (!entry) {
      parent.createEl("p", {
        cls: "pf-whatsnew-empty",
        text: `已更新至 v${this.opts.plan.currentBase}。`,
      });
      return;
    }

    const items = collectCompactItems(entry);
    if (items.length > 0) {
      const ul = parent.createEl("ul", {
        cls: "pf-whatsnew-list",
        attr: { "data-pf-testid": "whats-new-compact-list" },
      });
      for (const item of items) {
        ul.createEl("li", { text: item });
      }
    }

    if (
      Array.isArray(entry.recommended_actions) &&
      entry.recommended_actions.length > 0
    ) {
      const rec = parent.createDiv({ cls: "pf-whatsnew-note" });
      rec.createEl("strong", { text: "需要你操作" });
      const ul = rec.createEl("ul", { cls: "pf-whatsnew-list" });
      for (const act of entry.recommended_actions) {
        ul.createEl("li", { text: act });
      }
    }

    this.renderSupplementaryBlocks(parent);
  }

  private renderSupplementaryBlocks(parent: HTMLElement): void {
    const { bundledPatchEntries } = this.opts.plan;
    if (bundledPatchEntries.length === 0) return;

    const details = parent.createEl("details", {
      cls: "pf-whatsnew-details",
      attr: { "data-pf-testid": "whats-new-bundled-patches" },
    });
    details.createEl("summary", {
      text: `同时包含 ${bundledPatchEntries.length} 个修订更新`,
    });
    for (const patch of bundledPatchEntries) {
      const group = details.createDiv({ cls: "pf-whatsnew-patch-group" });
      group.createEl("strong", {
        text: `v${patch.version}（${patch.date}）`,
      });
      const ul = group.createEl("ul", { cls: "pf-whatsnew-list" });
      for (const item of collectCompactItems(patch)) {
        ul.createEl("li", { text: item });
      }
    }
  }

  private markAcknowledged(): void {
    if (this.acknowledged) return;
    this.acknowledged = true;
    this.opts.onAcknowledge?.();
  }

  onClose(): void {
    this.markAcknowledged();
    this.cleanupA11y();
    this.contentEl.empty();
  }
}
