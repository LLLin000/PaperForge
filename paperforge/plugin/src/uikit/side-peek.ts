/**
 * Linear/Twenty-style right slide-over detail drawer (SidePeek).
 * Mirrors `cellplanner-replica/prototypes/mygo-run/internal/uikit/kit/side_peek.go`.
 */

import { t } from "../i18n";
import { createPfIconBtn, setPfIcon, type PfIconName } from "../views/icons";
import { applyElevation } from "./elevation";
import type { LayerStack } from "./layer-stack";

export interface SidePeekOptions {
  id?: string;
  title: string;
  subtitle?: string;
  icon?: PfIconName;
  width?: number;
  layerStack?: LayerStack;
  renderHeaderActions?: (parent: HTMLElement) => void;
  renderBody: (bodyEl: HTMLElement) => void;
  renderFooter?: (footerEl: HTMLElement) => void;
  onClose?: () => void;
}

export class SidePeekController {
  private _hostEl: HTMLElement;
  private _opts: SidePeekOptions;
  private _rootEl: HTMLElement | null = null;
  private _open = false;
  private _previousFocus: HTMLElement | null = null;
  private _exitTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly _layerId: string;

  constructor(hostEl: HTMLElement, opts: SidePeekOptions) {
    this._hostEl = hostEl;
    this._opts = opts;
    this._layerId = opts.id || "pf-kit-sidepeek";
  }

  isOpen(): boolean {
    return this._open;
  }

  open(nextOpts?: Partial<SidePeekOptions>): void {
    if (nextOpts) {
      this._opts = { ...this._opts, ...nextOpts };
    }
    const doc = this._hostEl.ownerDocument || document;
    if (!this._open) {
      this._previousFocus = (doc.activeElement as HTMLElement | null) ?? null;
    }
    if (this._exitTimer) {
      clearTimeout(this._exitTimer);
      this._exitTimer = null;
    }
    this._open = true;
    this._mount();
    this._opts.layerStack?.register(
      this._layerId,
      () => this.close(),
      "drawer"
    );
  }

  /** Refresh an already-open SidePeek drawer in-place without closing or stealing focus. */
  update(nextOpts?: Partial<SidePeekOptions>): void {
    if (!this._open || !this._rootEl) return;
    if (nextOpts) {
      this._opts = { ...this._opts, ...nextOpts };
    }
    const root = this._rootEl;
    root.setAttribute("aria-label", this._opts.title);

    const titleEl = root.querySelector<HTMLElement>(".pf-kit-sidepeek-title");
    if (titleEl && titleEl.textContent !== this._opts.title) {
      titleEl.textContent = this._opts.title;
    }

    const titles = root.querySelector<HTMLElement>(".pf-kit-sidepeek-titles");
    if (titles) {
      let subEl = titles.querySelector<HTMLElement>(
        ".pf-kit-sidepeek-subtitle"
      );
      if (this._opts.subtitle) {
        if (!subEl) {
          const doc = this._hostEl.ownerDocument || document;
          subEl = doc.createElement("div");
          subEl.className = "pf-kit-sidepeek-subtitle";
          titles.appendChild(subEl);
        }
        if (subEl.textContent !== this._opts.subtitle) {
          subEl.textContent = this._opts.subtitle;
        }
      } else if (subEl) {
        subEl.remove();
      }
    }

    const header = root.querySelector<HTMLElement>(".pf-kit-sidepeek-header");
    const closeBtn = root.querySelector<HTMLElement>(".pf-kit-sidepeek-close");
    if (header) {
      let actionsEl = header.querySelector<HTMLElement>(
        ".pf-kit-sidepeek-header-actions"
      );
      if (this._opts.renderHeaderActions) {
        if (!actionsEl) {
          const doc = this._hostEl.ownerDocument || document;
          actionsEl = doc.createElement("div");
          actionsEl.className = "pf-kit-sidepeek-header-actions";
          header.insertBefore(actionsEl, closeBtn);
        } else {
          actionsEl.textContent = "";
        }
        this._opts.renderHeaderActions(actionsEl);
      } else if (actionsEl) {
        actionsEl.remove();
      }
    }

    const body = root.querySelector<HTMLElement>(".pf-kit-sidepeek-body");
    if (body) {
      const savedScrollTop = body.scrollTop;
      body.textContent = "";
      this._opts.renderBody(body);
      body.scrollTop = savedScrollTop;
    }

    const panel = root.querySelector<HTMLElement>(".pf-kit-sidepeek-panel");
    if (panel) {
      let footer = panel.querySelector<HTMLElement>(".pf-kit-sidepeek-footer");
      if (this._opts.renderFooter) {
        if (!footer) {
          const doc = this._hostEl.ownerDocument || document;
          footer = doc.createElement("div");
          footer.className = "pf-kit-sidepeek-footer";
          panel.appendChild(footer);
        } else {
          footer.textContent = "";
        }
        this._opts.renderFooter(footer);
      } else if (footer) {
        footer.remove();
      }
    }
  }

  close(): void {
    if (!this._open) return;
    this._open = false;
    this._opts.layerStack?.unregister(this._layerId);

    const root = this._rootEl;
    const prevFocus = this._previousFocus;
    this._previousFocus = null;

    if (root) {
      root.dataset.state = "closed";
      const hasActiveAnimations =
        typeof root.getAnimations === "function" &&
        root.getAnimations({ subtree: true }).length > 0;
      if (hasActiveAnimations) {
        this._exitTimer = setTimeout(() => {
          this._exitTimer = null;
          if (!this._open && this._rootEl === root) {
            root.remove();
            this._rootEl = null;
          }
        }, 150);
      } else {
        root.remove();
        this._rootEl = null;
      }
    }

    if (
      prevFocus &&
      prevFocus.isConnected &&
      typeof prevFocus.focus === "function"
    ) {
      try {
        prevFocus.focus();
      } catch {
        // Ignore unfocusable previous targets
      }
    } else if (
      this._hostEl?.isConnected &&
      typeof this._hostEl.focus === "function"
    ) {
      if (this._hostEl.tabIndex < 0 && !this._hostEl.hasAttribute("tabindex")) {
        this._hostEl.tabIndex = -1;
      }
      try {
        this._hostEl.focus();
      } catch {
        // Ignore unfocusable host fallback
      }
    }
    this._opts.onClose?.();
  }

  destroy(): void {
    if (this._exitTimer) {
      clearTimeout(this._exitTimer);
      this._exitTimer = null;
    }
    this._opts.layerStack?.unregister(this._layerId);
    this._rootEl?.remove();
    this._rootEl = null;
    this._previousFocus = null;
    this._open = false;
  }

  private _mount(): void {
    const doc = this._hostEl.ownerDocument || document;
    this._rootEl?.remove();

    const root = doc.createElement("div");
    root.className = "pf-kit-sidepeek-overlay";
    root.dataset.state = "open";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", this._opts.title);

    const scrim = doc.createElement("div");
    scrim.className = "pf-kit-sidepeek-scrim";
    scrim.setAttribute("role", "presentation");
    scrim.setAttribute("aria-hidden", "true");
    scrim.addEventListener("click", () => this.close());
    root.appendChild(scrim);

    const panel = doc.createElement("div");
    panel.className = "pf-kit-sidepeek-panel";
    if (this._opts.width && this._opts.width > 0) {
      panel.style.setProperty("--pf-sidepeek-width", `${this._opts.width}px`);
    }
    applyElevation(panel, "modal");

    const header = doc.createElement("div");
    header.className = "pf-kit-sidepeek-header";
    if (this._opts.icon) {
      const ico = doc.createElement("span");
      ico.className = "pf-kit-sidepeek-icon";
      setPfIcon(ico, this._opts.icon, 16);
      header.appendChild(ico);
    }

    const titles = doc.createElement("div");
    titles.className = "pf-kit-sidepeek-titles";
    const titleEl = doc.createElement("div");
    titleEl.className = "pf-kit-sidepeek-title";
    titleEl.textContent = this._opts.title;
    titles.appendChild(titleEl);
    if (this._opts.subtitle) {
      const subEl = doc.createElement("div");
      subEl.className = "pf-kit-sidepeek-subtitle";
      subEl.textContent = this._opts.subtitle;
      titles.appendChild(subEl);
    }
    header.appendChild(titles);

    if (this._opts.renderHeaderActions) {
      const actionsEl = doc.createElement("div");
      actionsEl.className = "pf-kit-sidepeek-header-actions";
      this._opts.renderHeaderActions(actionsEl);
      header.appendChild(actionsEl);
    }

    const closeBtn = createPfIconBtn(header, {
      icon: "x",
      label: t("uikit_sidepeek_close_panel"),
      size: 15,
      cls: "pf-kit-sidepeek-close",
    });
    closeBtn.addEventListener("click", () => this.close());
    panel.appendChild(header);

    const body = doc.createElement("div");
    body.className = "pf-kit-sidepeek-body";
    this._opts.renderBody(body);
    panel.appendChild(body);

    if (this._opts.renderFooter) {
      const footer = doc.createElement("div");
      footer.className = "pf-kit-sidepeek-footer";
      this._opts.renderFooter(footer);
      panel.appendChild(footer);
    }

    root.appendChild(panel);
    this._hostEl.appendChild(root);
    this._rootEl = root;

    const focusableSelector =
      'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

    // Focus trap inside modal side-peek drawer so Tab / Shift+Tab cannot escape behind scrim
    panel.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Escape" && !this._opts.layerStack) {
        ev.preventDefault();
        ev.stopPropagation();
        this.close();
        return;
      }
      if (ev.key !== "Tab") return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(focusableSelector)
      ).filter((el) => !el.hasAttribute("disabled") && el.tabIndex !== -1);
      if (focusables.length === 0) {
        ev.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = doc.activeElement as HTMLElement | null;
      if (ev.shiftKey) {
        if (!active || active === first || !panel.contains(active)) {
          ev.preventDefault();
          last.focus();
        }
      } else {
        if (!active || active === last || !panel.contains(active)) {
          ev.preventDefault();
          first.focus();
        }
      }
    });

    const firstFocusable = panel.querySelector<HTMLElement>(focusableSelector);
    if (firstFocusable && typeof firstFocusable.focus === "function") {
      try {
        firstFocusable.focus();
      } catch {
        // Ignore in headless/detached nodes
      }
    } else {
      panel.tabIndex = -1;
      try {
        panel.focus();
      } catch {
        // Ignore in headless/detached nodes
      }
    }
  }
}
