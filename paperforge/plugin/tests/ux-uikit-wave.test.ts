// @vitest-environment jsdom
/**
 * Wave 1/2/3 UX Norm Closure — UIKit Infrastructure & Global CSS/Token/A11y Tests.
 * Covers W1-01, W1-02, W1-12, W1-13, W2-02 (CSS), W2-05 (12px floor & reduce-motion),
 * W3-01 (3-tier radii), UIKit component A11y closures, and cross-module peer CSS contracts.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => ({
  App: class {},
  Notice: class {},
  Menu: class {},
  Modal: class {},
  Component: class {},
  ItemView: class {},
  BasesView: class {},
  Plugin: class {},
  PluginSettingTab: class {},
  MarkdownRenderer: { render: async () => {} },
  Platform: { isWin: true, isMacOS: false, isLinux: false },
  setIcon: () => {},
  setTooltip: () => {},
}));

import { setLanguage } from "../src/i18n";
import { renderDisclosure } from "../src/primitives";
import {
  applyFocusRing,
  FilterBarState,
  LAYER_PRIORITY,
  LayerStack,
  openContextMenuAt,
  renderFilterBar,
  renderHoldToConfirm,
  renderScrubNumber,
  SidePeekController,
  ToastQueue,
  tokensFor,
} from "../src/uikit";

const STYLES_CSS = fs.readFileSync(
  path.resolve(__dirname, "../styles.css"),
  "utf-8"
);

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("W1-01: LayerStack priority, IME guard, foreground Modal & non-empty search yield", () => {
  it("enforces priority tiers (modal > lightbox > drawer > popover > inline) and LIFO within tier", () => {
    const stack = new LayerStack();
    const order: string[] = [];

    stack.register("inline-1", () => order.push("inline-1"), "inline");
    stack.register("drawer-1", () => order.push("drawer-1"), "drawer");
    stack.register("popover-1", () => order.push("popover-1"), "popover");
    stack.register("popover-2", () => order.push("popover-2"), "popover");
    stack.register("lightbox-1", () => order.push("lightbox-1"), "lightbox");
    stack.register("modal-1", () => order.push("modal-1"), "modal");

    expect(LAYER_PRIORITY.modal).toBeGreaterThan(LAYER_PRIORITY.lightbox);
    expect(LAYER_PRIORITY.lightbox).toBeGreaterThan(LAYER_PRIORITY.drawer);
    expect(LAYER_PRIORITY.drawer).toBeGreaterThan(LAYER_PRIORITY.popover);
    expect(LAYER_PRIORITY.popover).toBeGreaterThan(LAYER_PRIORITY.inline);

    while (stack.hasOpen()) {
      stack.dismissTop();
    }
    expect(order).toEqual([
      "modal-1",
      "lightbox-1",
      "drawer-1",
      "popover-2",
      "popover-1",
      "inline-1",
    ]);
  });

  it("ignores Escape during IME composition (isComposing or keyCode 229)", () => {
    const stack = new LayerStack();
    const dismiss = vi.fn();
    stack.register("pop", dismiss, "popover");

    const evComposing = new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
    });
    expect(stack.handleKeyDown(evComposing)).toBe(false);

    const ev229 = new KeyboardEvent("keydown", { key: "Escape" });
    Object.defineProperty(ev229, "keyCode", { value: 229 });
    expect(stack.handleKeyDown(ev229)).toBe(false);

    expect(dismiss).not.toHaveBeenCalled();
    expect(stack.hasOpen()).toBe(true);
  });

  it("yields Escape to unregistered foreground Obsidian .modal-container", () => {
    const stack = new LayerStack();
    const dismissDrawer = vi.fn();
    stack.register("sidepeek", dismissDrawer, "drawer");

    const obModal = document.createElement("div");
    obModal.className = "modal-container";
    document.body.appendChild(obModal);

    const ev = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    expect(stack.handleKeyDown(ev)).toBe(false);
    expect(ev.defaultPrevented).toBe(false);
    expect(dismissDrawer).not.toHaveBeenCalled();
    expect(stack.topId()).toBe("sidepeek");

    // Once the Obsidian modal closes, Escape dismisses the drawer normally
    obModal.remove();
    const ev2 = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    expect(stack.handleKeyDown(ev2)).toBe(true);
    expect(dismissDrawer).toHaveBeenCalledOnce();
  });

  it("yields Escape when focus is inside a non-empty search input (.pf-dock-pop-search) or textarea", () => {
    const stack = new LayerStack();
    const dismissPop = vi.fn();
    stack.register("dock-move", dismissPop, "popover");

    const input = document.createElement("input");
    input.type = "search";
    input.className = "pf-dock-pop-search";
    input.value = "orthopedics";
    document.body.appendChild(input);
    input.focus();

    let handled = true;
    input.addEventListener("keydown", (e) => {
      handled = stack.handleKeyDown(e);
    });
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      })
    );
    expect(handled).toBe(false);
    expect(dismissPop).not.toHaveBeenCalled();

    // Once input is cleared, second Escape closes the popover
    input.value = "";
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      })
    );
    expect(handled).toBe(true);
    expect(dismissPop).toHaveBeenCalledOnce();
  });
});

describe("W1-02: ToastQueue persistence, hover/focus pause, and danger alert ARIA", () => {
  it("keeps onUndo, onAction, and danger toasts persistent without 5s auto-dismiss", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const q = new ToastQueue();
    q.mount(host);

    const onUndo = vi.fn();
    const onAction = vi.fn();
    q.push({ message: "Removed annotation", tone: "warning", onUndo });
    q.push({
      message: "Sync conflict",
      tone: "info",
      actionLabel: "Resolve",
      onAction,
    });
    q.push({ message: "Backend failed", tone: "danger" });

    vi.advanceTimersByTime(60_000);
    expect(q.items()).toHaveLength(3);
    expect(q.items().every((it) => it.persistent)).toBe(true);

    const dangerCard = host.querySelector<HTMLElement>(".pf-kit-toast--danger");
    expect(dangerCard?.getAttribute("role")).toBe("alert");
    expect(dangerCard?.getAttribute("aria-live")).toBe("assertive");

    const actionBtn = host.querySelector<HTMLButtonElement>(
      ".pf-kit-toast-action"
    );
    expect(actionBtn?.textContent).toBe("Resolve");
    actionBtn?.click();
    expect(onAction).toHaveBeenCalledOnce();
    expect(q.items()).toHaveLength(2);
  });

  it("pauses auto-dismiss timer on pointer hover and keyboard focus, resuming on leave/blur", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const q = new ToastQueue();
    q.mount(host);

    q.push({ id: "t-hover", message: "Copied citation", durationMs: 3000 });
    const card = host.querySelector<HTMLElement>('[data-toast-id="t-hover"]')!;

    vi.advanceTimersByTime(1500);
    card.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    expect(card.dataset.paused).toBe("true");

    // Stays alive while hovered well past original 3s duration
    vi.advanceTimersByTime(10_000);
    expect(q.items()).toHaveLength(1);

    // Resume on mouseleave -> dismisses after remaining ~1500ms
    card.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    expect(card.dataset.paused).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(q.items()).toHaveLength(1);
    vi.advanceTimersByTime(600);
    expect(q.items()).toHaveLength(0);

    // Keyboard focus also pauses timer
    q.push({ id: "t-focus", message: "Synced 5 papers", durationMs: 2000 });
    const card2 = host.querySelector<HTMLElement>('[data-toast-id="t-focus"]')!;
    const closeBtn = card2.querySelector<HTMLButtonElement>(
      ".pf-kit-toast-close"
    )!;
    vi.advanceTimersByTime(1000);
    closeBtn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    vi.advanceTimersByTime(10_000);
    expect(q.items()).toHaveLength(1);
    closeBtn.dispatchEvent(
      new FocusEvent("focusout", { bubbles: true, relatedTarget: null })
    );
    vi.advanceTimersByTime(1200);
    expect(q.items()).toHaveLength(0);
  });
});

describe("W1-12: Single-source Theme Tokens across theme.ts and styles.css", () => {
  it("aligns AsterLab, Zinc, Warm, and Obsidian accents/warnings with DESIGN-SYSTEM.md §2.1", () => {
    const asterLight = tokensFor("asterlab", false);
    const asterDark = tokensFor("asterlab", true);
    expect(asterLight.accent).toBe("#18181b");
    expect(asterLight.warning).toBe("#c87010");
    expect(asterDark.accent).toBe("#f4f4f5");
    expect(asterDark.warning).toBe("#f0a52b");

    const warmLight = tokensFor("warm", false);
    const warmDark = tokensFor("warm", true);
    expect(warmLight.accent).toBe("#2b6457");
    expect(warmDark.accent).toBe("#6dc4b0");

    const zincLight = tokensFor("zinc", false);
    const zincDark = tokensFor("zinc", true);
    expect(zincLight.accent).toBe("#18181b");
    expect(zincDark.accent).toBe("#e4e4e7");

    // styles.css has single canonical preset blocks (no duplicated override section)
    const obsidianBlocks = STYLES_CSS.match(
      /body\.pf-theme-obsidian,\s*\n\.pf-scope-obsidian\s*\{/g
    );
    expect(obsidianBlocks).toHaveLength(1);
    expect(STYLES_CSS).toContain("--pf-accent: #2b6457;");
    expect(STYLES_CSS).toContain("--pf-accent: #6dc4b0;");
  });
});

describe("UIKit component A11y & viewport closures", () => {
  it("FilterBar clamps popover horizontally inside viewport, moves/returns focus, and navigates with arrows/Esc", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const state = new FilterBarState();
    const stack = new LayerStack();
    const fields = [
      {
        key: "status",
        label: "状态",
        options: [
          { value: "indexed", label: "已索引" },
          { value: "no_pdf", label: "无 PDF" },
        ],
      },
    ];

    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList?.contains("pf-kit-filterbar-popover")) {
          // Simulate narrow pane where right:0 popover overflows left edge (-64px)
          return {
            left: -64,
            right: 196,
            top: 40,
            bottom: 240,
            width: 260,
            height: 200,
            x: -64,
            y: 40,
            toJSON() {},
          } as DOMRect;
        }
        return origRect.call(this);
      }
    );
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    const rerender = () => {
      host.innerHTML = "";
      renderFilterBar(host, {
        state,
        fields,
        layerStack: stack,
        onChange: rerender,
      });
    };
    rerender();

    const addBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="base-filter-add"]'
    )!;
    addBtn.click();

    const pop = host.querySelector<HTMLElement>(
      '[data-pf-testid="filterbar-popover"]'
    )!;
    expect(pop).not.toBeNull();
    expect(pop.classList.contains("is-h-clamped")).toBe(true);
    expect(pop.style.getPropertyValue("--pf-filter-pop-shift-x")).toBe("72px");

    const items = Array.from(
      pop.querySelectorAll<HTMLElement>(".pf-kit-list-item")
    );
    expect(document.activeElement).toBe(items[0]);

    pop.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
    );
    expect(document.activeElement).toBe(items[1]);

    // Escape closes popover and returns focus to trigger button
    pop.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    expect(
      host.querySelector('[data-pf-testid="filterbar-popover"]')
    ).toBeNull();
    expect(document.activeElement).toBe(
      host.querySelector('[data-pf-testid="base-filter-add"]')
    );
    vi.unstubAllGlobals();
  });

  it("SidePeek sets --pf-sidepeek-width CSS variable instead of hardcoded inline width", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const peek = new SidePeekController(host, {
      title: "Paper Details",
      width: 440,
      renderBody: (b) => {
        b.textContent = "Body";
      },
    });
    peek.open();
    const panel = host.querySelector<HTMLElement>(".pf-kit-sidepeek-panel")!;
    expect(panel.style.width).toBe("");
    expect(panel.style.getPropertyValue("--pf-sidepeek-width")).toBe("440px");
    peek.destroy();
  });

  it("ContextMenu uses menuitemcheckbox + aria-checked for checked entries and closes on Tab", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const stack = new LayerStack();
    openContextMenuAt(
      20,
      20,
      [
        { kind: "group", label: "View" },
        { label: "Compact", checked: true, onSelect: () => {} },
        { label: "Wide", checked: false, onSelect: () => {} },
        { label: "Open", onSelect: () => {} },
      ],
      { hostEl: host, layerStack: stack }
    );
    const items = host.querySelectorAll<HTMLButtonElement>(".pf-kit-menu-item");
    expect(items[0].getAttribute("role")).toBe("menuitemcheckbox");
    expect(items[0].getAttribute("aria-checked")).toBe("true");
    expect(items[1].getAttribute("role")).toBe("menuitemcheckbox");
    expect(items[1].getAttribute("aria-checked")).toBe("false");
    expect(items[2].getAttribute("role")).toBe("menuitem");

    const menu = host.querySelector<HTMLElement>(".pf-kit-context-menu")!;
    menu.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true })
    );
    expect(host.querySelector(".pf-kit-context-menu")).toBeNull();
    expect(stack.hasOpen()).toBe(false);
  });

  it("HoldToConfirm sets localized aria-description + focus ring, ScrubNumber sets editInput aria-label, and Disclosure uses Lucide SVG", () => {
    setLanguage({} as never, "en");
    const host = document.createElement("div");
    document.body.appendChild(host);

    const holdBtn = renderHoldToConfirm(host, {
      label: "Delete All",
      durationMs: 900,
      onConfirm: () => {},
    });
    expect(holdBtn.getAttribute("aria-description")).toContain("hold");
    expect(holdBtn.getAttribute("aria-description")).not.toMatch(
      /[\u4e00-\u9fff]/
    );
    expect(holdBtn.classList.contains("pf-focus-ring")).toBe(true);

    const scrub = renderScrubNumber(host, 3.5, {
      label: "Impact Factor",
      unit: "IF",
    });
    const editInput = scrub.el.querySelector<HTMLInputElement>(
      ".pf-kit-scrub-input"
    )!;
    expect(editInput.getAttribute("aria-label")).toBe("Impact Factor (IF)");

    const focused = applyFocusRing(document.createElement("button"));
    expect(focused.classList.contains("pf-focus-ring")).toBe(true);

    // Attach createEl helper for src/primitives.ts renderDisclosure
    const discHost = document.createElement("div") as HTMLElement & {
      createEl: (tag: string, opts?: Record<string, unknown>) => HTMLElement;
    };
    const attach = (el: HTMLElement) => {
      (el as unknown as Record<string, unknown>).createEl = function (
        this: HTMLElement,
        tag: string,
        opts?: { cls?: string; text?: string; attr?: Record<string, string> }
      ) {
        const child = document.createElement(tag);
        if (opts?.cls) child.className = opts.cls;
        if (opts?.text !== undefined) child.textContent = opts.text;
        if (opts?.attr) {
          for (const [k, v] of Object.entries(opts.attr)) {
            child.setAttribute(k, v);
          }
        }
        attach(child);
        this.appendChild(child);
        return child;
      };
    };
    attach(discHost);

    const disc = renderDisclosure(discHost, {
      title: "Details",
      renderBody: () => {},
    });
    const icon = disc.querySelector(".pf-disclosure-icon")!;
    expect(icon.querySelector("svg")).not.toBeNull();
    expect(icon.textContent).not.toContain("▶");
    expect(icon.textContent).not.toContain("▼");
  });
});

describe("Global CSS Contracts: W1-13, W2-02, W2-05, W3-01 & Peer Support", () => {
  it("enforces zero !important, zero transition:all, zero dead .pf-kit-toast--ok, and zero dead .pf-org-tree-card--projects", () => {
    const noComments = STYLES_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(noComments).not.toMatch(/!important/i);
    expect(noComments).not.toMatch(/transition\s*:\s*all\b/i);
    expect(noComments).not.toContain(".pf-kit-toast--ok");
    expect(noComments).not.toContain(".pf-org-tree-card--projects");
  });

  it("enforces >=12px Chinese readable floor (only kbd/keycap rules may be 11px)", () => {
    const lines = STYLES_CSS.split("\n");
    const violations: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/font-size:\s*([0-9.]+)px/);
      if (m && parseFloat(m[1]) < 12) {
        let j = i;
        while (j > 0 && !lines[j].includes("{")) j--;
        const sel = lines.slice(Math.max(0, j - 3), j + 1).join(" ");
        if (
          !/\.(?:pf-qs-kbd|pf-kit-keycap|pf-kit-keycap-sep|pf-kit-menu-shortcut)\b|\bkbd\b/i.test(
            sel
          )
        ) {
          violations.push(`L${i + 1}: ${lines[i].trim()} (${sel.trim()})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("enforces 3-tier corner radii (zero off-tier literal pixel radii)", () => {
    const noComments = STYLES_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    const offTier: string[] = [];
    for (const m of noComments.matchAll(/border-radius:\s*([0-9.]+px)\s*;/g)) {
      const n = parseFloat(m[1]);
      if (![0, 6, 10, 12, 999, 9999].includes(n)) {
        offTier.push(m[0]);
      }
    }
    expect(offTier).toEqual([]);
  });

  it("defines .pf-focus-ring:focus-visible, expanded reduce-motion roots, and all peer CSS hooks", () => {
    expect(STYLES_CSS).toContain(".pf-focus-ring:focus-visible");
    expect(STYLES_CSS).toContain(".pf-set-tab:focus-visible");
    expect(STYLES_CSS).toContain(".pf-switch:focus-visible");
    expect(STYLES_CSS).toContain(".pf-kit-hold-btn:focus-visible");
    expect(STYLES_CSS).toContain(".pf-org-tree-row:focus-visible");
    expect(STYLES_CSS).toContain(
      ".pf-base-table thead th.is-sortable:focus-visible"
    );

    // Reduced motion covers all key roots
    expect(STYLES_CSS).toContain(".pf-settings-scope,");
    expect(STYLES_CSS).toContain(".pf-setup-journey,");
    expect(STYLES_CSS).toContain(".pf-storage-section,");
    expect(STYLES_CSS).toContain(".pf-asset-upgrade-card,");
    expect(STYLES_CSS).toContain(".pf-kit-toast-stack,");
    expect(STYLES_CSS).toContain(".pf-kit-sidepeek-overlay,");

    // Cross-module peer hooks (#15, #17, #18, #20)
    for (const selector of [
      ".pf-org-card--projects",
      ".pf-card-status.is-running",
      "button.pf-card-status.is-clickable",
      ".pf-kit-filterbar-pill--narrow-only",
      ".pf-vlist-row.is-error",
      ".pf-vlist-retry-btn",
      ".pf-sidepeek-memory-error",
      "@container pfpanel (max-width: 460px)",
      ".pf-orb-morph-error",
      ".pf-btn-danger",
      ".pf-act-row-actions",
      ".pf-trans-status-pill-text",
      ".pf-reconstruct-lightbox-stage.is-zoomed",
      "@container pf-pdf (max-width: 920px)",
      "@container pf-pdf (max-width: 680px)",
      "@container pf-pdf (max-width: 520px)",
      ".pf-pdf-overflow-menu",
      ".pf-pdf-toolbar-more-btn",
      ".pf-pdf-retrans-btn",
      ".pf-express-pill.is-optional",
      ".pf-asset-upgrade-bar-fill.is-indeterminate",
      ".pf-quarantine-more-row",
      ".pf-kit-btn--danger",
      ".pf-storage-inline-state",
      ".pf-v21-ocr-seg-slot",
    ]) {
      expect(STYLES_CSS, `Missing CSS hook: ${selector}`).toContain(selector);
    }
  });

  it("bans border-left accent stripes (>=3px) and nested .pf-vh-card selectors in Tab 6 Vault Health rules", () => {
    const noComments = STYLES_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    const blockRegex = /([^{}]+)\{([^{}]*)\}/g;
    const stripeViolations: string[] = [];
    const nestedCardSelectors: string[] = [];

    let m: RegExpExecArray | null;
    while ((m = blockRegex.exec(noComments)) !== null) {
      const selector = m[1].trim();
      const body = m[2];
      if (!selector.includes(".pf-vh-")) continue;
      if (/\.pf-vh-card\b/.test(selector)) {
        nestedCardSelectors.push(selector);
      }
      if (
        /border-left\s*:\s*[3-9](?:\.\d+)?px\s+solid\b/i.test(body) ||
        /border-left-width\s*:\s*[3-9](?:\.\d+)?px\b/i.test(body)
      ) {
        stripeViolations.push(`${selector} { ${body.trim()} }`);
      }
    }

    expect(nestedCardSelectors).toEqual([]);
    expect(stripeViolations).toEqual([]);
  });
});
