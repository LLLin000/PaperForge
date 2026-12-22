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
  PdfLiveTranslationController,
  computePrefetchPages,
  shouldPreserveOriginalBlock,
  unwrapTransLayoutDocument,
  type TransLayoutBlock,
  type TransLayoutDocument,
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

function makeSampleLayout(): TransLayoutDocument {
  const blocks: TransLayoutBlock[] = [
    {
      block_id: "p1_b1",
      page: 1,
      reading_order: 1,
      role: "body_paragraph",
      source_bbox: [0.08, 0.12, 0.48, 0.25],
      source_text: "Deep learning improved AUROC to 0.91.",
      translated_text: "深度学习将 AUROC 提升至 0.91。",
      fitted_font_size_pt: 9.5,
      preserve_original_mask: false,
    },
    {
      block_id: "p1_fig1",
      page: 1,
      reading_order: 2,
      role: "figure",
      source_bbox: [0.08, 0.3, 0.48, 0.6],
      source_text: "ROC curve MRI comparison",
      translated_text: "不应该覆盖的图片",
      fitted_font_size_pt: 9,
      preserve_original_mask: true,
    },
    {
      block_id: "p1_eq1",
      page: 1,
      reading_order: 3,
      role: "equation",
      source_bbox: [0.52, 0.2, 0.9, 0.28],
      source_text: "E = mc^2",
      translated_text: "公式不应被覆盖",
      fitted_font_size_pt: 9,
      preserve_original_mask: false, // role guard still protects it!
    },
    {
      block_id: "p1_tbl1",
      page: 1,
      reading_order: 4,
      role: "table",
      source_bbox: [0.52, 0.35, 0.92, 0.55],
      source_text: "Table 1 Baseline characteristics",
      translated_text: "表格不应被覆盖",
      fitted_font_size_pt: 8.5,
      preserve_original_mask: true,
    },
    {
      block_id: "p2_b1",
      page: 2,
      reading_order: 1,
      role: "body_paragraph",
      source_bbox: [0.08, 0.14, 0.88, 0.26],
      source_text: "External validation confirmed robustness.",
      translated_text: "外部验证证实了模型的稳健性。",
      fitted_font_size_pt: 10,
      preserve_original_mask: false,
    },
  ];
  return {
    schema_version: 1,
    doc_id: "TESTKEY1",
    target_lang: "zh",
    page_count: 5,
    translated_pages: [1, 2],
    blocks,
  };
}

function makePageHost(pageNums: number[]) {
  const root = document.createElement("div");
  const pageEls = new Map<number, HTMLElement>();
  for (const p of pageNums) {
    const pageEl = document.createElement("div");
    pageEl.className = "pf-pdf-page";
    pageEl.setAttribute("data-page-number", String(p));
    const overlay = document.createElement("div");
    overlay.className = "pf-pdf-overlay-layer";
    pageEl.appendChild(overlay);
    root.appendChild(pageEl);
    pageEls.set(p, pageEl);
  }
  const sbs = document.createElement("div");
  sbs.className = "pf-trans-side-by-side-pane pf-is-hidden";
  root.appendChild(sbs);
  document.body.appendChild(root);
  return { root, pageEls, sbs };
}

describe("pdf-live-translation (0 ms 4-mode layer)", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("computes clamped viewport-first prefetch pages (+/-1)", () => {
    expect(computePrefetchPages([1], 5)).toEqual([1, 2]);
    expect(computePrefetchPages([3], 5)).toEqual([2, 3, 4]);
    expect(computePrefetchPages([5], 5)).toEqual([4, 5]);
    expect(computePrefetchPages([2, 3], 3)).toEqual([1, 2, 3]);
  });

  it("switches instantly across original / overlay / bilingual / side_by_side with 0 duplicate fetches", async () => {
    const { root, pageEls, sbs } = makePageHost([1, 2]);
    const modeChanges: Array<[string, string]> = [];
    const ctrl = new PdfLiveTranslationController({
      onModeChange: (next, prev) => modeChanges.push([prev, next]),
    });
    ctrl.setPaper("TESTKEY1", "zh");
    ctrl.attachContainers(root, pageEls, sbs);

    const sample = makeSampleLayout();
    const nativeTransLayout = vi.fn(async () => sample);

    // Viewport-first fetch for page 1 requests [1, 2]
    const fetched = await ctrl.ensurePagesLoaded({ nativeTransLayout }, [1], 5);
    expect(fetched).toEqual([1, 2]);
    expect(nativeTransLayout).toHaveBeenCalledTimes(1);
    expect(nativeTransLayout).toHaveBeenCalledWith("TESTKEY1", {
      pages: [1, 2],
      targetLang: "zh",
    });

    // Revisiting page 1 or switching to page 2 uses cache (only fetches uncached page 3)
    const fetchedAgain = await ctrl.ensurePagesLoaded(
      { nativeTransLayout },
      [1],
      5
    );
    expect(fetchedAgain).toEqual([]);
    expect(nativeTransLayout).toHaveBeenCalledTimes(1);

    // Mode 1: original
    expect(root.getAttribute("data-trans-mode")).toBe("original");
    expect(root.querySelectorAll(".pf-trans-overlay-block")).toHaveLength(0);

    // Mode 2: overlay — positions with exact % bbox & fitted_font_size_pt, skips figures/equations/tables!
    ctrl.setMode("overlay");
    expect(root.getAttribute("data-trans-mode")).toBe("overlay");
    const overlayBlocks = Array.from(
      root.querySelectorAll<HTMLElement>(".pf-trans-overlay-block")
    );
    expect(overlayBlocks).toHaveLength(2); // ONLY p1_b1 and p2_b1!
    expect(overlayBlocks[0].textContent).toBe("深度学习将 AUROC 提升至 0.91。");
    expect(overlayBlocks[0].style.left).toBe("8%");
    expect(overlayBlocks[0].style.top).toBe("12%");
    expect(overlayBlocks[0].style.width).toBe("40%");
    expect(overlayBlocks[0].style.height).toBe("13%");
    expect(overlayBlocks[0].style.fontSize).toBe("9.5pt");
    expect(
      overlayBlocks.some((el) => el.getAttribute("data-block-id") === "p1_fig1")
    ).toBe(false);
    expect(
      overlayBlocks.some((el) => el.getAttribute("data-block-id") === "p1_eq1")
    ).toBe(false);
    expect(
      overlayBlocks.some((el) => el.getAttribute("data-block-id") === "p1_tbl1")
    ).toBe(false);

    // Mode 3: bilingual — inline cards without overlapping overlay layer
    ctrl.setMode("bilingual");
    expect(root.querySelectorAll(".pf-trans-overlay-block")).toHaveLength(0);
    const biCards = root.querySelectorAll(".pf-trans-bilingual-card");
    expect(biCards).toHaveLength(2);
    expect(biCards[0].textContent).toContain("Deep learning improved AUROC");
    expect(biCards[0].textContent).toContain("深度学习将 AUROC 提升至 0.91。");
    expect(sbs.classList.contains("pf-is-hidden")).toBe(true);

    // Mode 4: side_by_side — synced pane with bidirectional cross-highlighting
    ctrl.setMode("side_by_side");
    expect(sbs.classList.contains("pf-is-hidden")).toBe(false);
    const sbsBlock = sbs.querySelector<HTMLElement>(
      '.pf-trans-sbs-block[data-block-id="p1_b1"]'
    );
    const srcAnchor = root.querySelector<HTMLElement>(
      '.pf-trans-source-anchor[data-block-id="p1_b1"]'
    );
    expect(sbsBlock).not.toBeNull();
    expect(srcAnchor).not.toBeNull();

    // Hovering translated block cross-highlights original bbox anchor
    sbsBlock!.dispatchEvent(new Event("mouseenter"));
    expect(sbsBlock!.classList.contains("is-cross-active")).toBe(true);
    expect(srcAnchor!.classList.contains("is-cross-active")).toBe(true);

    sbsBlock!.dispatchEvent(new Event("mouseleave"));
    expect(sbsBlock!.classList.contains("is-cross-active")).toBe(false);
    expect(srcAnchor!.classList.contains("is-cross-active")).toBe(false);

    // Switching back to original clears all layers cleanly with ZERO extra RPCs
    ctrl.setMode("original");
    expect(sbs.classList.contains("pf-is-hidden")).toBe(true);
    expect(root.querySelectorAll(".pf-trans-source-anchor")).toHaveLength(0);
    expect(nativeTransLayout).toHaveBeenCalledTimes(1);

    expect(modeChanges).toEqual([
      ["original", "overlay"],
      ["overlay", "bilingual"],
      ["bilingual", "side_by_side"],
      ["side_by_side", "original"],
    ]);

    ctrl.destroy();
  });

  it("toggles original-text reveal cleanly on Alt keydown/keyup/blur", () => {
    const { root, pageEls, sbs } = makePageHost([1]);
    const ctrl = new PdfLiveTranslationController();
    ctrl.setPaper("K1");
    ctrl.attachContainers(root, pageEls, sbs);
    ctrl.ingestLayout(makeSampleLayout());
    ctrl.setMode("overlay");

    const detach = ctrl.attachAltKeyListeners(window);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt" }));
    expect(ctrl.isAltRevealed()).toBe(true);
    expect(root.getAttribute("data-alt-reveal")).toBe("true");
    expect(root.classList.contains("is-alt-reveal")).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
    expect(ctrl.isAltRevealed()).toBe(false);
    expect(root.getAttribute("data-alt-reveal")).toBeNull();

    // Blur also clears reveal so users never get stuck
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt" }));
    expect(ctrl.isAltRevealed()).toBe(true);
    window.dispatchEvent(new Event("blur"));
    expect(ctrl.isAltRevealed()).toBe(false);

    detach();
    ctrl.destroy();
  });

  it("protects all figure, table, formula, and header/footer roles", () => {
    for (const role of [
      "figure",
      "figure_inner_text",
      "table",
      "formula",
      "equation",
      "page_header",
      "page_footer",
      "page_number",
      "watermark",
    ]) {
      expect(
        shouldPreserveOriginalBlock({
          block_id: "x",
          page: 1,
          reading_order: 1,
          role,
          source_bbox: [0, 0, 1, 1],
          source_text: "x",
          translated_text: "y",
          fitted_font_size_pt: 9,
          preserve_original_mask: false,
        })
      ).toBe(true);
    }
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
    expect(css).not.toMatch(/!important/i);
  });
});

describe("R2 regression: unwrapTransLayoutDocument & NativeTransLayoutDto wrapper", () => {
  it("unwraps { cached, layout: { blocks } } wrapper returned by PaperForgeClient.nativeTransLayout", async () => {
    const { root, pageEls, sbs } = makePageHost([1, 2]);
    const ctrl = new PdfLiveTranslationController();
    ctrl.setPaper("AF2KEY", "zh");
    ctrl.setPageSizes(new Map([[1, { width: 600, height: 800 }]]));
    ctrl.attachContainers(root, pageEls, sbs);

    const wrapped = {
      cached: true,
      paper_key: "AF2KEY",
      target_lang: "zh",
      layout: {
        schema_version: 1,
        doc_id: "AF2KEY",
        target_lang: "zh",
        page_count: 2,
        translated_pages: [1, 2],
        blocks: [
          {
            block_id: "b_norm",
            page: 1,
            reading_order: 1,
            role: "body_paragraph",
            source_bbox: [0.1, 0.2, 0.5, 0.3],
            source_text: "Normalized block",
            translated_text: "归一化译文块",
            fitted_font_size_pt: 9,
            preserve_original_mask: false,
          },
          {
            block_id: "b_pts",
            page: 1,
            reading_order: 2,
            role: "body_paragraph",
            source_bbox: [60, 320, 300, 400], // PDF points on 600x800 page -> [0.1, 0.4, 0.5, 0.5]
            source_text: "Points block",
            translated_text: "绝对坐标译文块",
            fitted_font_size_pt: 9,
            preserve_original_mask: false,
          },
        ],
      },
    };

    const nativeTransLayout = vi.fn(async () => wrapped as any);
    await ctrl.ensurePagesLoaded({ nativeTransLayout }, [1], 2);
    ctrl.setMode("overlay");

    const blocks = Array.from(
      root.querySelectorAll<HTMLElement>(".pf-trans-overlay-block")
    );
    expect(blocks).toHaveLength(2);
    expect(blocks[0].textContent).toBe("归一化译文块");
    expect(blocks[1].textContent).toBe("绝对坐标译文块");
    expect(blocks[1].style.left).toBe("10%");
    expect(blocks[1].style.top).toBe("40%");
    expect(blocks[1].style.width).toBe("40%");
    expect(blocks[1].style.height).toBe("10%");

    // Direct RPC envelope `{ data: { layout: { pages: { "1": { blocks } } } } }` also unwraps
    const rpcUnwrapped = unwrapTransLayoutDocument({
      data: {
        layout: {
          pages: {
            "2": {
              blocks: [
                {
                  block_id: "p2_x",
                  bbox: [0.1, 0.1, 0.4, 0.2],
                  target_text: "嵌套分页译文",
                },
              ],
            },
          },
        },
      },
    });
    expect(rpcUnwrapped?.blocks).toHaveLength(1);
    expect(rpcUnwrapped?.blocks[0].page).toBe(2);
    expect(rpcUnwrapped?.blocks[0].translated_text).toBe("嵌套分页译文");

    ctrl.destroy();
  });
});
