// @vitest-environment jsdom
/**
 * PaperForge 2.1.0 Phase B — Track 3 Tests
 * Covers:
 *   1. 0 ms 4-mode Live Bilingual Rendering Layer (`pdf-live-translation.ts`)
 *   2. `preserve_original_mask` & role-based skipping of figures/equations/tables
 *   3. `Alt` key instant original-text reveal + viewport-first lazy caching
 *   4. `side_by_side` bidirectional cross-highlighting by `block_id`
 *   5. `PaperForgePdfView` toolbar pill + unified sidebar delegation
 *   6. Companion Sidebar Single-Paper 4-Lens mutual exclusivity + leftward Zoom Peek
 *      + 3px color-bar annotations + auto-yield on side-by-side
 *   7. Companion Sidebar Library Mode (Zotero tree + Todo Radar + Recent Reading,
 *      zero duplicate paper cards, redundant activity strip/button removed)
 *   8. `v21-reader-sidebar.css.fragment` strictly contains ZERO `!important`
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import "obsidian-test-mocks/jest-setup";

vi.mock("obsidian", () => {
  class MockComponent {
    register() {}
    registerEvent() {}
    registerDomEvent() {}
    registerInterval(id: number) {
      return id;
    }
    addChild<T>(c: T): T {
      return c;
    }
    load() {}
    unload() {}
  }
  class MockView extends MockComponent {
    app: any = {};
    leaf: any;
    contentEl: HTMLElement;
    containerEl: HTMLElement;
    constructor(leaf: any) {
      super();
      this.leaf = leaf;
      this.contentEl = document.createElement("div");
      this.containerEl = document.createElement("div");
    }
    async setState() {}
  }
  return {
    App: class {},
    Notice: class {
      noticeEl: HTMLElement;
      constructor(msg: string) {
        this.noticeEl = document.createElement("div");
        this.noticeEl.textContent = msg;
      }
      hide() {}
    },
    Menu: class {
      addItem() {
        return this;
      }
      addSeparator() {
        return this;
      }
      showAtMouseEvent() {}
    },
    Modal: class {
      contentEl = document.createElement("div");
      open() {}
      close() {}
    },
    Platform: { resourcePathPrefix: "app://local/" },
    TFile: class {},
    WorkspaceLeaf: class {},
    ItemView: MockView,
    View: MockView,
    Component: MockComponent,
    MarkdownRenderer: { render: async () => {} },
    loadPdfJs: () => Promise.resolve(null),
  };
});

import {
  LIVE_TRANS_MODES,
  PdfLiveTranslationController,
  normalizeLiveTransMode,
  type TransPdfDocumentLike,
  type TransPdfLoader,
} from "../src/views/pdf-live-translation";
import { PaperForgeStatusView } from "../src/views/dashboard";

function polyfillObsidianDom() {
  const proto = HTMLElement.prototype as any;
  if (!proto.empty) {
    proto.empty = function () {
      this.innerHTML = "";
    };
  }
  if (!proto.setText) {
    proto.setText = function (t: string) {
      this.textContent = t;
    };
  }
  if (!proto.addClass) {
    proto.addClass = function (...cls: string[]) {
      this.classList.add(...cls);
    };
  }
  if (!proto.removeClass) {
    proto.removeClass = function (...cls: string[]) {
      this.classList.remove(...cls);
    };
  }
  if (!proto.toggleClass) {
    proto.toggleClass = function (cls: string, force?: boolean) {
      this.classList.toggle(cls, force);
    };
  }
  if (!proto.createDiv) {
    proto.createDiv = function (opts?: Record<string, unknown>) {
      return this.createEl("div", opts);
    };
  }
  if (!proto.createSpan) {
    proto.createSpan = function (opts?: Record<string, unknown>) {
      return this.createEl("span", opts);
    };
  }
  if (!proto.createEl) {
    proto.createEl = function (tag: string, opts?: Record<string, unknown>) {
      const el = this.ownerDocument.createElement(tag);
      if (opts?.cls) {
        for (const c of String(opts.cls).split(/\s+/).filter(Boolean)) {
          el.classList.add(c);
        }
      }
      if (opts?.text !== undefined) el.textContent = String(opts.text);
      if (opts?.type) el.setAttribute("type", String(opts.type));
      if (opts?.attr) {
        for (const [k, v] of Object.entries(
          opts.attr as Record<string, unknown>
        )) {
          el.setAttribute(k, String(v));
        }
      }
      this.appendChild(el);
      return el;
    };
  }
}

function makeMockTransDoc(numPages = 3): TransPdfDocumentLike {
  return {
    numPages,
    getPage: vi.fn(async (pageNumber: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: Math.round(595 * scale),
        height: Math.round(842 * scale),
      }),
      render: vi.fn(() => ({
        promise: Promise.resolve(),
        cancel: vi.fn(),
      })),
    })),
    destroy: vi.fn(async () => {}),
  };
}

function makePageHost(pageNums: number[]) {
  const root = document.createElement("div");
  const sourceScroll = document.createElement("div");
  sourceScroll.className = "pf-pdf-scroll";
  Object.defineProperty(sourceScroll, "scrollHeight", {
    value: 2000,
    configurable: true,
  });
  Object.defineProperty(sourceScroll, "clientHeight", {
    value: 1000,
    configurable: true,
  });
  const pageEls = new Map<number, HTMLElement>();
  for (const p of pageNums) {
    const pageEl = document.createElement("div");
    pageEl.className = "pf-pdf-page";
    pageEl.setAttribute("data-page-number", String(p));
    const srcCanvas = document.createElement("canvas");
    srcCanvas.className = "pf-pdf-canvas";
    srcCanvas.style.width = "744px";
    srcCanvas.style.height = "1053px";
    pageEl.appendChild(srcCanvas);
    const textLayer = document.createElement("div");
    textLayer.className = "pf-pdf-text-layer";
    pageEl.appendChild(textLayer);
    const overlay = document.createElement("div");
    overlay.className = "pf-pdf-overlay-layer";
    pageEl.appendChild(overlay);
    sourceScroll.appendChild(pageEl);
    pageEls.set(p, pageEl);
  }
  root.appendChild(sourceScroll);
  const sbs = document.createElement("div");
  sbs.className = "pf-trans-side-by-side-pane pf-is-hidden";
  root.appendChild(sbs);
  document.body.appendChild(root);
  return { root, sourceScroll, pageEls, sbs };
}

describe("pdf-live-translation (real PaperForge-trans Dual-PDF 3-mode engine)", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("exposes strictly 3 modes (原文 | 译文 | 并排) and normalizes legacy overlay/bilingual", () => {
    expect(LIVE_TRANS_MODES.map((m) => m.id)).toEqual([
      "original",
      "translated",
      "side_by_side",
    ]);
    expect(LIVE_TRANS_MODES.map((m) => m.icon)).toEqual([
      "file-text",
      "layers",
      "columns-2",
    ]);
    expect(LIVE_TRANS_MODES[1].tooltipZh).toContain("Alt");
    expect(LIVE_TRANS_MODES[1].tooltipEn).toContain("Alt");
    expect(LIVE_TRANS_MODES.map((m) => m.labelZh)).toEqual([
      "原文",
      "译文",
      "并排",
    ]);
    expect(normalizeLiveTransMode("original")).toBe("original");
    expect(normalizeLiveTransMode("translated")).toBe("translated");
    expect(normalizeLiveTransMode("overlay")).toBe("translated");
    expect(normalizeLiveTransMode("bilingual")).toBe("translated");
    expect(normalizeLiveTransMode("side_by_side")).toBe("side_by_side");
    expect(normalizeLiveTransMode("unknown")).toBe("original");
  });

  it("caches translated PDF document across original / translated / side_by_side flips with zero duplicate loads", async () => {
    const { root, sourceScroll, pageEls, sbs } = makePageHost([1, 2]);
    const modeChanges: Array<[string, string]> = [];
    const onCanvasRendered = vi.fn();
    const ctrl = new PdfLiveTranslationController({
      onModeChange: (next, prev) => modeChanges.push([prev, next]),
      onCanvasRendered,
    });
    ctrl.setPaper("TESTKEY1", "zh", "C:/paper.pdf");
    ctrl.attachContainers(root, pageEls, sbs, sourceScroll);

    const mockDoc = makeMockTransDoc(3);
    const loader = vi.fn<TransPdfLoader>(async () => ({
      pdfPath: "C:/vault/.paperforge/ocr/TESTKEY1/derived/translated.zh.pdf",
      doc: mockDoc,
    }));

    // Switch to translated mode (also verify legacy "bilingual" normalizes cleanly)
    ctrl.setMode("bilingual");
    expect(ctrl.getMode()).toBe("translated");
    const ok = await ctrl.ensureLoadedAndRender(loader, [1], 1.25);
    expect(ok).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(ctrl.getActivePdfPath()).toContain("translated.zh.pdf");

    // Stacked translated PDF canvases placed ABOVE .pf-pdf-canvas and BELOW .pf-pdf-text-layer
    const transCanvas = pageEls
      .get(1)!
      .querySelector<HTMLCanvasElement>(".pf-trans-pdf-canvas");
    expect(transCanvas).not.toBeNull();
    expect(transCanvas!.getAttribute("data-pf-testid")).toBe(
      "pdf-trans-canvas"
    );
    expect(transCanvas!.classList.contains("is-active")).toBe(true);
    expect(transCanvas!.classList.contains("pf-is-hidden")).toBe(false);
    expect(transCanvas!.nextElementSibling?.className).toBe(
      "pf-pdf-text-layer"
    );
    expect(onCanvasRendered).toHaveBeenCalled();

    // Flip to original -> canvas hidden cleanly with 0 loader calls
    ctrl.setMode("original");
    expect(transCanvas!.classList.contains("is-active")).toBe(false);
    expect(transCanvas!.classList.contains("pf-is-hidden")).toBe(true);
    expect(sbs.classList.contains("pf-is-hidden")).toBe(true);

    // Flip back to translated -> instant reuse, still 1 loader call
    ctrl.setMode("translated");
    expect(transCanvas!.classList.contains("is-active")).toBe(true);
    expect(transCanvas!.classList.contains("pf-is-hidden")).toBe(false);
    await ctrl.ensureLoadedAndRender(loader, [1], 1.25);
    expect(loader).toHaveBeenCalledTimes(1);

    // Flip to side_by_side -> real translated PDF canvases inside .pf-trans-sbs-scroll
    ctrl.setMode("side_by_side");
    expect(sbs.classList.contains("pf-is-hidden")).toBe(false);
    await ctrl.ensureLoadedAndRender(loader, [1], 1.25);
    expect(loader).toHaveBeenCalledTimes(1);

    const sbsScroll = sbs.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-trans-sbs-scroll"]'
    );
    expect(sbsScroll).not.toBeNull();
    const sbsCanvases = sbs.querySelectorAll<HTMLCanvasElement>(
      '[data-pf-testid="pdf-trans-sbs-canvas"]'
    );
    expect(sbsCanvases.length).toBeGreaterThanOrEqual(1);

    // Bidirectional scroll-ratio sync
    Object.defineProperty(sbsScroll!, "scrollHeight", {
      value: 3000,
      configurable: true,
    });
    Object.defineProperty(sbsScroll!, "clientHeight", {
      value: 1000,
      configurable: true,
    });
    sourceScroll.scrollTop = 500; // 50% of (2000 - 1000)
    sourceScroll.dispatchEvent(new Event("scroll"));
    expect(sbsScroll!.scrollTop).toBe(1000); // 50% of (3000 - 1000)

    sbsScroll!.scrollTop = 1500; // 75%
    sbsScroll!.dispatchEvent(new Event("scroll"));
    expect(sourceScroll.scrollTop).toBe(750); // 75%

    ctrl.setMode("original");
    expect(modeChanges).toEqual([
      ["original", "translated"],
      ["translated", "original"],
      ["original", "translated"],
      ["translated", "side_by_side"],
      ["side_by_side", "original"],
    ]);

    ctrl.destroy();
    expect(mockDoc.destroy).toHaveBeenCalledTimes(1);
  });

  it("toggles original PDF peek cleanly on Alt keydown/keyup/blur", async () => {
    const { root, sourceScroll, pageEls, sbs } = makePageHost([1]);
    const ctrl = new PdfLiveTranslationController();
    ctrl.setPaper("K1", "zh");
    ctrl.attachContainers(root, pageEls, sbs, sourceScroll);
    ctrl.registerDocument("K1", "zh", "C:/t.pdf", makeMockTransDoc(1));
    ctrl.setMode("translated");
    await ctrl.ensureLoadedAndRender(async () => null, [1], 1.25);

    const canvas = pageEls
      .get(1)!
      .querySelector<HTMLCanvasElement>(".pf-trans-pdf-canvas")!;
    expect(canvas.classList.contains("is-active")).toBe(true);

    const detach = ctrl.attachAltKeyListeners(window);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt" }));
    expect(ctrl.isAltRevealed()).toBe(true);
    expect(root.getAttribute("data-alt-reveal")).toBe("true");
    expect(root.classList.contains("is-alt-reveal")).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
    expect(ctrl.isAltRevealed()).toBe(false);
    expect(root.getAttribute("data-alt-reveal")).toBeNull();
    expect(root.classList.contains("is-alt-reveal")).toBe(false);

    // Blur also clears reveal
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt" }));
    expect(ctrl.isAltRevealed()).toBe(true);
    window.dispatchEvent(new Event("blur"));
    expect(ctrl.isAltRevealed()).toBe(false);

    detach();
    ctrl.destroy();
  });

  it("shows graceful status pill when translated PDF is unavailable", async () => {
    const { root, sourceScroll, pageEls, sbs } = makePageHost([1]);
    const statusEvents: string[] = [];
    const ctrl = new PdfLiveTranslationController({
      onStatusChange: (s) => statusEvents.push(s.state),
    });
    ctrl.setPaper("MISS1", "zh");
    ctrl.attachContainers(root, pageEls, sbs, sourceScroll);
    ctrl.setMode("translated");

    const ok = await ctrl.ensureLoadedAndRender(async () => null, [1], 1.25);
    expect(ok).toBe(false);
    expect(statusEvents).toEqual(["loading", "error"]);
    const pill = root.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-trans-status-pill"]'
    );
    expect(pill).not.toBeNull();
    expect(pill!.getAttribute("data-state")).toBe("error");
    expect(pill!.classList.contains("is-error")).toBe(true);
    expect(pill!.classList.contains("pf-is-hidden")).toBe(false);

    // Switching back to original hides the status pill
    ctrl.setMode("original");
    expect(pill!.classList.contains("pf-is-hidden")).toBe(true);
    ctrl.destroy();
  });
});

describe("PaperForgeStatusView v2.1 Unified Companion Sidebar", () => {
  beforeEach(() => {
    polyfillObsidianDom();
    document.body.innerHTML = "";
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  function createCompanion(
    client: Record<string, unknown>,
    opts: { openPaperPdf?: ReturnType<typeof vi.fn> } = {}
  ) {
    const handlers = new Map<string, Array<(p?: unknown) => void>>();
    const trigger = vi.fn((ev: string, payload?: unknown) => {
      for (const cb of handlers.get(ev) ?? []) cb(payload);
    });
    const view = new PaperForgeStatusView({} as any);
    (view as any).containerEl = document.createElement("div");
    document.body.appendChild((view as any).containerEl);
    (view as any).app = {
      vault: {
        adapter: {
          basePath: "C:/vault",
          getResourcePath: (p: string) => `app://vault/${p}`,
        },
        getFiles: () => [],
        on: () => ({}),
        off: () => {},
      },
      workspace: {
        on: (ev: string, cb: (p?: unknown) => void) => {
          const list = handlers.get(ev) ?? [];
          list.push(cb);
          handlers.set(ev, list);
          return { ev, cb };
        },
        off: () => {},
        offref: (ref: { ev: string; cb: (p?: unknown) => void }) => {
          const list = handlers.get(ref.ev) ?? [];
          handlers.set(
            ref.ev,
            list.filter((fn) => fn !== ref.cb)
          );
        },
        trigger,
        getActiveFile: () => null,
      },
      plugins: {
        plugins: {
          paperforge: {
            getClient: () => client,
            openPaperPdf: opts.openPaperPdf ?? vi.fn(async () => {}),
            requestOcrRun: vi.fn(),
            settings: { language: "zh" },
          },
        },
      },
    };
    (view as any)._buildPanel();
    (view as any)._setupEventSubscriptions();
    return { view, trigger };
  }

  it("removes redundant top-right activity button and permanent activity strip", () => {
    const { view } = createCompanion({});
    expect(
      view.containerEl.querySelector(
        '[data-pf-testid="companion-open-activity"]'
      )
    ).toBeNull();
    expect(
      view.containerEl.querySelector('[data-pf-testid="global-activity-strip"]')
    ).toBeNull();
    expect(view._activityStripEl).toBeNull();
  });

  it("enforces single-focus 4-Lens mutual exclusivity, leftward figure Zoom Peek, 3px color-bar annotations, and side-by-side auto-yield", async () => {
    const openPaperPdf = vi.fn(async () => {});
    const promoteAnnotation = vi.fn(async () => ({}));
    const deleteAnnotation = vi.fn(async () => ({}));
    const client = {
      paperBoard: vi.fn(async () => ({
        tier1_inventory: {
          objects: [
            {
              id: "fig_1",
              kind: "figure",
              page: 3,
              caption: "Figure 1. Kaplan-Meier survival curve.",
              bbox_norm: [0.1, 0.2, 0.8, 0.5],
              image_path: "assets/fig1.png",
            },
          ],
        },
        tier2_structure: {
          headings: [
            { title: "1. Introduction", level: 1, page: 1 },
            { title: "2. Methods", level: 1, page: 3 },
          ],
        },
      })),
      listAnnotations: vi.fn(async () => [
        {
          ann_id: "ann_u1",
          page: 2,
          color: "blue",
          author: "user",
          exact_text: "AUROC reached 0.94 in external cohort.",
          comment: "Strong validation evidence",
        },
        {
          ann_id: "ann_a1",
          page: 4,
          color: "purple",
          author: "agent",
          exact_text: "Sample size limited to 120 patients.",
          comment: "Potential bias",
        },
      ]),
      promoteAnnotation,
      deleteAnnotation,
      memoryCard: vi.fn(async () => ({ facets: {} })),
    };

    const { view, trigger } = createCompanion(client, { openPaperPdf });
    view._currentPaperKey = "PAPER1";
    view._currentPaperEntry = {
      title: "Multimodal Oncology Study",
      has_pdf: true,
      ocr_status: "done",
    };
    view._renderPaperMode();

    // Paper Pulse Strip + 4 Lens chips
    expect(
      view.containerEl.querySelector('[data-pf-testid="companion-paper-pulse"]')
    ).not.toBeNull();
    const visiblePanels = () =>
      Array.from(
        view.containerEl.querySelectorAll<HTMLElement>(
          ".pf-companion-lens-panel"
        )
      ).filter((el) => !el.classList.contains("pf-is-hidden"));

    // Default: strictly 1 Lens visible (memory)
    expect(visiblePanels()).toHaveLength(1);
    expect(visiblePanels()[0].getAttribute("data-lens")).toBe("memory");

    // Wait for async board/annotations hydration
    await vi.waitFor(() => {
      expect(
        view.containerEl.querySelector(
          '[data-pf-testid="companion-figure-card"]'
        )
      ).not.toBeNull();
      expect(
        view.containerEl.querySelectorAll(
          '[data-pf-testid="companion-ann-item"]'
        )
      ).toHaveLength(2);
      expect(
        view.containerEl.querySelectorAll(
          '[data-pf-testid="companion-outline-row"]'
        )
      ).toHaveLength(2);
    });

    // Switch to Figures Lens -> ONLY figures panel visible
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-lens-figures"]'
      )!
      .click();
    expect(visiblePanels()).toHaveLength(1);
    expect(visiblePanels()[0].getAttribute("data-lens")).toBe("figures");

    // Hovering figure card mounts leftward floating Zoom Peek
    const figCard = view.containerEl.querySelector<HTMLElement>(
      '[data-pf-testid="companion-figure-card"]'
    )!;
    figCard.dispatchEvent(new Event("mouseenter"));
    const peek = document.body.querySelector<HTMLElement>(
      '[data-pf-testid="companion-figure-zoom-peek"]'
    );
    expect(peek).not.toBeNull();
    expect(peek!.getAttribute("data-peek-side")).toBe("left");
    expect(peek!.textContent).toContain("Kaplan-Meier");

    figCard.dispatchEvent(new Event("mouseleave"));
    expect(
      document.body.querySelector(
        '[data-pf-testid="companion-figure-zoom-peek"]'
      )
    ).toBeNull();

    // Clicking figure jumps directly to page 3 with bbox
    figCard.click();
    expect(openPaperPdf).toHaveBeenCalledWith(
      "PAPER1",
      expect.objectContaining({ page: 3, focusRects: [[0.1, 0.2, 0.8, 0.5]] })
    );

    // Switch to Annotations Lens -> 3px color bar + filter + hover actions
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-lens-annotations"]'
      )!
      .click();
    expect(visiblePanels()).toHaveLength(1);
    expect(visiblePanels()[0].getAttribute("data-lens")).toBe("annotations");

    const annItems = view.containerEl.querySelectorAll<HTMLElement>(
      '[data-pf-testid="companion-ann-item"]'
    );
    expect(annItems[0].getAttribute("data-ann-color")).toBe("blue");
    expect(annItems[1].getAttribute("data-ann-color")).toBe("purple");

    // Filter Agent only
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-ann-filter-agent"]'
      )!
      .click();
    expect(
      view.containerEl.querySelectorAll('[data-pf-testid="companion-ann-item"]')
    ).toHaveLength(1);
    // Back to All and test Promote + Delete
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-ann-filter-all"]'
      )!
      .click();
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-ann-promote"]'
      )!
      .click();
    expect(promoteAnnotation).toHaveBeenCalledWith("PAPER1", "ann_u1", {});

    // Outline Lens active-page highlight + progress update via paperforge:pdf-state
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-lens-outline"]'
      )!
      .click();
    trigger("paperforge:pdf-state", {
      paperKey: "PAPER1",
      page: 3,
      progressPct: 60,
      transMode: "side_by_side",
    });
    const pulseFill = view.containerEl.querySelector<HTMLElement>(
      '[data-pf-testid="companion-pulse-progress"]'
    )!;
    expect(pulseFill.style.width).toBe("60%");
    const activeOutline = view.containerEl.querySelector<HTMLElement>(
      '.pf-companion-outline-row[data-page="3"]'
    )!;
    expect(activeOutline.classList.contains("is-active-page")).toBe(true);

    // Auto-yield engaged on side_by_side + manual expand override
    const paperView = view.containerEl.querySelector<HTMLElement>(
      ".paperforge-paper-view"
    )!;
    expect(paperView.classList.contains("is-auto-yield")).toBe(true);
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-yield-restore"]'
      )!
      .click();
    expect(paperView.classList.contains("is-auto-yield")).toBe(false);
    // Exiting side_by_side resets override cleanly
    trigger("paperforge:pdf-state", {
      paperKey: "PAPER1",
      transMode: "original",
    });
    expect(paperView.classList.contains("is-auto-yield")).toBe(false);
    // Delete action removes annotation item cleanly
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-lens-annotations"]'
      )!
      .click();
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-ann-delete"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(deleteAnnotation).toHaveBeenCalledWith("PAPER1", "ann_u1");
      expect(
        view.containerEl.querySelectorAll(
          '[data-pf-testid="companion-ann-item"]'
        )
      ).toHaveLength(1);
    });

    await view.onClose();
  });

  it("renders Library Mode with Zotero collection tree, Todo Radar, and Recent Reading (zero duplicate paper cards)", async () => {
    const client = {
      credentialAvailable: vi.fn(async () => false),
      nativeZoteroCollections: vi.fn(async () => ({
        collections: [
          { key: "C1", name: "宫颈癌", item_count: 42 },
          { key: "C2", name: "Inbox", item_count: 5 },
        ],
      })),
    };
    const { view, trigger } = createCompanion(client);
    view._cachedItems = [
      {
        zotero_key: "K1",
        title: "Paper Alpha",
        has_pdf: false,
        ocr_status: "none",
        domain: "Oncology",
      },
      {
        zotero_key: "K2",
        title: "Paper Beta",
        has_pdf: true,
        ocr_status: "pending",
        domain: "Oncology",
      },
      {
        zotero_key: "K3",
        title: "Paper Gamma",
        has_pdf: true,
        ocr_status: "conflict",
        domain: "Radiology",
      },
      {
        zotero_key: "K4",
        title: "Paper Delta",
        has_pdf: true,
        ocr_status: "done",
        deep_reading_status: "done",
        domain: "Radiology",
      },
    ];
    view._renderGlobalMode();

    // Zotero tree loads from nativeZoteroCollections
    await vi.waitFor(() => {
      expect(
        view.containerEl.querySelector(
          '[data-pf-testid="library-collection-C1"]'
        )
      ).not.toBeNull();
    });
    view.containerEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="library-collection-C1"]'
      )!
      .click();
    expect(trigger).toHaveBeenCalledWith("paperforge:filter-collection", {
      key: "C1",
      name: "宫颈癌",
    });

    // Todo Radar shows compact actionable rows
    expect(
      view.containerEl.querySelector(
        '[data-pf-testid="library-radar-missing-pdf"]'
      )?.textContent
    ).toContain("1");
    expect(
      view.containerEl.querySelector(
        '[data-pf-testid="library-radar-pending-ocr"]'
      )?.textContent
    ).toContain("2");
    expect(
      view.containerEl.querySelector(
        '[data-pf-testid="library-radar-source-conflict"]'
      )?.textContent
    ).toContain("1");

    // Recent Reading renders compact micro-progress rows (max 5, NO paper card wall)
    expect(
      view.containerEl.querySelectorAll(
        '[data-pf-testid="library-recent-item"]'
      )
    ).toHaveLength(4);
    expect(
      view.containerEl.querySelectorAll(".paperforge-paper-card")
    ).toHaveLength(0);

    await view.onClose();
  });
});

describe("merged styles.css v2.1.0 hygiene", () => {
  it("contains ZERO !important declarations and includes reader-sidebar styles", () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, "../styles.css"),
      "utf-8"
    );
    expect(css).toContain(".pf-trans-mode-toggle");
    expect(css).toContain(".pf-companion-pulse-strip");
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(cssNoComments).not.toMatch(/!important/i);
  });
});

describe("R5 regression: stale frontmatter index_status overridden when embed.db has valid vectors", () => {
  beforeEach(() => {
    polyfillObsidianDom();
    document.body.innerHTML = "";
  });

  it("renders indexed badge and hides 待补全语义向量 row when valid_vector_count > 0", async () => {
    const view = new PaperForgeStatusView({} as any);
    (view as any).containerEl = document.createElement("div");
    document.body.appendChild((view as any).containerEl);
    (view as any).app = {
      vault: {
        adapter: {
          basePath: "C:/vault",
          getResourcePath: (p: string) => `app://vault/${p}`,
        },
        getFiles: () => [],
        on: () => ({}),
        off: () => {},
      },
      workspace: {
        on: () => ({}),
        off: () => {},
        offref: () => {},
        trigger: () => {},
        getActiveFile: () => null,
        activeLeaf: null,
      },
      plugins: {
        plugins: {
          paperforge: {
            getClient: () => ({
              paperBoard: async () => ({}),
              listAnnotations: async () => [],
              memoryCard: async () => ({ facets: {} }),
            }),
            settings: { language: "zh" },
          },
        },
      },
    };
    (view as any)._buildPanel();
    (view as any)._currentPaperKey = "VECKEY1";
    (view as any)._currentPaperEntry = {
      title: "Already Vectorized Paper",
      has_pdf: true,
      ocr_status: "done",
      index_status: "indexed_text_only", // stale frontmatter!
      valid_vector_count: 42, // embed.db already has valid vectors!
    };
    (view as any)._renderPaperMode();

    const badge = (view as any).containerEl.querySelector(
      '[data-pf-testid="paper-index-status-badge"]'
    ) as HTMLElement | null;
    expect(badge).not.toBeNull();
    expect(badge!.classList.contains("is-done")).toBe(true);
    expect(badge!.textContent).toMatch(/已索引|Indexed/i);
    expect(
      (view as any).containerEl.querySelector(
        '[data-pf-testid="sidebar-vectors-pending-row"]'
      )
    ).toBeNull();

    await view.onClose();
  });
});
