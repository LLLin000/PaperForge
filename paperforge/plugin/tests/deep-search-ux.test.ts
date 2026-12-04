import "obsidian-test-mocks/jest-setup";
import { describe, it, expect, beforeAll } from "vitest";
import { PaperForgeStatusView } from "../src/views/dashboard";
import { PaperForgePdfView } from "../src/views/pdf-annotator";
import { setLanguage, t } from "../src/i18n";

beforeAll(() => {
  const win = globalThis.document?.defaultView;
  const proto = win?.HTMLElement?.prototype as unknown as Record<
    string,
    unknown
  >;
  if (!proto) return;
  const polyfill = (key: string, fn: unknown) => {
    if (!(key in proto)) proto[key] = fn;
  };
  polyfill("empty", function (this: HTMLElement) {
    this.innerHTML = "";
  });
  polyfill("addClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.add(...cls);
  });
  polyfill("removeClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.remove(...cls);
  });
  polyfill(
    "toggleClass",
    function (this: HTMLElement, cls: string, force?: boolean) {
      this.classList.toggle(cls, force);
    }
  );
  polyfill("setText", function (this: HTMLElement, text: string) {
    this.textContent = text;
  });
  polyfill(
    "setAttr",
    function (this: HTMLElement, attr: string, value: string) {
      this.setAttribute(attr, value);
      return this;
    }
  );
  polyfill(
    "createDiv",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("div", opts);
    }
  );
  polyfill(
    "createSpan",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("span", opts);
    }
  );
});

describe("Deep Search & Narrow Split-PDF UX", () => {
  it("renders deep-specific empty copy (no '@ deep search' contradiction) and preserves Library/This Paper toggle", () => {
    setLanguage("zh");
    const statusView = new PaperForgeStatusView({} as never, {
      app: { scope: undefined, keymap: undefined } as never,
      getClient: () => null,
    });
    const host = document.createElement("div");
    statusView.renderSearchSection(host);
    (statusView as unknown as { _currentPaperKey: string })._currentPaperKey =
      "4M3K4W7C";
    statusView._searchDeep = true;
    statusView._searchState = "empty";
    statusView._renderSearchState();

    const emptyEl = host.querySelector(".paperforge-search-empty");
    expect(emptyEl).not.toBeNull();
    expect(emptyEl?.textContent).toContain(t("retrieval_empty_deep"));
    expect(emptyEl?.textContent).toContain(t("retrieval_empty_tips_deep"));
    expect(emptyEl?.textContent).not.toContain("或使用 @ 深度搜索");

    expect(
      host.querySelector('[data-pf-testid="ev-scope-all"]')
    ).not.toBeNull();
    expect(
      host.querySelector('[data-pf-testid="ev-scope-paper"]')
    ).not.toBeNull();
  });

  it("keeps search input editable and renders skeleton cards during deep search", () => {
    setLanguage("zh");
    const statusView = new PaperForgeStatusView({} as never, {
      app: { scope: undefined, keymap: undefined } as never,
      getClient: () => null,
    });
    const host = document.createElement("div");
    statusView.renderSearchSection(host);
    statusView._searchDeep = true;
    statusView._searchState = "searching";
    statusView._renderSearchState();

    expect(statusView._searchInput?.disabled).toBe(false);
    expect(
      host.querySelector(".pf-search-loading-hint")?.textContent
    ).toContain(t("retrieval_searching_deep_hint"));
    expect(host.querySelectorAll(".pf-search-skeleton-card").length).toBe(2);
  });

  it("auto-collapses PDF sidebar when split pane is narrow (<= 560px) unless user toggled", () => {
    const pdfView = new PaperForgePdfView({} as never, {
      app: {} as never,
      getClient: () => ({}) as never,
    });
    const el = document.createElement("div");
    Object.defineProperty(el, "clientWidth", {
      value: 360,
      configurable: true,
    });
    const pv = pdfView as unknown as {
      contentEl: HTMLElement;
      _sidebarOpen: boolean;
      _sidebarUserToggled: boolean;
      _bindNarrowObserver: () => void;
    };
    pv.contentEl = el;
    pv._sidebarOpen = true;
    pv._sidebarUserToggled = false;
    pv._bindNarrowObserver();
    expect(el.classList.contains("is-narrow")).toBe(true);
    expect(pv._sidebarOpen).toBe(false);

    // Respect explicit user toggle
    pv._sidebarOpen = true;
    pv._sidebarUserToggled = true;
    pv._bindNarrowObserver();
    expect(pv._sidebarOpen).toBe(true);
  });
});
