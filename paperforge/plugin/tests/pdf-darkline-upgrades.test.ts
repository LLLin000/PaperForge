import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const noticeCalls: Array<{ msg: unknown; timeout?: number }> = [];

vi.mock("obsidian", () => ({
  App: class {},
  Notice: class {
    constructor(msg: unknown, timeout?: number) {
      noticeCalls.push({ msg, timeout });
    }
    hide() {}
  },
  Menu: class {},
  Platform: { resourcePathPrefix: "app://local/" },
  TFile: class {},
  WorkspaceLeaf: class {},
  ItemView: class {
    leaf: unknown;
    app: unknown = {};
    contentEl: HTMLElement;
    constructor(leaf: unknown) {
      this.leaf = leaf;
      this.contentEl = document.createElement("div");
    }
    async setState() {}
  },
  Modal: class {
    app: unknown;
    contentEl: HTMLElement;
    constructor() {
      this.contentEl = document.createElement("div");
    }
    open() {}
    close() {}
  },
  Component: class {
    unload() {}
    addChild<T>(c: T): T {
      return c;
    }
    register() {}
    registerEvent() {}
    registerDomEvent() {}
    registerInterval(id: number) {
      return id;
    }
  },
  MarkdownRenderer: class {
    static async render() {}
  },
  loadPdfJs: () => Promise.resolve(null),
}));

import {
  applyOklabDarkModeToCanvas,
  applyOklabDarkModeToImageData,
  classifyImageForDarkInvert,
  linearSrgbToOklab,
  srgbHueDegrees,
  srgbToLinear,
  transformPixelOklabDark,
} from "../src/views/pdf-dark-mode";
import {
  PDF_KEYMAP_ENTRIES,
  formatPdfShortcutLabel,
  layoutMarginRailCards,
  resolvePdfKeyAction,
} from "../src/views/pdf-keymap";
import { PaperForgePdfView } from "../src/views/pdf-annotator";

function relativeLuminance(r: number, g: number, b: number): number {
  return (
    0.2126 * srgbToLinear(r) +
    0.7152 * srgbToLinear(g) +
    0.0722 * srgbToLinear(b)
  );
}

function contrastRatio(
  fg: [number, number, number],
  bg: [number, number, number]
): number {
  const l1 = relativeLuminance(...fg);
  const l2 = relativeLuminance(...bg);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function angularDiffDeg(a: number, b: number): number {
  const raw = Math.abs(a - b) % 360;
  return raw > 180 ? 360 - raw : raw;
}

describe("pdf-dark-mode (Oklab night.rs-inspired transform)", () => {
  it("maps white paper to calm dark background and black ink to high-contrast off-white", () => {
    const paper = transformPixelOklabDark(255, 255, 255);
    const ink = transformPixelOklabDark(0, 0, 0);

    const paperLab = linearSrgbToOklab(
      srgbToLinear(paper[0]),
      srgbToLinear(paper[1]),
      srgbToLinear(paper[2])
    );
    const inkLab = linearSrgbToOklab(
      srgbToLinear(ink[0]),
      srgbToLinear(ink[1]),
      srgbToLinear(ink[2])
    );

    expect(paperLab.L).toBeGreaterThan(0.18);
    expect(paperLab.L).toBeLessThan(0.25);
    expect(inkLab.L).toBeGreaterThan(0.78);
    expect(inkLab.L).toBeLessThan(0.86);
    expect(contrastRatio(ink, paper)).toBeGreaterThanOrEqual(7.0);
  });

  it("preserves clinical chart blue/red/green hues instead of shifting blue to purple", () => {
    const paper = transformPixelOklabDark(255, 255, 255);
    const chartSeries: Array<{ name: string; rgb: [number, number, number] }> =
      [
        { name: "royal blue", rgb: [29, 78, 216] },
        { name: "sky blue", rgb: [2, 132, 199] },
        { name: "emerald green", rgb: [22, 163, 74] },
        { name: "crimson red", rgb: [220, 38, 38] },
        { name: "amber", rgb: [217, 119, 6] },
      ];

    for (const s of chartSeries) {
      const [r, g, b] = s.rgb;
      const out = transformPixelOklabDark(r, g, b);
      const beforeHue = srgbHueDegrees(r, g, b);
      const afterHue = srgbHueDegrees(out[0], out[1], out[2]);
      expect(
        angularDiffDeg(beforeHue, afterHue),
        `${s.name} hue shifted too far (${beforeHue.toFixed(1)} -> ${afterHue.toFixed(1)})`
      ).toBeLessThan(8);
      // Blue must remain strictly blue-dominant (B > R), never turning purple
      if (s.name.includes("blue")) {
        expect(out[2]).toBeGreaterThan(out[0] + 40);
      }
      // Must stay clearly legible against dark paper
      expect(
        contrastRatio(out, paper),
        `${s.name} contrast too low on dark paper`
      ).toBeGreaterThanOrEqual(3.0);
    }
  });

  it("classifies monochrome white-paper pages as invert and photo/stain pages as preserve", () => {
    const w = 64;
    const h = 64;
    const total = w * h;

    // 1. Text/chart page: 85% white paper, 12% dark ink, 3% chart blue
    const textBuf = new Uint8ClampedArray(total * 4);
    for (let i = 0; i < total; i++) {
      const o = i * 4;
      const frac = i / total;
      if (frac < 0.85) {
        textBuf[o] = 255;
        textBuf[o + 1] = 255;
        textBuf[o + 2] = 255;
      } else if (frac < 0.97) {
        textBuf[o] = 20;
        textBuf[o + 1] = 20;
        textBuf[o + 2] = 20;
      } else {
        textBuf[o] = 37;
        textBuf[o + 1] = 99;
        textBuf[o + 2] = 235;
      }
      textBuf[o + 3] = 255;
    }
    const textStats = classifyImageForDarkInvert(textBuf, w, h);
    expect(textStats.decision).toBe("invert");
    expect(textStats.paperFraction).toBeGreaterThan(0.75);
    expect(textStats.coloredFraction).toBeLessThanOrEqual(0.08);

    // 2. Histology stain / photo page: rich pinks, purples, mid-tones, minimal white
    const photoBuf = new Uint8ClampedArray(total * 4);
    for (let i = 0; i < total; i++) {
      const o = i * 4;
      photoBuf[o] = 190 + (i % 45);
      photoBuf[o + 1] = 85 + ((i * 3) % 60);
      photoBuf[o + 2] = 145 + ((i * 7) % 70);
      photoBuf[o + 3] = 255;
    }
    const photoStats = classifyImageForDarkInvert(photoBuf, w, h);
    expect(photoStats.decision).toBe("preserve");

    // In-place apply preserves photo pixels untouched
    const snapshot = new Uint8ClampedArray(photoBuf);
    const res = applyOklabDarkModeToImageData(photoBuf, w, h);
    expect(res).toBe("preserved");
    expect(Array.from(photoBuf.slice(0, 64))).toEqual(
      Array.from(snapshot.slice(0, 64))
    );
  });

  it("transforms text/chart buffer in place and gracefully falls back when canvas readback is unavailable", () => {
    const w = 16;
    const h = 16;
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      buf[o] = 255;
      buf[o + 1] = 255;
      buf[o + 2] = 255;
      buf[o + 3] = 255;
    }
    // Single black ink pixel + single chart blue pixel
    buf[0] = 0;
    buf[1] = 0;
    buf[2] = 0;
    buf[4] = 29;
    buf[5] = 78;
    buf[6] = 216;

    const result = applyOklabDarkModeToImageData(buf, w, h);
    expect(result).toBe("oklab");
    // Black ink pixel lifted to light gray
    expect(buf[0]).toBeGreaterThan(180);
    // White paper pixel reflected to dark slate
    expect(buf[8]).toBeLessThan(45);
    // Blue pixel remains strongly blue
    expect(buf[6]).toBeGreaterThan(buf[4] + 40);

    // Canvas fallback when jsdom / headless returns null context
    const fakeCanvas = document.createElement("canvas");
    fakeCanvas.width = 20;
    fakeCanvas.height = 20;
    const fallbackRes = applyOklabDarkModeToCanvas(fakeCanvas);
    expect(fallbackRes).toBe("fallback");
    expect(fakeCanvas.dataset.pfDarkMode).toBe("fallback");
  });
});

describe("pdf-keymap (declarative scope table & tooltips)", () => {
  it("provides unique action IDs and formats tooltips from one source of truth", () => {
    const ids = PDF_KEYMAP_ENTRIES.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(formatPdfShortcutLabel("zoom_in", "Zoom in")).toBe(
      "Zoom in (Ctrl/⌘++)"
    );
    expect(formatPdfShortcutLabel("cycle_theme", "Dark mode")).toBe(
      "Dark mode (D)"
    );
    expect(formatPdfShortcutLabel("jump_back", "Jump back")).toBe(
      "Jump back (Alt+←)"
    );
  });

  it("enforces scope precedence: find > search Esc > input guard > selection > document", () => {
    // Ctrl/Cmd+F works inside text inputs
    expect(
      resolvePdfKeyAction(
        { key: "f", ctrlKey: true },
        {
          inInput: true,
          inSearchInput: false,
          hasSearchValue: false,
          hasSelection: false,
          currentPage: 1,
          totalPages: 5,
        }
      )
    ).toEqual({ action: "find" });

    // Esc inside search input with text clears search instead of generic escape
    expect(
      resolvePdfKeyAction(
        { key: "Escape" },
        {
          inInput: true,
          inSearchInput: true,
          hasSearchValue: true,
          hasSelection: false,
          currentPage: 1,
          totalPages: 5,
        }
      )
    ).toEqual({ action: "clear_search" });

    // Typing letters inside input does not trigger document or selection shortcuts
    expect(
      resolvePdfKeyAction(
        { key: "d" },
        {
          inInput: true,
          inSearchInput: false,
          hasSearchValue: false,
          hasSelection: true,
          currentPage: 2,
          totalPages: 5,
        }
      )
    ).toBeNull();

    // Selection scope triggers digit color index, H, U, N
    expect(
      resolvePdfKeyAction(
        { key: "3" },
        {
          inInput: false,
          inSearchInput: false,
          hasSearchValue: false,
          hasSelection: true,
          currentPage: 2,
          totalPages: 5,
        }
      )
    ).toEqual({ action: "selection_color_digit", digitIndex: 2 });

    // Native window selection lets browser handle Ctrl+C
    expect(
      resolvePdfKeyAction(
        { key: "c", metaKey: true },
        {
          inInput: false,
          inSearchInput: false,
          hasSearchValue: false,
          hasSelection: true,
          hasNativeWindowSelection: true,
          currentPage: 2,
          totalPages: 5,
        }
      )
    ).toBeNull();

    // Document page navigation respects boundaries
    expect(
      resolvePdfKeyAction(
        { key: "ArrowLeft" },
        {
          inInput: false,
          inSearchInput: false,
          hasSearchValue: false,
          hasSelection: false,
          currentPage: 1,
          totalPages: 5,
        }
      )
    ).toBeNull();
    expect(
      resolvePdfKeyAction(
        { key: "ArrowRight" },
        {
          inInput: false,
          inSearchInput: false,
          hasSearchValue: false,
          hasSelection: false,
          currentPage: 2,
          totalPages: 5,
        }
      )
    ).toEqual({ action: "next_page" });
  });
});

describe("layoutMarginRailCards (measure-aware stacking & active pinning)", () => {
  it("uses real measured heights to avoid both overlaps and giant gaps", () => {
    const placed = layoutMarginRailCards(
      [
        { id: "tall", targetTopPx: 40, measuredHeightPx: 190 },
        { id: "short", targetTopPx: 80, measuredHeightPx: 48 },
        { id: "third", targetTopPx: 120, measuredHeightPx: 60 },
      ],
      { minTopPx: 8, gapPx: 8 }
    );
    expect(placed).toEqual([
      { id: "tall", topPx: 40 },
      { id: "short", topPx: 238 }, // 40 + 190 + 8 (no overlap!)
      { id: "third", topPx: 294 }, // 238 + 48 + 8 (no giant gap!)
    ]);
  });

  it("pins the active card at its true anchor and pushes neighbors cleanly", () => {
    const placed = layoutMarginRailCards(
      [
        { id: "above", targetTopPx: 150, measuredHeightPx: 70 },
        {
          id: "active",
          targetTopPx: 180,
          measuredHeightPx: 60,
          isActive: true,
        },
        { id: "below", targetTopPx: 210, measuredHeightPx: 50 },
      ],
      { minTopPx: 8, gapPx: 8 }
    );
    const byId = new Map(placed.map((p) => [p.id, p.topPx]));
    expect(byId.get("active")).toBe(180);
    expect(byId.get("above")).toBe(102); // 180 - 8 - 70
    expect(byId.get("below")).toBe(248); // 180 + 60 + 8
  });
});

describe("PaperForgePdfView persistent error pill, hold timer & CSS contract", () => {
  beforeEach(() => {
    noticeCalls.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows, deduplicates, retries, and dismisses the persistent inline error pill", async () => {
    const view = new PaperForgePdfView(
      {} as never,
      { getClient: () => ({}) } as never
    );
    let retried = 0;
    view.showErrorPill("Annotation save failed", {
      onRetry: async () => {
        retried += 1;
        view.dismissErrorPill();
      },
    });

    const pill = view.contentEl.querySelector(
      '[data-pf-testid="pdf-error-pill"]'
    ) as HTMLElement | null;
    expect(pill).not.toBeNull();
    expect(pill!.getAttribute("role")).toBe("alert");
    expect(pill!.classList.contains("pf-is-hidden")).toBe(false);
    expect(
      pill!.querySelector('[data-pf-testid="pdf-error-text"]')?.textContent
    ).toBe("Annotation save failed");

    // Duplicate error increments count badge
    view.showErrorPill("Annotation save failed", {
      onRetry: async () => {
        retried += 1;
        view.dismissErrorPill();
      },
    });
    expect(
      pill!.querySelector('[data-pf-testid="pdf-error-count"]')?.textContent
    ).toBe("×2");

    // Retry executes callback and clears the pill
    const retryBtn = pill!.querySelector(
      '[data-pf-testid="pdf-error-retry"]'
    ) as HTMLButtonElement;
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(retried).toBe(1);
    expect(pill!.classList.contains("pf-is-hidden")).toBe(true);

    // Dismiss button hides pill cleanly
    view.showErrorPill("Grounding conflict");
    expect(pill!.classList.contains("pf-is-hidden")).toBe(false);
    (
      pill!.querySelector(
        '[data-pf-testid="pdf-error-dismiss"]'
      ) as HTMLButtonElement
    ).click();
    expect(pill!.classList.contains("pf-is-hidden")).toBe(true);
  });

  it("routes quick markup save errors to persistent error pill instead of auto-dismissing Notice", async () => {
    const addAnnotation = vi
      .fn()
      .mockRejectedValueOnce(new Error("Disk read-only"))
      .mockResolvedValueOnce({
        ann_id: "ann_ok",
        page: 1,
        rects: [[0.1, 0.2, 0.4, 0.23]],
        kind: "highlight",
        color: "yellow",
        author: "user",
        comment: "",
      });
    const view = new PaperForgePdfView(
      {} as never,
      { getClient: () => ({ addAnnotation }) } as never
    );
    (view as any)._state = { paperKey: "P1" };
    (view as any)._refreshOverlays = vi.fn();
    (view as any)._renderSidebarBody = vi.fn();

    await (view as any)._commitQuickTextMarkup({
      pageNumber: 1,
      rects: [[0.1, 0.2, 0.4, 0.23]],
      exactText: "Hazard ratio 0.62",
    });

    // No Notice toast fired for error
    expect(noticeCalls.length).toBe(0);
    const pill = view.contentEl.querySelector(
      '[data-pf-testid="pdf-error-pill"]'
    ) as HTMLElement;
    expect(pill.classList.contains("pf-is-hidden")).toBe(false);
    expect(
      pill.querySelector('[data-pf-testid="pdf-error-text"]')?.textContent
    ).toContain("Disk read-only");

    // Clicking Retry succeeds and clears pill
    const retryBtn = pill.querySelector(
      '[data-pf-testid="pdf-error-retry"]'
    ) as HTMLButtonElement;
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(addAnnotation).toHaveBeenCalledTimes(2);
    expect(pill.classList.contains("pf-is-hidden")).toBe(true);
  });

  it("holds placeholder shimmer for 150ms before revealing it on slow page renders", () => {
    vi.useFakeTimers();
    const view = new PaperForgePdfView(
      {} as never,
      { getClient: () => ({}) } as never
    );
    const pageEl = document.createElement("div");
    pageEl.className = "pf-pdf-page";
    (view as any)._pageEls.set(1, pageEl);

    (view as any)._schedulePlaceholderHold(1);
    vi.advanceTimersByTime(140);
    expect(pageEl.classList.contains("is-loading-hold")).toBe(false);

    vi.advanceTimersByTime(20);
    expect(pageEl.classList.contains("is-loading-hold")).toBe(true);

    (view as any)._clearPlaceholderHold(1);
    expect(pageEl.classList.contains("is-loading-hold")).toBe(false);
  });

  it("ships Oklab dark-mode, tabular-nums, hold-shimmer, and error-pill CSS rules", () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, "../styles.css"),
      "utf-8"
    );
    expect(css).toContain('[data-pf-dark-mode="oklab"]');
    expect(css).toContain('[data-pf-dark-mode="preserved"]');
    expect(css).toContain(".pf-pdf-error-pill {");
    expect(css).toContain(".pf-pdf-page.is-loading-hold::before");
    expect(css).toContain(".pf-pdf-margin-card.is-active-pin");
    expect(css).toMatch(/\.pf-pdf-page-input\s*\{[^}]*tabular-nums/s);
    expect(css).toMatch(/\.pf-pdf-search-count\s*\{[^}]*tabular-nums/s);
  });
});
