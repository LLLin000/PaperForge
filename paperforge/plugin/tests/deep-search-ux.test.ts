import "obsidian-test-mocks/jest-setup";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { PaperForgeStatusView } from "../src/views/dashboard";
import { PaperForgePdfView } from "../src/views/pdf-annotator";
import {
  getExactFocusRects,
  normalizeEvidenceHit,
} from "../src/views/evidence-list";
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

  it("distinguishes an unsupported runtime from a normal empty deep search", async () => {
    setLanguage("zh");
    const makeView = async (meta: {
      runtimeVersion?: string;
      crosslingualRetrieval: boolean;
      degraded: boolean;
      degradedReason?: string;
    }) => {
      const retrieveSpy = vi.fn().mockResolvedValue([]);
      const clientMock = {
        search: vi.fn().mockResolvedValue([]),
        retrieve: retrieveSpy,
        getLastRetrievalMeta: vi.fn(() => meta),
        readingRecords: vi.fn().mockResolvedValue({ matches: [] }),
      };
      const view = new PaperForgeStatusView({} as never, {
        app: { scope: undefined, keymap: undefined } as never,
        getClient: () => clientMock as never,
      });
      vi.spyOn(
        view as unknown as { _getClient: () => unknown },
        "_getClient"
      ).mockReturnValue(clientMock);
      const host = document.createElement("div");
      view.renderSearchSection(host);
      view._searchInput!.value = "中文检索";
      await view.executeSearch(true);
      return { view, host };
    };

    const unsupported = await makeView({
      runtimeVersion: "2.0.36",
      crosslingualRetrieval: false,
      degraded: false,
    });
    expect(unsupported.view._searchState).toBe("runtime-unsupported");
    expect(
      unsupported.host.querySelector(
        '[data-pf-testid="dash-search-runtime-unsupported"]'
      )
    ).not.toBeNull();
    expect(unsupported.host.textContent).toContain("2.0.36");

    const empty = await makeView({
      runtimeVersion: "2.0.37",
      crosslingualRetrieval: true,
      degraded: false,
    });
    expect(empty.view._searchState).toBe("empty");
    expect(
      empty.host.querySelector(
        '[data-pf-testid="dash-search-runtime-unsupported"]'
      )
    ).toBeNull();

    const degraded = await makeView({
      runtimeVersion: "2.0.37",
      crosslingualRetrieval: true,
      degraded: true,
      degradedReason: "gte_artifacts_missing",
    });
    expect(degraded.view._searchState).toBe("degraded-empty");
    expect(
      degraded.host.querySelector(
        '[data-pf-testid="dash-search-degraded-empty"]'
      )
    ).not.toBeNull();
    expect(degraded.host.textContent).toContain("gte_artifacts_missing");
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

  it("keeps Deep Search mode pinned when toggled via '@' button even without '@' prefix in query", async () => {
    vi.useFakeTimers();
    setLanguage("zh");
    const searchSpy = vi.fn().mockResolvedValue([]);
    const retrieveSpy = vi.fn().mockResolvedValue([]);
    const clientMock = {
      search: searchSpy,
      retrieve: retrieveSpy,
      readingRecords: vi.fn().mockResolvedValue({ matches: [] }),
    };
    const statusView = new PaperForgeStatusView({} as never, {
      app: { scope: undefined, keymap: undefined } as never,
      getClient: () => clientMock as never,
    });
    vi.spyOn(
      statusView as unknown as { _getClient: () => unknown },
      "_getClient"
    ).mockReturnValue(clientMock);
    const host = document.createElement("div");
    statusView.renderSearchSection(host);

    const toggle = host.querySelector(
      '[data-pf-testid="dash-search-mode-toggle"]'
    ) as HTMLButtonElement;
    const input = host.querySelector(
      ".paperforge-search-input"
    ) as HTMLInputElement;

    toggle.click();
    expect(statusView._searchMode).toBe("@");

    input.value = "75 Hz PEMF";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);

    // Must remain pinned to '@' and NOT trigger metadata search
    expect(statusView._searchMode).toBe("@");
    expect(toggle.classList.contains("deep")).toBe(true);
    expect(searchSpy).not.toHaveBeenCalled();

    // Pressing Enter executes deep retrieve
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    await Promise.resolve();
    expect(retrieveSpy).toHaveBeenCalledWith(
      "75 Hz PEMF",
      expect.objectContaining({ deep: false })
    );

    // Switching back to Papers segment restores metadata mode
    const papersBtn = host.querySelector(
      '[data-pf-testid="dash-search-mode-papers"]'
    ) as HTMLButtonElement;
    papersBtn.click();
    expect(statusView._searchMode).toBe("M");
    vi.useRealTimers();
  });

  it("gates candidate / L2_page rects so only L3_exact hits draw PDF highlight boxes", () => {
    const candidateHit = normalizeEvidenceHit({
      zotero_key: "4M3K4W7C",
      unit_id: "u1",
      title: "Candidate Hit",
      text: "Some passage",
      pdf_anchor: {
        page: 4,
        rects: [[0.1, 0.2, 0.8, 0.3]],
        quality: "candidate",
      },
      status: { localization_tier: "L2_page" },
    });
    expect(candidateHit).not.toBeNull();
    expect(candidateHit!.localizationTier).toBe("L2_page");
    expect(candidateHit!.rects).toEqual([]);
    expect(getExactFocusRects(candidateHit!)).toBeUndefined();

    const exactHit = normalizeEvidenceHit({
      zotero_key: "4M3K4W7C",
      unit_id: "u2",
      title: "Exact Hit",
      text: "Exact passage",
      pdf_anchor: {
        page: 2,
        rects: [[0.1, 0.2, 0.8, 0.3]],
      },
      status: { localization_tier: "L3_exact" },
    });
    expect(exactHit).not.toBeNull();
    expect(exactHit!.localizationTier).toBe("L3_exact");
    expect(exactHit!.rects).toEqual([[0.1, 0.2, 0.8, 0.3]]);
    expect(getExactFocusRects(exactHit!)).toEqual([[0.1, 0.2, 0.8, 0.3]]);
  });
});
