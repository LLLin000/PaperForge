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
  buildTransConfirmModel,
  loadTransPdfDocument,
  normalizeLiveTransMode,
  openTransSettings,
  renderTransConfirmBar,
  type TransPdfDocumentLike,
  type TransPdfLoader,
} from "../src/views/pdf-live-translation";
import { PaperForgeClient } from "../src/client/paperforge-client";
import { PaperForgePdfView } from "../src/views/pdf-annotator";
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
    // No redundant 32px header bar pushing right Chinese Page 1 out of alignment
    expect(sbs.querySelector(".pf-trans-sbs-header")).toBeNull();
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
          structure_tree: {
            version: "1",
            nodes: [
              {
                title: "1. Introduction",
                level: 2,
                depth: 1,
                page_span: [1, 2],
                bbox_norm: [0.08, 0.2, 0.55, 0.23],
              },
              {
                title: "2. Methods",
                level: 2,
                depth: 1,
                page_span: [3, 5],
                bbox_norm: [0.08, 0.14, 0.42, 0.17],
              },
            ],
          },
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
    expect(css).toContain(".pf-trans-confirm-bar");
    expect(css).toContain(".has-ready-dot");
    expect(css).toContain(".is-translating");
    expect(css).toContain(".pf-companion-pulse-strip");
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(cssNoComments).not.toMatch(/!important/i);
  });
});

describe("Scheme A: Zero-duplicate-PDF in-RAM render & non-blocking confirmation UX", () => {
  beforeEach(() => {
    polyfillObsidianDom();
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("PaperForgeClient decodes native.trans.render pdf_base64 directly into Uint8Array and wires paper_status + start", async () => {
    const rawPdf = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
    ]);
    const b64 = Buffer.from(rawPdf).toString("base64");
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === "native.trans.paper_status") {
        return JSON.stringify({
          ok: true,
          data: {
            status: "done",
            paper_key: "K1",
            target_lang: "zh",
            cache_bytes: 40960,
            has_trans_bin: true,
            has_api_key: true,
            page_count: 5,
          },
        });
      }
      if (req.op === "native.trans.start") {
        return JSON.stringify({
          ok: true,
          data: {
            job_id: "job_42",
            status: "queued",
            paper_key: "K1",
            target_lang: "zh",
          },
        });
      }
      if (req.op === "native.trans.render") {
        return JSON.stringify({
          ok: true,
          data: {
            paper_key: "K1",
            target_lang: "zh",
            pdf_base64: b64,
            bytes: rawPdf.byteLength,
            cache_bytes: 40960,
            elapsed_ms: 245,
            source: "in_memory_render",
          },
        });
      }
      return JSON.stringify({ ok: false });
    });

    const client = new PaperForgeClient({
      transport: {
        execute: vi.fn(),
        stream: vi.fn(),
        rpc,
        getVaultPath: () => "C:/vault",
      } as any,
      vaultPath: "C:/vault",
    });

    const st = await client.nativeTransPaperStatus({
      paperKey: "K1",
      targetLang: "zh",
    });
    expect(st).toMatchObject({
      status: "done",
      paper_key: "K1",
      target_lang: "zh",
      cache_bytes: 40960,
      has_trans_bin: true,
      has_api_key: true,
      page_count: 5,
    });

    const started = await client.nativeTransStart({
      paperKey: "K1",
      targetLang: "zh",
      force: true,
    });
    expect(started).toEqual({
      job_id: "job_42",
      status: "queued",
      paper_key: "K1",
      target_lang: "zh",
    });
    expect(rpc).toHaveBeenCalledWith(
      expect.objectContaining({
        op: "native.trans.start",
        paper_key: "K1",
        force: true,
      }),
      15000
    );

    const rendered = await client.nativeTransRender({
      paperKey: "K1",
      targetLang: "zh",
    });
    expect(rendered).not.toBeNull();
    expect(rendered!.pdf_bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(rendered!.pdf_bytes)).toEqual(Array.from(rawPdf));
    expect(rendered!.bytes).toBe(rawPdf.byteLength);
    expect(rendered!.source).toBe("in_memory_render");
  });

  it("buildTransConfirmModel + renderTransConfirmBar emit exact states and actions", () => {
    const base = {
      paper_key: "K1",
      target_lang: "zh",
      has_trans_bin: true,
      has_api_key: true,
    };

    const missingBin = buildTransConfirmModel({
      ...base,
      status: "none",
      has_trans_bin: false,
    });
    expect(missingBin.msg).toContain("PaperForge-trans");
    expect(missingBin.actions.map((a) => a.label)).toEqual([
      "去设置",
      "暂不翻译",
    ]);

    const missingKey = buildTransConfirmModel({
      ...base,
      status: "none",
      has_api_key: false,
    });
    expect(missingKey.msg).toContain("密钥");
    expect(missingKey.actions.map((a) => a.label)).toEqual([
      "去设置",
      "暂不翻译",
    ]);

    const stale = buildTransConfirmModel({ ...base, status: "stale" });
    expect(stale.msg).toContain("过期");
    expect(stale.actions.map((a) => a.kind)).toEqual(["force", "dismiss"]);

    const failed = buildTransConfirmModel({
      ...base,
      status: "failed",
      error: "HTTP 429",
    });
    expect(failed.isError).toBe(true);
    expect(failed.msg).toContain("HTTP 429");
    expect(failed.actions.map((a) => a.label)).toEqual([
      "重试翻译",
      "暂不翻译",
    ]);

    const none = buildTransConfirmModel({
      ...base,
      status: "none",
      page_count: 5,
    });
    expect(none.msg).toContain("5 页");
    expect(none.msg).toContain("40 KB");
    expect(none.actions.map((a) => a.label)).toEqual(["开始翻译", "暂不翻译"]);

    const active = buildTransConfirmModel({
      ...base,
      status: "translating",
      progress_pct: 42,
    });
    expect(active.msg).toContain("42%");
    expect(active.actions.map((a) => a.kind)).toEqual(["cancel"]);

    const re = buildTransConfirmModel(
      { ...base, status: "done" },
      { retranslate: true }
    );
    expect(re.msg).toContain("重新翻译");
    expect(re.actions.map((a) => a.kind)).toEqual(["force", "dismiss"]);

    const bar = document.createElement("div");
    const onAct = vi.fn();
    renderTransConfirmBar(
      bar,
      { ...base, status: "none", page_count: 3 },
      { isZh: true },
      onAct
    );
    expect(bar.classList.contains("pf-is-hidden")).toBe(false);
    bar
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="pdf-trans-confirm-start"]'
      )!
      .click();
    expect(onAct).toHaveBeenCalledWith("start");
    renderTransConfirmBar(bar, null, {}, onAct);
    expect(bar.classList.contains("pf-is-hidden")).toBe(true);
  });

  it("loadTransPdfDocument uses pure in-RAM render and skips legacy fallback on Scheme A daemons", async () => {
    const fakeDoc = makeMockTransDoc(2);
    const getDocument = vi.fn(() => ({ promise: Promise.resolve(fakeDoc) }));
    const nativeTransPdf = vi.fn(async () => ({ pdf_path: "C:/disk.pdf" }));
    const nativeTransRender = vi.fn(async () => ({
      paper_key: "K1",
      target_lang: "zh",
      pdf_bytes: new Uint8Array([37, 80, 68, 70]),
      bytes: 4,
    }));

    const res = await loadTransPdfDocument({
      client: { nativeTransRender, nativeTransPdf },
      paperKey: "K1",
      targetLang: "zh",
      hasPaperStatus: true,
      getPdfJs: async () => ({ getDocument }),
    });
    expect(res?.pdfPath).toBe("ram://K1/zh");
    expect(getDocument).toHaveBeenCalledWith({ data: expect.any(Uint8Array) });
    expect(nativeTransPdf).not.toHaveBeenCalled();

    // Scheme A daemon returning null on render must NOT fall back to disk-writing nativeTransPdf
    nativeTransRender.mockResolvedValueOnce(null as any);
    const missed = await loadTransPdfDocument({
      client: { nativeTransRender, nativeTransPdf },
      paperKey: "K1",
      targetLang: "zh",
      hasPaperStatus: true,
      getPdfJs: async () => ({ getDocument }),
    });
    expect(missed).toBeNull();
    expect(nativeTransPdf).not.toHaveBeenCalled();
  });

  it("PdfLiveTranslationController matches left rendered canvas width in side_by_side (clamped by rightInnerWidth) and invalidates cache on re-translate", async () => {
    const { root, sourceScroll, pageEls, sbs } = makePageHost([1]);
    Object.defineProperty(sbs, "clientWidth", {
      value: 480,
      configurable: true,
    });
    const srcCanvas = pageEls
      .get(1)!
      .querySelector<HTMLElement>(".pf-pdf-canvas")!;
    srcCanvas.style.width = "420px";
    const ctrl = new PdfLiveTranslationController();
    ctrl.setPaper("FIT1", "zh");
    ctrl.attachContainers(root, pageEls, sbs, sourceScroll);
    const doc = makeMockTransDoc(1);
    ctrl.registerDocument("FIT1", "zh", "ram://FIT1/zh", doc);
    expect(ctrl.hasCachedDoc("FIT1", "zh")).toBe(true);
    ctrl.setMode("side_by_side");
    await ctrl.ensureLoadedAndRender(async () => null, [1], 1.25);

    const wrap = sbs.querySelector<HTMLElement>(".pf-trans-sbs-page-wrap")!;
    // Matches left rendered canvas width (420px < 448px right inner width)
    expect(parseInt(wrap.style.width, 10)).toBe(420);

    // When left canvas exceeds right inner width, clamp to rightInnerWidth (480 - 32 = 448)
    srcCanvas.style.width = "600px";
    ctrl.refreshSbsFit();
    await vi.waitFor(() => {
      expect(parseInt(wrap.style.width, 10)).toBeLessThanOrEqual(480 - 32);
    });

    ctrl.invalidatePaperCache("FIT1", "zh");
    expect(ctrl.hasCachedDoc("FIT1", "zh")).toBe(false);
    expect(doc.destroy).toHaveBeenCalledTimes(1);
    ctrl.destroy();
  });

  it("PaperForgePdfView enforces non-blocking confirm flow, emits trans-state-changed, cancel, stale re-translate, lang switch, and auto-flip on done", async () => {
    vi.useFakeTimers();
    const view = new PaperForgePdfView({} as any);
    const root = document.createElement("div");
    (view as any).contentEl = root;
    document.body.appendChild(root);

    const openTabById = vi.fn();
    const open = vi.fn();
    const saveSettings = vi.fn(async () => {});
    const settingTab = { activeTab: "overview" };
    const settings = {
      trans_target_lang: "zh",
      _navMemory: { destination: "overview" },
    };

    const clientState = { status: "none" as string, progress: 0 };
    const client = {
      nativeTransPaperStatus: vi.fn(async () => ({
        status: clientState.status,
        paper_key: "PK1",
        target_lang: "zh",
        has_trans_bin: true,
        has_api_key: true,
        page_count: 5,
        job_id: clientState.status === "translating" ? "job_99" : undefined,
        progress_pct: clientState.progress,
      })),
      nativeTransStart: vi.fn(async () => {
        clientState.status = "translating";
        clientState.progress = 30;
        return {
          job_id: "job_99",
          status: "translating",
          paper_key: "PK1",
          target_lang: "zh",
        };
      }),
      nativeTransRender: vi.fn(async () => ({
        paper_key: "PK1",
        target_lang: "zh",
        pdf_bytes: new Uint8Array([37, 80, 68, 70]),
        bytes: 4,
      })),
      daemonCancelJob: vi.fn(async () => {
        clientState.status = "none";
        return { ok: true };
      }),
    };

    const bar = document.createElement("div");
    bar.className = "pf-trans-confirm-bar pf-is-hidden";
    root.append(bar);
    const wsTrigger = vi.fn();

    (view as any).app = {
      setting: { open, openTabById },
      vault: { adapter: {} },
      workspace: { trigger: wsTrigger },
    };
    (view as any).plugin = {
      getClient: () => client,
      _settingTab: settingTab,
      settings,
      saveSettings,
    };
    (view as any)._state = { paperKey: "PK1" };
    (view as any)._ctx = { pdf_abs_path: "C:/paper.pdf", page_count: 5 };
    (view as any)._tx.bar = bar;
    (view as any)._pdfJsLib = {
      getDocument: vi.fn(() => ({
        promise: Promise.resolve(makeMockTransDoc(2)),
      })),
    };

    // 1. Clicking translated when status="none" MUST NOT auto-trigger translation
    await view.setLiveTransMode("translated");
    expect(view.getLiveTransMode()).toBe("original");
    expect(client.nativeTransStart).not.toHaveBeenCalled();
    expect(bar.classList.contains("pf-is-hidden")).toBe(false);
    expect(bar.textContent).toMatch(/5 页|5p/);

    // 2. Clicking [暂不翻译] dismisses cleanly with zero API calls
    bar
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="pdf-trans-confirm-dismiss"]'
      )!
      .click();
    expect(bar.classList.contains("pf-is-hidden")).toBe(true);
    expect(client.nativeTransStart).not.toHaveBeenCalled();

    // 3. Re-open bar, click [开始翻译] -> transitions to translating + [取消]
    await view.setLiveTransMode("side_by_side");
    bar
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="pdf-trans-confirm-start"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(client.nativeTransStart).toHaveBeenCalledWith(
        expect.objectContaining({ paperKey: "PK1", force: false })
      );
      expect(bar.textContent).toContain("0%");
      expect(view.getTranslationSnapshot().status).toBe("translating");
      expect(wsTrigger).toHaveBeenCalledWith("paperforge:trans-state-changed", {
        paperKey: "PK1",
      });
    });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => {
      expect(bar.textContent).toContain("30%");
    });

    // 3b. Clicking [取消] calls daemonCancelJob and resets cleanly
    bar
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="pdf-trans-confirm-cancel"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(client.daemonCancelJob).toHaveBeenCalledWith("job_99");
      expect(bar.classList.contains("pf-is-hidden")).toBe(true);
    });

    // 3c. Stale status prompts re-translate with force: true
    clientState.status = "stale";
    await (view as any)._txCheck();
    await view.setLiveTransMode("side_by_side");
    expect(bar.classList.contains("pf-is-hidden")).toBe(false);
    bar
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="pdf-trans-confirm-start"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(client.nativeTransStart).toHaveBeenLastCalledWith(
        expect.objectContaining({ paperKey: "PK1", force: true })
      );
    });

    // 4. Job finishes -> poll detects done, auto-calls nativeTransRender & flips into side_by_side + emerald dot
    clientState.status = "done";
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => {
      expect(client.nativeTransRender).toHaveBeenCalledTimes(1);
      expect(view.getLiveTransMode()).toBe("side_by_side");
      expect(view.getTranslationSnapshot().status).toBe("done");
      expect(bar.classList.contains("pf-is-hidden")).toBe(true);
    });

    // 4b. Switching target language persists setting & re-checks status
    await view.setTranslationTargetLang("en");
    expect(settings.trans_target_lang).toBe("en");
    expect(saveSettings).toHaveBeenCalled();
    expect(view.getLiveTransMode()).toBe("original");

    // 5. openTransSettings jumps straight to reading_trans tab
    openTransSettings((view as any).app, (view as any).plugin);
    expect(openTabById).toHaveBeenCalledWith("paperforge");
    expect(settingTab.activeTab).toBe("reading_trans");
    expect(open).toHaveBeenCalledTimes(1);

    await view.onClose();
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

describe("Plan A: unified cross-language PDF annotations in translated vs original views", () => {
  beforeEach(() => {
    polyfillObsidianDom();
    document.body.innerHTML = "";
  });

  it("renders native highlights in matching view and margin anchor bar in cross-language view", () => {
    const view = new PaperForgePdfView({} as any);
    const root = document.createElement("div");
    (view as any).contentEl = root;
    document.body.appendChild(root);

    const pageEl = document.createElement("div");
    pageEl.className = "pf-pdf-page";
    pageEl.setAttribute("data-page-number", "1");
    const overlay = document.createElement("div");
    overlay.className = "pf-pdf-overlay-layer";
    pageEl.appendChild(overlay);
    root.appendChild(pageEl);

    (view as any)._pageEls = new Map([[1, pageEl]]);
    (view as any)._resolveTransTargetLang = () => "zh";
    (view as any)._annotations = [
      {
        ann_id: "ann_en_1",
        paper_id: "P1",
        page: 1,
        kind: "highlight",
        color: "yellow",
        intent: "general",
        exact_text: "Original English sentence.",
        comment: "",
        tags: [],
        rects: [[0.1, 0.2, 0.45, 0.23]],
        section_path: "",
        block_id: "",
        figure_id: "",
        crop_asset_rel: "",
        embed_wikilink: "",
        pdf_sha256: "",
        created_at: "",
        updated_at: "",
      },
      {
        ann_id: "ann_zh_1",
        paper_id: "P1",
        page: 1,
        kind: "highlight",
        color: "blue",
        intent: "general",
        exact_text: "中文译文批注句子。",
        comment: "重点结论",
        tags: [],
        rects: [[0.52, 0.3, 0.88, 0.34]],
        style: { anchor_lang: "zh" },
        section_path: "",
        block_id: "",
        figure_id: "",
        crop_asset_rel: "",
        embed_wikilink: "",
        pdf_sha256: "",
        created_at: "",
        updated_at: "",
      },
    ];

    // 1. Original mode: English highlight is full box; Chinese highlight is margin anchor bar
    (view as any)._liveTrans.setMode("original");
    (view as any)._renderPageOverlays(1, pageEl);
    expect(
      pageEl.querySelector(
        '[data-ann-id="ann_en_1"].pf-pdf-ann-kind--highlight'
      )
    ).not.toBeNull();
    expect(
      pageEl.querySelector(
        '[data-ann-id="ann_zh_1"][data-pf-testid="pdf-crosslang-anchor"]'
      )
    ).not.toBeNull();
    expect(
      pageEl.querySelector(
        '[data-ann-id="ann_zh_1"].pf-pdf-ann-kind--highlight'
      )
    ).toBeNull();

    // 2. Translated mode: Chinese highlight is full box; English highlight is margin anchor + Alt-peek
    (view as any)._liveTrans.setMode("translated");
    (view as any)._renderPageOverlays(1, pageEl);
    expect(
      pageEl.querySelector(
        '[data-ann-id="ann_zh_1"].pf-pdf-ann-kind--highlight'
      )
    ).not.toBeNull();
    expect(
      pageEl.querySelector(
        '[data-ann-id="ann_en_1"][data-pf-testid="pdf-crosslang-anchor"]'
      )
    ).not.toBeNull();
    expect(
      pageEl.querySelector(
        '[data-ann-id="ann_en_1"].pf-pdf-crosslang-native-peek'
      )
    ).not.toBeNull();
  });
});
