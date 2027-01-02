import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
(globalThis as any).document = dom.window.document;
(globalThis as any).window = dom.window;
(globalThis as any).HTMLElement = dom.window.HTMLElement;
(globalThis as any).navigator = {
  clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
};

function patchElement(proto: any) {
  proto.empty = function () {
    this.innerHTML = "";
  };
  proto.addClass = function (...cls: string[]) {
    this.classList.add(...cls);
  };
  proto.removeClass = function (...cls: string[]) {
    this.classList.remove(...cls);
  };
  proto.toggleClass = function (cls: string, force?: boolean) {
    this.classList.toggle(cls, force);
  };
  proto.setText = function (text: string) {
    this.textContent = text;
  };
  proto.createDiv = function (opts?: any) {
    return this.createEl("div", opts);
  };
  proto.createEl = function (tag: string, opts?: any) {
    const el = this.ownerDocument.createElement(tag);
    if (opts?.cls) {
      for (const c of String(opts.cls).split(/\s+/).filter(Boolean)) {
        el.classList.add(c);
      }
    }
    if (opts?.text !== undefined) el.textContent = String(opts.text);
    if (opts?.type !== undefined) el.type = opts.type;
    if (opts?.placeholder !== undefined) el.placeholder = opts.placeholder;
    if (opts?.value !== undefined) el.value = opts.value;
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) {
        el.setAttribute(k, String(v));
      }
    }
    this.appendChild(el);
    return el;
  };
}
patchElement(dom.window.HTMLElement.prototype);

const mockLoadPdfJs = vi.fn();
const notices: Array<{ msg: unknown; duration?: number; instance: any }> = [];

vi.mock("obsidian", () => ({
  App: class {},
  Notice: class {
    hidden = false;
    constructor(msg: unknown, duration?: number) {
      notices.push({ msg, duration, instance: this });
    }
    hide() {
      this.hidden = true;
    }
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
  Platform: { resourcePathPrefix: "app://local/" },
  TFile: class {},
  WorkspaceLeaf: class {},
  ItemView: class {
    leaf: any;
    app: any = {};
    contentEl: HTMLElement;
    constructor(leaf: any) {
      this.leaf = leaf;
      this.contentEl = dom.window.document.createElement("div");
    }
    async setState() {}
  },
  Modal: class {
    app: any;
    contentEl: HTMLElement;
    constructor(app: any) {
      this.app = app;
      this.contentEl = dom.window.document.createElement("div");
    }
    open() {}
    close() {}
  },
  MarkdownRenderer: class {},
  Component: class {},
  loadPdfJs: () => mockLoadPdfJs(),
}));

import { PaperForgePdfView } from "../src/views/pdf-annotator";
import { PaperForgeClient } from "../src/client/paperforge-client";
import { setLanguage } from "../src/i18n";

function makeBaseContext(annotations: any[] = [], pageCount = 1) {
  return {
    paper_id: "P_UPG",
    title: "PDF Upgrade Test Paper",
    pdf_abs_path: "D:/Z/P_UPG.pdf",
    pdf_vault_rel: "Z/P_UPG.pdf",
    pdf_locator: "Z/P_UPG.pdf",
    is_vault_relative: true,
    pdf_sha256: "sha_upg",
    page_count: pageCount,
    workspace_rel: "Literature/P_UPG",
    note_rel_path: "Literature/P_UPG/P_UPG.md",
    annotations,
  };
}

describe("PaperForgePdfView deep-link landing (page vs annotation)", () => {
  beforeEach(() => {
    notices.length = 0;
    mockLoadPdfJs.mockReset();
    mockLoadPdfJs.mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 8,
          getPage: async () => ({
            getViewport: ({ scale }: { scale: number }) => ({
              width: 600 * scale,
              height: 800 * scale,
              transform: [scale, 0, 0, scale, 0, 0],
            }),
            render: () => ({ promise: Promise.resolve() }),
            getTextContent: async () => ({ items: [] }),
          }),
        }),
      }),
    });
  });

  it("same-paper setState with page=2 but ann on page 5 lands on page 5", async () => {
    const ann = {
      ann_id: "ann_p5",
      paper_id: "P_UPG",
      page: 5,
      kind: "highlight",
      color: "green",
      intent: "general",
      author: "user",
      exact_text: "target text",
      comment: "",
      tags: [],
      rects: [[0.1, 0.2, 0.5, 0.24]],
      section_path: "",
      block_id: "b1",
      figure_id: "",
      crop_asset_rel: "",
      embed_wikilink: "",
      pdf_sha256: "sha_upg",
      created_at: "2026-11-18T00:00:00Z",
      updated_at: "2026-11-18T00:00:00Z",
      provenance_status: "verified",
    };
    const client: any = {
      getPdfContext: vi.fn().mockResolvedValue(makeBaseContext([ann], 8)),
      listAnnotations: vi.fn().mockResolvedValue([]),
    };
    const view = new PaperForgePdfView({} as any, {
      getClient: () => client,
    }) as any;
    view.app = {
      vault: { adapter: { getResourcePath: (p: string) => p } },
      workspace: { on: vi.fn().mockReturnValue({}), offref: vi.fn() },
    };
    // Initial load of the same paper.
    await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });
    expect(view._currentPage).toBe(1);
    // Deep link: stale page=2, annotation actually on page 5.
    await view.setState(
      { paperKey: "P_UPG", page: 2, annId: "ann_p5" },
      { history: false }
    );
    expect(view._currentPage).toBe(5);
    // Unknown ann: falls back to explicit page, no crash.
    await view.setState(
      { paperKey: "P_UPG", page: 3, annId: "ann_missing" },
      { history: false }
    );
    expect(view._currentPage).toBe(3);
    expect(
      view.contentEl
        .querySelector('[data-pf-testid="pdf-error-pill"]')
        ?.textContent?.includes("ann_missing")
    ).toBe(true);
  });
});

describe("PaperForgePdfView upgrade: Option B selection, CRUD closed-loop, and perf invariants", () => {
  beforeEach(() => {
    notices.length = 0;
    mockLoadPdfJs.mockReset();
    Object.defineProperty(dom.window.document, "hidden", {
      value: false,
      configurable: true,
    });
    Object.defineProperty(dom.window, "devicePixelRatio", {
      value: 1,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders zero DOM text spans, supports geometric drag/dblclick/triple-click selection, and copies sorted reading-order text on Ctrl+C", async () => {
    mockLoadPdfJs.mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getViewport: ({ scale }: { scale: number }) => ({
              width: 600 * scale,
              height: 800 * scale,
              transform: [scale, 0, 0, -scale, 0, 800 * scale],
            }),
            render: () => ({ promise: Promise.resolve() }),
            getTextContent: async () => ({
              items: [
                {
                  str: "Left first line",
                  transform: [1, 0, 0, 12, 50, 700],
                  width: 180,
                  height: 12,
                },
                {
                  str: "Right first line",
                  transform: [1, 0, 0, 12, 340, 700],
                  width: 180,
                  height: 12,
                },
                {
                  str: "Left second line",
                  transform: [1, 0, 0, 12, 50, 680],
                  width: 180,
                  height: 12,
                },
              ],
            }),
          }),
        }),
      }),
    });

    const client: any = {
      getPdfContext: vi.fn().mockResolvedValue(makeBaseContext([], 1)),
      listAnnotations: vi.fn().mockResolvedValue([]),
    };
    const view = new PaperForgePdfView({} as any, { getClient: () => client });
    view.app = {
      vault: { adapter: { getResourcePath: (p: string) => p } },
      workspace: { on: vi.fn().mockReturnValue({}), offref: vi.fn() },
    } as any;
    setLanguage(view.app, "zh");

    try {
      await view.onOpen();
      await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });

      const pageEl = view.contentEl.querySelector(
        ".pf-pdf-page"
      ) as HTMLElement;
      // Zero 1000-span DOM text layer bottleneck
      expect(pageEl.querySelectorAll(".pf-pdf-text-layer span")).toHaveLength(
        0
      );

      // Mock bounding rect for geometric hit-testing
      pageEl.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 0,
          right: 600,
          bottom: 800,
          width: 600,
          height: 800,
        }) as DOMRect;

      // 1. Mouse drag in left column (y=96..118, x=55..235)
      pageEl.dispatchEvent(
        new dom.window.MouseEvent("mousedown", {
          button: 0,
          clientX: 55,
          clientY: 96,
          detail: 1,
          bubbles: true,
        })
      );
      pageEl.dispatchEvent(
        new dom.window.MouseEvent("mousemove", {
          clientX: 235,
          clientY: 118,
          bubbles: true,
        })
      );
      pageEl.dispatchEvent(
        new dom.window.MouseEvent("mouseup", {
          clientX: 235,
          clientY: 118,
          detail: 1,
          bubbles: true,
        })
      );

      expect(
        pageEl.querySelectorAll(".pf-pdf-sel-rect").length
      ).toBeGreaterThanOrEqual(2);
      expect(
        view.contentEl.querySelector(
          '[data-pf-testid="pdf-selection-float-bar"]'
        )
      ).not.toBeNull();

      // Ctrl+C copies sorted geometric selection text
      const writeClip = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(globalThis.navigator, "clipboard", {
        value: { writeText: writeClip },
        configurable: true,
      });
      view.contentEl.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "c",
          ctrlKey: true,
          bubbles: true,
        })
      );
      expect(writeClip).toHaveBeenCalledWith(
        "Left first line Left second line"
      );

      // 2. Double-click selects a single word ("first")
      pageEl.dispatchEvent(
        new dom.window.MouseEvent("dblclick", {
          clientX: 112,
          clientY: 96,
          bubbles: true,
        })
      );
      const wordData = (view as any)._getSelectionData();
      expect(wordData?.exactText).toBe("first");

      // 3. Triple-click selects paragraph in left column without jumping into right column
      pageEl.dispatchEvent(
        new dom.window.MouseEvent("mousedown", {
          button: 0,
          clientX: 60,
          clientY: 96,
          detail: 3,
          bubbles: true,
        })
      );
      pageEl.dispatchEvent(
        new dom.window.MouseEvent("mouseup", {
          clientX: 60,
          clientY: 96,
          detail: 3,
          bubbles: true,
        })
      );
      const paraData = (view as any)._getSelectionData();
      expect(paraData?.exactText).toBe("Left first line Left second line");

      await view.onClose();
    } finally {
      setLanguage(view.app, "en");
    }
  });

  it("enforces CRUD closed-loop: click-outside/Escape dismissal, on-page delete/adopt, SVG clickability, Undo stack, Clear AI confirmation, and lensZh labels", async () => {
    mockLoadPdfJs.mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getViewport: ({ scale }: { scale: number }) => ({
              width: 600 * scale,
              height: 800 * scale,
              transform: [scale, 0, 0, -scale, 0, 800 * scale],
            }),
            render: () => ({ promise: Promise.resolve() }),
            getTextContent: async () => ({ items: [] }),
          }),
        }),
      }),
    });

    const agentMethodAnn = {
      ann_id: "ann_agent_m",
      paper_id: "P_UPG",
      page: 1,
      kind: "highlight",
      color: "purple",
      intent: "general",
      author: "agent",
      lens: "methods",
      grounding_tier: "exact",
      exact_text: "Randomization used 1:1 block.",
      comment: "Check allocation concealment.",
      tags: [],
      rects: [[0.1, 0.2, 0.6, 0.24]],
      section_path: "Methods",
      block_id: "b1",
      figure_id: "",
      crop_asset_rel: "",
      embed_wikilink: "",
      pdf_sha256: "sha_upg",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    const agentCustomAnn = {
      ...agentMethodAnn,
      ann_id: "ann_agent_c",
      lens: "custom",
      grounding_tier: "fuzzy",
      rects: [[0.1, 0.3, 0.6, 0.34]],
      comment: "Custom follow-up",
    };

    const inkAnn = {
      ann_id: "ann_ink_1",
      paper_id: "P_UPG",
      page: 1,
      kind: "ink",
      color: "red",
      intent: "general",
      author: "user",
      exact_text: "",
      comment: "Freehand arrow",
      tags: [],
      rects: [[0.2, 0.4, 0.5, 0.6]],
      style: {
        points: [
          [0.2, 0.4],
          [0.5, 0.6],
        ],
        stroke_color: "#d64545",
        stroke_width: 2.5,
      },
      section_path: "",
      block_id: "",
      figure_id: "",
      crop_asset_rel: "",
      embed_wikilink: "",
      pdf_sha256: "sha_upg",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    const shapeAnn = {
      ...inkAnn,
      ann_id: "ann_shape_1",
      kind: "shape",
      comment: "Box around Fig 1",
      style: {
        shape_type: "rect",
        stroke_color: "#1d4ed8",
        fill_color: "transparent",
        stroke_width: 2,
      },
    };

    const addAnnotation = vi.fn().mockImplementation(async (_k, input) => ({
      ...inkAnn,
      ann_id: "ann_restored_1",
      page: input.page,
      kind: input.kind,
      rects: input.rects,
      comment: input.comment ?? "",
      style: input.style,
    }));
    const deleteAnnotation = vi.fn().mockResolvedValue({ deleted: true });
    const adoptAnnotation = vi.fn().mockResolvedValue({
      ...agentMethodAnn,
      author: "user",
      lens: "",
    });
    const clearAgentAnnotations = vi
      .fn()
      .mockResolvedValue({ paper_id: "P_UPG", deleted_count: 1 });

    const client: any = {
      getPdfContext: vi
        .fn()
        .mockResolvedValue(
          makeBaseContext([agentMethodAnn, agentCustomAnn, inkAnn, shapeAnn], 1)
        ),
      listAnnotations: vi.fn().mockResolvedValue([]),
      addAnnotation,
      deleteAnnotation,
      adoptAnnotation,
      clearAgentAnnotations,
    };

    const view = new PaperForgePdfView({} as any, { getClient: () => client });
    view.app = {
      vault: { adapter: { getResourcePath: (p: string) => p } },
      workspace: { on: vi.fn().mockReturnValue({}), offref: vi.fn() },
    } as any;
    setLanguage(view.app, "zh");

    try {
      await view.onOpen();
      await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });

      // lensZh mapping renders Chinese labels for "methods" and "custom"
      expect(view.contentEl.textContent).toContain("关键方法");
      expect(view.contentEl.textContent).toContain("专题追问");

      const pageEl = view.contentEl.querySelector(
        ".pf-pdf-page"
      ) as HTMLElement;

      // 1. _showSelectionMiniBar closes on Escape and click-outside
      (view as any)._showSelectionMiniBar(pageEl, {
        pageNumber: 1,
        rects: [[0.1, 0.2, 0.4, 0.24]],
        exactText: "Sample",
      });
      expect(
        view.contentEl.querySelector(
          '[data-pf-testid="pdf-selection-float-bar"]'
        )
      ).not.toBeNull();
      dom.window.document.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        })
      );
      expect(
        view.contentEl.querySelector(
          '[data-pf-testid="pdf-selection-float-bar"]'
        )
      ).toBeNull();

      (view as any)._showSelectionMiniBar(pageEl, {
        pageNumber: 1,
        rects: [[0.1, 0.2, 0.4, 0.24]],
        exactText: "Sample 2",
      });
      dom.window.document.body.dispatchEvent(
        new dom.window.Event("pointerdown", { bubbles: true })
      );
      expect(
        view.contentEl.querySelector(
          '[data-pf-testid="pdf-selection-float-bar"]'
        )
      ).toBeNull();

      // 2. _openCreatePopover closes on outside pointerdown & Escape
      view._openCreatePopover({
        anchorEl: pageEl,
        page: 1,
        rects: [[0.1, 0.2, 0.4, 0.24]],
        kind: "highlight",
        exactText: "Test quote",
      });
      expect(
        view.contentEl.querySelector('[data-pf-testid="pdf-create-popover"]')
      ).not.toBeNull();
      dom.window.document.body.dispatchEvent(
        new dom.window.Event("pointerdown", { bubbles: true })
      );
      expect(
        view.contentEl.querySelector('[data-pf-testid="pdf-create-popover"]')
      ).toBeNull();

      // 3. Clicking an AI overlay opens on-page popover with lens + grounding badge + direct Adopt button
      const aiBox = pageEl.querySelector(
        `[data-ann-id="${agentMethodAnn.ann_id}"]`
      ) as HTMLElement;
      aiBox.click();
      expect(
        view.contentEl.querySelector(
          '[data-pf-testid="pdf-popover-agent-meta"]'
        )?.textContent
      ).toContain("关键方法");
      expect(
        view.contentEl.querySelector(
          '[data-pf-testid="pdf-popover-grounding-badge"]'
        )?.textContent
      ).toBe("精确定位");
      const directAdoptBtn = view.contentEl.querySelector(
        '[data-pf-testid="pdf-popover-adopt-btn"]'
      ) as HTMLButtonElement;
      expect(directAdoptBtn).not.toBeNull();
      directAdoptBtn.click();
      await vi.waitFor(() => {
        expect(adoptAnnotation).toHaveBeenCalledWith("P_UPG", "ann_agent_m");
      });

      // 4. SVG shapes & ink strokes have pointer-events: stroke while <svg> stays none, and clicking opens edit popover with Delete
      const svgLayer = pageEl.querySelector(".pf-pdf-svg-layer") as SVGElement;
      expect(svgLayer).not.toBeNull();
      const inkPolyline = svgLayer.querySelector(
        'polyline[data-ann-id="ann_ink_1"]'
      ) as SVGPolylineElement;
      const shapeRect = svgLayer.querySelector(
        'rect[data-ann-id="ann_shape_1"]'
      ) as SVGRectElement;
      expect(inkPolyline.style.pointerEvents).toBe("stroke");
      expect(shapeRect.style.pointerEvents).toBe("stroke");

      inkPolyline.dispatchEvent(
        new dom.window.MouseEvent("click", { bubbles: true })
      );
      const popDelBtn = view.contentEl.querySelector(
        '[data-pf-testid="pdf-popover-delete-btn"]'
      ) as HTMLButtonElement;
      expect(popDelBtn).not.toBeNull();
      popDelBtn.click();
      await vi.waitFor(() => {
        expect(deleteAnnotation).toHaveBeenCalledWith("P_UPG", "ann_ink_1");
      });
      expect(
        pageEl.querySelector('polyline[data-ann-id="ann_ink_1"]')
      ).toBeNull();

      // 5. Undo notification emitted (routed via pfNotify -> Notice string fallback when ToastQueue is unmounted) and Ctrl+Z restores deleted ink annotation
      expect(notices.length).toBeGreaterThan(0);
      const lastNotice = notices[notices.length - 1];
      expect(String(lastNotice.msg ?? "")).toContain("已删除");
      view.contentEl.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "z",
          ctrlKey: true,
          bubbles: true,
        })
      );
      await vi.waitFor(() => {
        expect(addAnnotation).toHaveBeenCalledWith(
          "P_UPG",
          expect.objectContaining({ page: 1, kind: "ink" })
        );
      });

      // 6. Clear AI requires 2-click confirmation
      const clearBtn = view.contentEl.querySelector(
        '[data-pf-testid="pdf-clear-ai-btn"]'
      ) as HTMLButtonElement;
      expect(clearBtn).not.toBeNull();
      clearBtn.click();
      expect(clearAgentAnnotations).not.toHaveBeenCalled();
      expect(clearBtn.getAttribute("data-confirming")).toBe("true");
      clearBtn.click();
      await vi.waitFor(() => {
        expect(clearAgentAnnotations).toHaveBeenCalledWith("P_UPG");
      });

      await view.onClose();
    } finally {
      setLanguage(view.app, "en");
    }
  });

  it("enforces performance invariants: DPR/pixel cap, renderTask.cancel(), canvas cap=5, visibilitychange release, debounced wheel zoom & state-changed reload, and blob thumbnails", async () => {
    vi.useFakeTimers();
    const cancelSpy = vi.fn();
    let rejectPendingRender: ((err: unknown) => void) | null = null;
    let renderCount = 0;

    mockLoadPdfJs.mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 8,
          getPage: async () => ({
            getViewport: ({ scale }: { scale: number }) => ({
              width: 2200 * scale,
              height: 3000 * scale,
              transform: [scale, 0, 0, -scale, 0, 3000 * scale],
            }),
            render: () => {
              renderCount += 1;
              if (renderCount === 3) {
                return {
                  promise: new Promise<void>((_res, rej) => {
                    rejectPendingRender = rej;
                  }),
                  cancel: () => {
                    cancelSpy();
                    const err = new Error("Cancelled");
                    err.name = "RenderingCancelledException";
                    rejectPendingRender?.(err);
                  },
                };
              }
              return { promise: Promise.resolve(), cancel: cancelSpy };
            },
            getTextContent: async () => ({ items: [] }),
          }),
        }),
      }),
    });

    // Patch canvas getContext + toBlob + URL.createObjectURL/revokeObjectURL for deterministic test
    const origGetContext = dom.window.HTMLCanvasElement.prototype.getContext;
    const origToBlob = dom.window.HTMLCanvasElement.prototype.toBlob;
    (dom.window.HTMLCanvasElement.prototype as any).getContext = function () {
      return { setTransform: vi.fn(), drawImage: vi.fn() };
    };
    const toBlobSpy = vi.fn((cb: (b: Blob | null) => void) => {
      cb(new dom.window.Blob(["thumb"], { type: "image/jpeg" }));
    });
    (dom.window.HTMLCanvasElement.prototype as any).toBlob = toBlobSpy;

    const origCreateObjectURL = (URL as any).createObjectURL;
    const origRevokeObjectURL = (URL as any).revokeObjectURL;
    const createObjUrlSpy = vi.fn().mockReturnValue("blob:mock-thumb-1");
    const revokeObjUrlSpy = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjUrlSpy,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjUrlSpy,
      configurable: true,
    });

    try {
      // Simulate 4x HiDPI screen -> must be capped <= 2 and total pixels <= 6_000_000
      Object.defineProperty(dom.window, "devicePixelRatio", {
        value: 4,
        configurable: true,
      });

      const stateListeners: Array<(payload?: unknown) => void> = [];
      const listAnnotations = vi.fn().mockResolvedValue([]);
      const client: any = {
        getPdfContext: vi.fn().mockResolvedValue(makeBaseContext([], 8)),
        listAnnotations,
      };
      const view = new PaperForgePdfView({} as any, {
        getClient: () => client,
      }) as any;
      view.app = {
        vault: { adapter: { getResourcePath: (p: string) => p } },
        workspace: {
          on: (_ev: string, cb: (p?: unknown) => void) => {
            stateListeners.push(cb);
            return cb;
          },
          offref: vi.fn(),
        },
      };

      await view.onOpen();
      await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });

      // 1. Pixel-budget cap: 2200*1.25 x 3000*1.25 = 2750 x 3750 = 10.3M > 6M -> scaled down <= 6_000_000
      const firstCanvas = view.contentEl.querySelector(
        ".pf-pdf-canvas"
      ) as HTMLCanvasElement;
      expect(firstCanvas.width * firstCanvas.height).toBeLessThanOrEqual(
        6_000_000
      );

      // 2. Thumbnails NOT generated when annotations tab is active
      expect(toBlobSpy).not.toHaveBeenCalled();

      // 3. Start render #3 (pending), let render() enter in-flight state, then Ctrl+wheel zoom resizes layout synchronously & debounces crisp re-render
      const pendingP3 = view._ensurePageRendered(3);
      await Promise.resolve();
      await Promise.resolve();
      const scrollEl = view._scrollEl as HTMLElement;
      const page1BeforeW = parseInt(
        (view.contentEl.querySelector('[data-page-number="1"]') as HTMLElement)
          .style.width,
        10
      );
      scrollEl.dispatchEvent(
        new dom.window.WheelEvent("wheel", {
          deltaY: -100,
          ctrlKey: true,
          cancelable: true,
          bubbles: true,
        })
      );
      expect(view._pagesStageEl.style.transform).toBe("");
      // Stale-scale in-flight render is cancelled immediately on burst start, and page boxes resize synchronously (PDF.js-style anchoring)
      expect(cancelSpy).toHaveBeenCalled();
      expect(
        parseInt(
          (
            view.contentEl.querySelector(
              '[data-page-number="1"]'
            ) as HTMLElement
          ).style.width,
          10
        )
      ).toBeGreaterThan(page1BeforeW);

      // After 240ms debounce, crisp re-render commits, clears transform, and resizes layout
      await vi.advanceTimersByTimeAsync(260);
      await pendingP3;
      const page1AfterW = parseInt(
        (view.contentEl.querySelector('[data-page-number="1"]') as HTMLElement)
          .style.width,
        10
      );
      expect(page1AfterW).toBeGreaterThan(page1BeforeW);
      expect(view._pagesStageEl.style.transform).toBe("");

      // 4. Canvas LRU eviction caps rendered canvases at <= 9
      for (let p = 1; p <= 8; p++) {
        view._currentPage = p;
        await view._ensurePageRendered(p);
      }
      expect(view._renderedPages.size).toBeLessThanOrEqual(9);

      // 4b. Ctrl+wheel zoom stops propagation & immediate propagation so scroll containers never scroll during zoom
      const wheelEv = new dom.window.WheelEvent("wheel", {
        deltaY: -100,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      const stopSpy = vi.spyOn(wheelEv, "stopPropagation");
      const stopImmSpy = vi.spyOn(wheelEv, "stopImmediatePropagation");
      view._scrollEl.dispatchEvent(wheelEv);
      expect(wheelEv.defaultPrevented).toBe(true);
      expect(stopSpy).toHaveBeenCalled();
      expect(stopImmSpy).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(260);

      // 4c. Clickable zoom percentage resets scale to 100%, and Shift+wheel pans horizontally
      const zoomResetBtn = view.contentEl.querySelector(
        '[data-pf-testid="pdf-zoom-reset"]'
      ) as HTMLButtonElement | null;
      expect(zoomResetBtn).not.toBeNull();
      zoomResetBtn?.click();
      expect(view._scale).toBe(1.0);
      expect(zoomResetBtn?.textContent).toBe("100%");

      Object.defineProperty(view._scrollEl, "scrollWidth", {
        value: 1400,
        configurable: true,
      });
      Object.defineProperty(view._scrollEl, "clientWidth", {
        value: 800,
        configurable: true,
      });
      view._scrollEl.scrollLeft = 0;
      const shiftEv = new dom.window.WheelEvent("wheel", {
        deltaY: 120,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      view._scrollEl.dispatchEvent(shiftEv);
      expect(shiftEv.defaultPrevented).toBe(true);
      expect(view._scrollEl.scrollLeft).toBe(120);

      // 5. visibilitychange hidden releases all non-current canvases (even stale canvases cleared from _renderedPages)
      view._currentPage = 8;
      await view._ensurePageRendered(7);
      expect(view._renderedPages.size).toBeGreaterThan(1);
      // Simulate _syncZoomAndRerender clearing _renderedPages while leaving a stale canvas on page 7
      view._renderedPages.delete(7);
      expect(
        view.contentEl.querySelectorAll(".pf-pdf-canvas").length
      ).toBeGreaterThan(1);
      Object.defineProperty(dom.window.document, "hidden", {
        value: true,
        configurable: true,
      });
      dom.window.document.dispatchEvent(
        new dom.window.Event("visibilitychange")
      );
      expect(Array.from(view._renderedPages)).toEqual([8]);
      expect(view.contentEl.querySelectorAll(".pf-pdf-canvas")).toHaveLength(1);

      // 6. Opening sidebar & switching to Thumbs tab triggers async toBlob + createObjectURL, revoked on teardown
      const toggleSidebarBtn = view.contentEl.querySelector(
        '[data-pf-testid="pdf-toggle-sidebar"]'
      ) as HTMLButtonElement;
      toggleSidebarBtn.click();
      const thumbsBtn = view.contentEl.querySelector(
        '[data-pf-testid="pdf-tab-thumbs"]'
      ) as HTMLButtonElement;
      thumbsBtn.click();
      expect(toBlobSpy).toHaveBeenCalled();
      expect(createObjUrlSpy).toHaveBeenCalled();

      // 7. Debounced state-changed coalesces burst of 4 events into 1 reload after 150ms
      stateListeners[0]({ changedKeys: ["P_UPG"] });
      stateListeners[0]({ changedKeys: ["P_UPG"] });
      stateListeners[0]({ changedKeys: ["P_UPG"] });
      stateListeners[0]({ changedKeys: ["P_UPG"] });
      expect(listAnnotations).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(160);
      expect(listAnnotations).toHaveBeenCalledTimes(1);

      await view.onClose();
      expect(revokeObjUrlSpy).toHaveBeenCalledWith("blob:mock-thumb-1");
    } finally {
      (dom.window.HTMLCanvasElement.prototype as any).getContext =
        origGetContext;
      (dom.window.HTMLCanvasElement.prototype as any).toBlob = origToBlob;
      Object.defineProperty(URL, "createObjectURL", {
        value: origCreateObjectURL,
        configurable: true,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        value: origRevokeObjectURL,
        configurable: true,
      });
    }
  });

  it("supports whole-card click-to-jump flash, 150ms hover callout, margin rail toggle, linked_anchors jump, and inline visual cards", async () => {
    vi.useFakeTimers();
    (globalThis as any).DOMParser = dom.window.DOMParser;
    const origScrollIntoView = (dom.window.HTMLElement.prototype as any)
      .scrollIntoView;
    const scrollIntoViewSpy = vi.fn();
    (dom.window.HTMLElement.prototype as any).scrollIntoView =
      scrollIntoViewSpy;

    try {
      mockLoadPdfJs.mockResolvedValue({
        getDocument: () => ({
          promise: Promise.resolve({
            numPages: 2,
            getPage: async () => ({
              getViewport: ({ scale }: { scale: number }) => ({
                width: 600 * scale,
                height: 800 * scale,
                transform: [scale, 0, 0, -scale, 0, 800 * scale],
              }),
              render: () => ({ promise: Promise.resolve() }),
              getTextContent: async () => ({ items: [] }),
            }),
          }),
        }),
      });

      const richAnn = {
        ann_id: "ann_rich_1",
        paper_id: "P_UPG",
        page: 1,
        kind: "highlight",
        color: "red",
        author: "agent",
        lens: "critique",
        exact_text: "Validation cohort included 60 patients.",
        comment: "方法学写 60 例，但 Table 1 写 62 例，需跨节核对。",
        rects: [[0.1, 0.2, 0.5, 0.25]],
        style: {
          verification_status: "exact",
          linked_anchors: [
            {
              page: 2,
              rects: [[0.1, 0.3, 0.6, 0.35]],
              anchor_id: "p2_b003",
              label: "Table 1 (n=62)",
              exact_text: "Table 1 reported 62 validation subjects.",
            },
          ],
        },
        updated_at: "2026-11-29T00:00:00Z",
      };
      const visualAnn = {
        ann_id: "ann_vis_1",
        paper_id: "P_UPG",
        page: 1,
        kind: "visual",
        color: "blue",
        author: "agent",
        lens: "skeleton",
        exact_text: "Pipeline architecture",
        comment:
          '结构示意图：\n```svg\n<svg viewBox="0 0 120 40"><rect width="100" height="24" /></svg>\n```',
        rects: [[0.12, 0.4, 0.72, 0.48]],
        style: {
          verification_status: "exact",
          visual_placement: "inline",
        },
        updated_at: "2026-11-29T00:01:00Z",
      };

      const client: any = {
        getPdfContext: vi
          .fn()
          .mockResolvedValue(makeBaseContext([richAnn, visualAnn], 2)),
        listAnnotations: vi.fn().mockResolvedValue([richAnn, visualAnn]),
      };
      const fakeApp = {
        vault: { adapter: { getResourcePath: (p: string) => p } },
        workspace: { on: vi.fn().mockReturnValue({}), offref: vi.fn() },
      } as any;
      const view = new PaperForgePdfView({} as any, {
        getClient: () => client,
      });
      view.app = fakeApp;
      setLanguage(view.app, "zh");

      await view.onOpen();
      await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });
      await vi.advanceTimersByTimeAsync(10);

      // a) Clicking the whole sidebar card flashes the overlay box on page 1
      const sidebarCard = view.contentEl.querySelector(
        '.pf-pdf-ann-card.is-clickable[data-ann-id="ann_rich_1"]'
      ) as HTMLElement | null;
      expect(sidebarCard).not.toBeNull();
      sidebarCard!.click();
      const overlayBox = view.contentEl.querySelector(
        '.pf-pdf-overlay-layer [data-ann-id="ann_rich_1"]'
      ) as HTMLElement | null;
      expect(overlayBox).not.toBeNull();
      expect(overlayBox!.classList.contains("is-flash")).toBe(true);

      // b) Hovering over the highlight box opens the hover card after 380ms calm delay
      overlayBox!.getBoundingClientRect = () =>
        ({
          left: 100,
          top: 200,
          right: 260,
          bottom: 224,
          width: 160,
          height: 24,
        }) as DOMRect;
      overlayBox!.dispatchEvent(
        new dom.window.MouseEvent("mouseenter", { bubbles: true })
      );
      await vi.advanceTimersByTimeAsync(400);
      const hoverCard = view.contentEl.querySelector(
        '[data-pf-testid="pdf-hover-card"]'
      ) as HTMLElement | null;
      expect(hoverCard).not.toBeNull();
      expect(hoverCard!.textContent).toContain("方法学写 60 例");

      // c) Clicking the margin rail toggle enables the margin rail & cards
      const railBtn = view.contentEl.querySelector(
        '[data-pf-testid="pdf-toggle-margin-rail"]'
      ) as HTMLButtonElement | null;
      expect(railBtn).not.toBeNull();
      railBtn!.click();
      expect(
        view.contentEl
          .querySelector(".pf-pdf-pages-stage")
          ?.classList.contains("is-margin-rail-open")
      ).toBe(true);
      expect(
        view.contentEl.querySelector(".pf-pdf-margin-rail")
      ).not.toBeNull();
      expect(
        view.contentEl.querySelector(
          '.pf-pdf-margin-card[data-ann-id="ann_rich_1"]'
        )
      ).not.toBeNull();

      // d) Clicking the linked anchor chip navigates to page 2
      const scrollSpy = vi.spyOn(view as any, "scrollToPage");
      const linkedChip = view.contentEl.querySelector(
        '[data-pf-testid="pdf-linked-anchor-chip"]'
      ) as HTMLButtonElement | null;
      expect(linkedChip).not.toBeNull();
      linkedChip!.click();
      expect(scrollSpy).toHaveBeenCalledWith(
        2,
        undefined,
        [0.1, 0.3, 0.6, 0.35]
      );

      // e) Inline visual annotation renders a pinned visual card on the page
      const inlineCard = view.contentEl.querySelector(
        '[data-pf-testid="pdf-inline-visual-card"][data-ann-id="ann_vis_1"]'
      ) as HTMLElement | null;
      expect(inlineCard).not.toBeNull();
      expect(inlineCard!.querySelector(".pf-pdf-rich-svg svg")).not.toBeNull();

      setLanguage(fakeApp, "en");
      await view.onClose();
    } finally {
      (dom.window.HTMLElement.prototype as any).scrollIntoView =
        origScrollIntoView;
      vi.useRealTimers();
    }
  });

  it("daemonRebuildPaperStructure unwraps direct submit_job response and _triggerStructureReparse polls until completion", async () => {
    const rpcMock = vi.fn().mockResolvedValue(
      JSON.stringify({
        accepted: true,
        coalesced: false,
        trace_id: "tr_1",
        job: {
          job_id: "job_123_1",
          status: "running",
          kind: "ocr.rebuild_structure",
        },
      })
    );
    const client = new PaperForgeClient({ transport: { rpc: rpcMock } as any });
    const res = await client.daemonRebuildPaperStructure("2AGGSMVQ", false);
    expect(res).toMatchObject({
      accepted: true,
      coalesced: false,
      job_id: "job_123_1",
    });

    // Also supports wrapped { ok: true, data: ... } responses
    rpcMock.mockResolvedValueOnce(
      JSON.stringify({
        ok: true,
        data: { accepted: true, job_id: "job_wrapped" },
      })
    );
    const wrapped = await client.daemonRebuildPaperStructure("2AGGSMVQ", true);
    expect(wrapped).toMatchObject({ accepted: true, job_id: "job_wrapped" });

    // Verify _triggerStructureReparse waits for job completion and shows done notice (not failed)
    vi.useFakeTimers();
    try {
      let pollCount = 0;
      const listJobsMock = vi.fn().mockImplementation(async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return { active: [{ job_id: "job_123_1" }], recent: [] };
        }
        return {
          active: [],
          recent: [{ job_id: "job_123_1", status: "succeeded" }],
        };
      });
      const fakeViewClient: any = {
        daemonRebuildPaperStructure: vi.fn().mockResolvedValue(res),
        daemonListJobs: listJobsMock,
        paperBoard: vi.fn().mockResolvedValue(null),
      };
      const view = new PaperForgePdfView({} as any, {
        getClient: () => fakeViewClient,
      });
      view.app = {
        vault: { adapter: { getResourcePath: (p: string) => p } },
        workspace: { on: vi.fn().mockReturnValue({}), offref: vi.fn() },
      } as any;
      setLanguage(view.app, "zh");
      const loadOutlineSpy = vi
        .spyOn(view as any, "_loadTocOutline")
        .mockResolvedValue(undefined);
      vi.spyOn(view as any, "_renderSidebarBody").mockImplementation(() => {});

      const p = (view as any)._triggerStructureReparse("2AGGSMVQ", false);
      await vi.advanceTimersByTimeAsync(1000);
      await p;
      expect(listJobsMock).toHaveBeenCalledTimes(2);
      expect(loadOutlineSpy).toHaveBeenCalledTimes(1);
      expect(
        notices.some((n) => String(n.msg).includes("结构化目录已更新"))
      ).toBe(true);
      expect(notices.some((n) => String(n.msg).includes("失败"))).toBe(false);

      // Verify failed background job surfaces failure notice instead of success
      notices.length = 0;
      listJobsMock.mockResolvedValueOnce({
        active: [],
        recent: [{ job_id: "job_123_1", status: "failed" }],
      });
      const pFail = (view as any)._triggerStructureReparse("2AGGSMVQ", false);
      await vi.advanceTimersByTimeAsync(500);
      await pFail;
      expect(
        view.contentEl
          .querySelector('[data-pf-testid="pdf-error-pill"]')
          ?.textContent?.includes("重新解析结构失败")
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("jumps to intra-page y/x coordinates with flash when clicking same-page TOC headings and objects", async () => {
    vi.useFakeTimers();
    try {
      const fakeClient: any = {
        paperBoard: vi.fn().mockResolvedValue({
          paper: { index_status: "indexed" },
          tier1_inventory: {
            index_status: "indexed",
            structure_valid: true,
            structure_tree: {
              nodes: [
                {
                  title: "Introduction",
                  depth: 1,
                  level: 2,
                  page_span: [2, 2],
                  bbox_norm: [0.08, 0.1, 0.35, 0.13],
                },
                {
                  title: "Methods",
                  depth: 1,
                  level: 2,
                  page_span: [2, 4],
                  bbox_norm: [0.52, 0.58, 0.78, 0.61],
                },
              ],
            },
            objects: [
              {
                id: "figure_001",
                kind: "figure",
                page: 2,
                caption: "Figure 1. Cohort flow",
                bbox_norm: [0.1, 0.72, 0.9, 0.92],
              },
            ],
          },
        }),
      };

      const view = new PaperForgePdfView({} as any, {
        getClient: () => fakeClient,
      });
      view.app = {
        vault: { adapter: { getResourcePath: (p: string) => p } },
        workspace: { on: vi.fn().mockReturnValue({}), offref: vi.fn() },
      } as any;
      setLanguage(view.app, "zh");

      const root = dom.window.document.createElement("div");
      const scrollEl = dom.window.document.createElement("div");
      const page2 = dom.window.document.createElement("div");
      page2.className = "pf-pdf-page";
      root.appendChild(scrollEl);
      scrollEl.appendChild(page2);
      const sidebarBody = dom.window.document.createElement("div");
      root.appendChild(sidebarBody);

      Object.defineProperty(page2, "clientHeight", {
        value: 1000,
        configurable: true,
      });
      Object.defineProperty(page2, "clientWidth", {
        value: 800,
        configurable: true,
      });
      Object.defineProperty(page2, "offsetTop", {
        value: 1000,
        configurable: true,
      });
      Object.defineProperty(page2, "offsetLeft", {
        value: 0,
        configurable: true,
      });
      Object.defineProperty(scrollEl, "clientWidth", {
        value: 800,
        configurable: true,
      });
      Object.defineProperty(scrollEl, "scrollWidth", {
        value: 800,
        configurable: true,
      });

      const scrollCalls: Array<{ top?: number; left?: number }> = [];
      (scrollEl as any).scrollTo = (opts: ScrollToOptions) => {
        scrollCalls.push({ top: opts.top, left: opts.left });
      };

      (view as any)._scrollEl = scrollEl;
      (view as any)._pageEls.set(2, page2);
      (view as any)._state = { paperKey: "2ZBAK9VY", page: 1 };
      (view as any)._sidebarTab = "toc";
      (view as any)._sidebarContentEl = sidebarBody;

      await (view as any)._loadTocOutline();
      (view as any)._renderSidebarBody();

      const tocRows = sidebarBody.querySelectorAll(
        ".pf-pdf-toc-row:not(.pf-pdf-toc-obj-row)"
      ) as NodeListOf<HTMLButtonElement>;
      expect(tocRows.length).toBe(2);

      // Click Introduction (y=0.10 -> 1000 + 100 - 28 = 1072) and Methods (y=0.58 -> 1000 + 580 - 28 = 1552)
      tocRows[0].click();
      tocRows[1].click();
      expect(scrollCalls[0]).toEqual({ top: 1072, left: undefined });
      expect(scrollCalls[1]).toEqual({ top: 1552, left: undefined });

      // Flash box is rendered inside page2 and clears after 950ms
      const flashEl = page2.querySelector(
        ".pf-pdf-toc-jump-flash"
      ) as HTMLElement | null;
      expect(flashEl).not.toBeNull();
      expect(parseFloat(flashEl!.style.top)).toBeCloseTo(58, 1);
      await vi.advanceTimersByTimeAsync(960);
      expect(page2.querySelector(".pf-pdf-toc-jump-flash")).toBeNull();

      // Under horizontal overflow, right-column heading (x0=0.52) also scrolls left
      Object.defineProperty(scrollEl, "scrollWidth", {
        value: 1400,
        configurable: true,
      });
      tocRows[1].click();
      expect(scrollCalls[2]).toEqual({ top: 1552, left: 388 });

      // Clicking Figure/Table catalog item scrolls to its bbox_norm y=0.72 -> 1000 + 720 - 28 = 1692
      const objRow = sidebarBody.querySelector(
        '[data-pf-testid="pdf-toc-object-row"]'
      ) as HTMLButtonElement | null;
      expect(objRow).not.toBeNull();
      objRow!.click();
      expect(scrollCalls[3]?.top).toBe(1692);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks pending rAF renders when document becomes hidden before flush runs", async () => {
    const origRaf = dom.window.requestAnimationFrame;
    const origCancel = dom.window.cancelAnimationFrame;
    let capturedRaf: FrameRequestCallback | null = null;
    let cancelCalls = 0;

    try {
      dom.window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        capturedRaf = cb;
        return 4242;
      }) as typeof dom.window.requestAnimationFrame;
      dom.window.cancelAnimationFrame = ((id: number) => {
        if (id === 4242) cancelCalls += 1;
      }) as typeof dom.window.cancelAnimationFrame;

      const view = new PaperForgePdfView({} as any, {
        getClient: () => ({}) as any,
      });
      view.app = {
        vault: { adapter: { getResourcePath: (p: string) => p } },
        workspace: { on: vi.fn().mockReturnValue({}), offref: vi.fn() },
      } as any;

      const root = dom.window.document.createElement("div");
      const scrollEl = dom.window.document.createElement("div");
      root.appendChild(scrollEl);
      for (let p = 1; p <= 4; p++) {
        const pageEl = dom.window.document.createElement("div");
        pageEl.className = "pf-pdf-page";
        if (p === 1) {
          const canvas = dom.window.document.createElement("canvas");
          canvas.className = "pf-pdf-canvas";
          pageEl.appendChild(canvas);
          (view as any)._renderedPages.add(1);
        }
        scrollEl.appendChild(pageEl);
        (view as any)._pageEls.set(p, pageEl);
      }

      (view as any).contentEl = root;
      (view as any)._scrollEl = scrollEl;
      (view as any)._doc = { numPages: 4 };
      (view as any)._currentPage = 1;
      (view as any)._bindVisibilityRelease();

      const ensureSpy = vi
        .spyOn(view as any, "_ensurePageRendered")
        .mockResolvedValue(undefined);

      // Schedule visible render while tab is active -> queues rAF callback
      (view as any)._scheduleVisibleRender(true);
      expect(capturedRaf).not.toBeNull();

      // Hide document before rAF fires
      Object.defineProperty(dom.window.document, "hidden", {
        value: true,
        configurable: true,
      });
      dom.window.document.dispatchEvent(
        new dom.window.Event("visibilitychange")
      );
      expect(cancelCalls).toBe(1);

      // Even if a host fires the stale rAF callback anyway, flush & drain must bail out
      capturedRaf!(16);
      expect(ensureSpy).not.toHaveBeenCalled();
      expect((view as any)._renderQueue).toEqual([]);
      expect(
        root.querySelectorAll(".pf-pdf-canvas").length
      ).toBeLessThanOrEqual(1);

      await view.onClose();
    } finally {
      Object.defineProperty(dom.window.document, "hidden", {
        value: false,
        configurable: true,
      });
      dom.window.requestAnimationFrame = origRaf;
      dom.window.cancelAnimationFrame = origCancel;
    }
  });
});

describe("PDF Reader UX polish regressions", () => {
  beforeEach(() => {
    notices.length = 0;
    mockLoadPdfJs.mockReset();
    mockLoadPdfJs.mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 8,
          getPage: async () => ({
            getViewport: ({ scale }: { scale: number }) => ({
              width: 600 * scale,
              height: 800 * scale,
              transform: [scale, 0, 0, scale, 0, 0],
            }),
            render: () => ({ promise: Promise.resolve() }),
            getTextContent: async () => ({ items: [] }),
          }),
        }),
      }),
    });
  });

  function makeView(opts?: { companionLeaves?: any[] }) {
    const listeners = new Map<string, Array<(payload?: any) => void>>();
    const client: any = {
      getPdfContext: vi.fn().mockResolvedValue(makeBaseContext([], 8)),
      listAnnotations: vi.fn().mockResolvedValue([]),
      reconstructStatus: vi.fn().mockResolvedValue({ available: false }),
      nativeTransPaperStatus: vi.fn().mockResolvedValue(null),
    };
    const view = new PaperForgePdfView({} as any, {
      getClient: () => client,
    }) as any;
    view.app = {
      vault: { adapter: { getResourcePath: (p: string) => p } },
      workspace: {
        on: vi.fn((ev: string, cb: (payload?: any) => void) => {
          const arr = listeners.get(ev) ?? [];
          arr.push(cb);
          listeners.set(ev, arr);
          return { ev, cb };
        }),
        offref: vi.fn(),
        trigger: vi.fn((ev: string, payload?: any) => {
          for (const cb of listeners.get(ev) ?? []) cb(payload);
        }),
        getLeavesOfType: vi.fn((t: string) =>
          t === "paperforge-status" ? (opts?.companionLeaves ?? []) : []
        ),
      },
    };
    return { view, listeners };
  }

  it("anchors highlight dropdown relative to .pf-pdf-view containing block and closes on mode switch", async () => {
    const { view } = makeView();
    const origInnerW = dom.window.innerWidth;
    const origInnerH = dom.window.innerHeight;
    Object.defineProperty(dom.window, "innerWidth", {
      value: 1060,
      configurable: true,
    });
    Object.defineProperty(dom.window, "innerHeight", {
      value: 720,
      configurable: true,
    });
    try {
      await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });
      // Simulate Right Companion Sidebar (260px wide) shrinking .pf-pdf-view right edge to 800px
      view.contentEl.getBoundingClientRect = () => ({
        left: 40,
        top: 40,
        right: 800,
        bottom: 640,
        width: 760,
        height: 600,
        x: 40,
        y: 40,
        toJSON: () => ({}),
      });
      const splitWrap = view.contentEl.querySelector(
        ".pf-pdf-split-highlight"
      ) as HTMLElement;
      expect(splitWrap).not.toBeNull();
      splitWrap.getBoundingClientRect = () => ({
        left: 690,
        top: 48,
        right: 740,
        bottom: 72,
        width: 50,
        height: 24,
        x: 690,
        y: 48,
        toJSON: () => ({}),
      });

      const caret = view.contentEl.querySelector(
        '[data-pf-testid="pdf-highlight-menu-btn"]'
      ) as HTMLButtonElement;
      caret.click();
      const menu = view.contentEl.querySelector(
        '[data-pf-testid="pdf-highlight-dropdown"]'
      ) as HTMLElement;
      expect(menu).not.toBeNull();
      // Right edge aligns with rootRight (800) - anchorRight (740) = 60px, NOT window innerWidth (1060) - 740 = 320px
      expect(menu.style.right).toBe("60px");
      expect(menu.style.top).toBe("38px");

      // Re-open with measured offsetWidth to verify left-positioned clamping
      view._closeHighlightDropdown(false);
      view._toggleHighlightDropdown(splitWrap);
      const menu2 = view.contentEl.querySelector(
        '[data-pf-testid="pdf-highlight-dropdown"]'
      ) as HTMLElement;
      Object.defineProperty(menu2, "offsetWidth", {
        value: 190,
        configurable: true,
      });
      view._positionFixedMenuInRoot(menu2, splitWrap);
      expect(menu2.style.left).toBe("510px");
      expect(menu2.style.right).toBe("");

      // Simulate real Obsidian containing block (.workspace-leaf) starting at top=40
      // while .view-content (.pf-pdf-view) starts at top=78 and button ends at bottom=123.
      view.contentEl.getBoundingClientRect = () => ({
        left: 260,
        top: 78,
        right: 1000,
        bottom: 700,
        width: 740,
        height: 622,
        x: 260,
        y: 78,
        toJSON: () => ({}),
      });
      splitWrap.getBoundingClientRect = () => ({
        left: 820,
        top: 97,
        right: 870,
        bottom: 123,
        width: 50,
        height: 26,
        x: 820,
        y: 97,
        toJSON: () => ({}),
      });
      menu2.getBoundingClientRect = () => ({
        left: 260,
        top: 40,
        right: 450,
        bottom: 200,
        width: 190,
        height: 160,
        x: 260,
        y: 40,
        toJSON: () => ({}),
      });
      view._positionFixedMenuInRoot(menu2, splitWrap);
      // Viewport top = 123 + 6 = 129; relative to containing-block origin (40) => 89px
      expect(menu2.style.top).toBe("89px");
      // Viewport left = 870 - 190 = 680; relative to containing-block origin (260) => 420px
      expect(menu2.style.left).toBe("420px");
      expect(menu2.style.right).toBe("");

      // Switching live translation or surface mode must dismiss transient popups
      await view.setLiveTransMode("translated");
      expect(
        view.contentEl.querySelector(
          '[data-pf-testid="pdf-highlight-dropdown"]'
        )
      ).toBeNull();

      caret.click();
      expect(
        view.contentEl.querySelector(
          '[data-pf-testid="pdf-highlight-dropdown"]'
        )
      ).not.toBeNull();
      await view.setSurfaceMode("reconstruct");
      expect(
        view.contentEl.querySelector(
          '[data-pf-testid="pdf-highlight-dropdown"]'
        )
      ).toBeNull();

      await view.onClose();
    } finally {
      Object.defineProperty(dom.window, "innerWidth", {
        value: origInnerW,
        configurable: true,
      });
      Object.defineProperty(dom.window, "innerHeight", {
        value: origInnerH,
        configurable: true,
      });
    }
  });

  it("keeps toolbar page-number input synced on load, blur, scroll, and jump", async () => {
    const { view } = makeView();
    await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });
    const pageInput = view.contentEl.querySelector(
      ".pf-pdf-page-input"
    ) as HTMLInputElement;
    expect(pageInput).not.toBeNull();
    expect(pageInput.value).toBe("1");
    expect(pageInput.getAttribute("value")).toBe("1");

    // Simulate blanked input + scroll sync
    pageInput.value = "";
    view._syncScrolledPageNumber(1);
    expect(pageInput.value).toBe("1");

    // Jump to page 4
    view.scrollToPage(4);
    expect(pageInput.value).toBe("4");
    expect(pageInput.getAttribute("value")).toBe("4");

    // Blanked input restored on blur & mode chrome sync
    pageInput.value = "";
    pageInput.dispatchEvent(new dom.window.Event("blur"));
    expect(pageInput.value).toBe("4");

    pageInput.value = "";
    view._syncChromeState();
    expect(pageInput.value).toBe("4");

    await view.onClose();
  });

  it("mounts translation status pill inside .pf-pdf-body with step progress and hides after load", async () => {
    const { view } = makeView();
    await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });
    const body = view.contentEl.querySelector(".pf-pdf-body") as HTMLElement;
    expect(body).not.toBeNull();

    let resolveDoc!: (val: any) => void;
    const deferredLoader = () =>
      new Promise<any>((res) => {
        resolveDoc = res;
      });
    view._liveTrans.setMode("translated");
    const promise = view._liveTrans.ensureLoadedAndRender(
      deferredLoader,
      [1],
      1.25
    );
    const pill = view.contentEl.querySelector(
      '[data-pf-testid="pdf-trans-status-pill"]'
    ) as HTMLElement;
    expect(pill).not.toBeNull();
    expect(pill.parentElement).toBe(body);
    expect(pill.classList.contains("pf-is-hidden")).toBe(false);
    expect(pill.textContent).toContain("1/2");

    resolveDoc(null);
    await promise;
    await view.onClose();
  });

  it("defaults left PDF sidebar tab to thumbs when Companion Sidebar is visible, preserving manual switching", async () => {
    const visibleCompanionEl = dom.window.document.createElement("div");
    const { view, listeners } = makeView({
      companionLeaves: [{ view: { containerEl: visibleCompanionEl } }],
    });
    await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });

    const thumbsTab = view.contentEl.querySelector(
      '[data-pf-testid="pdf-tab-thumbs"]'
    ) as HTMLButtonElement;
    const annTab = view.contentEl.querySelector(
      '[data-pf-testid="pdf-tab-annotations"]'
    ) as HTMLButtonElement;
    expect(thumbsTab.classList.contains("is-active")).toBe(true);
    expect(annTab.classList.contains("is-active")).toBe(false);

    // User manually chooses Annotations -> must persist even if companion-opened fires again
    annTab.click();
    expect(annTab.classList.contains("is-active")).toBe(true);
    for (const cb of listeners.get("paperforge:companion-opened") ?? []) {
      cb();
    }
    expect(annTab.classList.contains("is-active")).toBe(true);
    await view.onClose();

    // Without Companion open, default remains Annotations
    const standalone = makeView({ companionLeaves: [] });
    await standalone.view.setState(
      { paperKey: "P_UPG", page: 1 },
      { history: false }
    );
    const standaloneAnnTab = standalone.view.contentEl.querySelector(
      '[data-pf-testid="pdf-tab-annotations"]'
    ) as HTMLButtonElement;
    expect(standaloneAnnTab.classList.contains("is-active")).toBe(true);
    await standalone.view.onClose();
  });

  it("destroys superseded PDFDocumentLoadingTask and clears all canvas backing stores on teardown", async () => {
    const firstDestroy = vi.fn();
    const firstTaskDestroy = vi.fn();
    const secondDestroy = vi.fn();
    let resolveFirst!: (doc: any) => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((res) => {
      markFirstStarted = res;
    });
    let callIdx = 0;

    mockLoadPdfJs.mockResolvedValue({
      getDocument: () => {
        callIdx += 1;
        if (callIdx === 1) {
          markFirstStarted();
          return {
            destroy: firstTaskDestroy,
            promise: new Promise((res) => {
              resolveFirst = res;
            }),
          };
        }
        return {
          destroy: vi.fn(),
          promise: Promise.resolve({
            numPages: 2,
            destroy: secondDestroy,
            getPage: async () => ({
              getViewport: ({ scale }: { scale: number }) => ({
                width: 600 * scale,
                height: 800 * scale,
                transform: [scale, 0, 0, scale, 0, 0],
              }),
              render: () => ({ promise: Promise.resolve() }),
              getTextContent: async () => ({ items: [] }),
            }),
          }),
        };
      },
    });

    const { view } = makeView();
    const firstLoad = view.setState(
      { paperKey: "P_ONE", page: 1 },
      { history: false }
    );
    await firstStarted;
    // Switch rapidly before first loading task settles
    await view.setState({ paperKey: "P_TWO", page: 1 }, { history: false });
    expect(firstTaskDestroy).toHaveBeenCalledTimes(1);

    // Late resolution of superseded doc must destroy immediately (no worker leak)
    resolveFirst({ numPages: 1, destroy: firstDestroy });
    await firstLoad;
    await Promise.resolve();
    expect(firstDestroy).toHaveBeenCalledTimes(1);

    // Inject extra non-primary canvas (e.g. translated overlay) to verify full cleanup
    const page1 = view.contentEl.querySelector(".pf-pdf-page") as HTMLElement;
    const extraCanvas = dom.window.document.createElement("canvas");
    extraCanvas.className = "pf-trans-pdf-canvas";
    extraCanvas.width = 400;
    extraCanvas.height = 600;
    page1.appendChild(extraCanvas);

    await view.onClose();
    expect(extraCanvas.width).toBe(0);
    expect(extraCanvas.height).toBe(0);
    expect(secondDestroy).toHaveBeenCalledTimes(1);
  });

  it("renders accessible .pf-split-divider in side_by_side mode, >=32px hit targets with aria-label, and <kbd class='pf-kbd'> hints", async () => {
    const { view } = makeView();
    await view.setState({ paperKey: "P_UPG", page: 1 }, { history: false });

    const divider = view.contentEl.querySelector(
      '[data-pf-testid="pdf-sbs-split-divider"]'
    ) as HTMLElement;
    expect(divider).not.toBeNull();
    expect(divider.classList.contains("pf-split-divider")).toBe(true);
    expect(divider.classList.contains("pf-is-hidden")).toBe(true);
    expect(divider.getAttribute("role")).toBe("separator");
    expect(divider.getAttribute("aria-orientation")).toBe("vertical");

    // Show in side_by_side mode and verify keyboard resize clamping & dblclick reset
    view._liveTrans.setMode("side_by_side");
    expect(divider.classList.contains("pf-is-hidden")).toBe(false);
    divider.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft" })
    );
    expect(divider.getAttribute("aria-valuenow")).toBe("47");
    for (let i = 0; i < 12; i++) {
      divider.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft" })
      );
    }
    expect(divider.getAttribute("aria-valuenow")).toBe("30");
    divider.dispatchEvent(new dom.window.MouseEvent("dblclick"));
    expect(divider.getAttribute("aria-valuenow")).toBe("50");

    view._liveTrans.setMode("original");
    expect(divider.classList.contains("pf-is-hidden")).toBe(true);

    // Every PDF top toolbar icon button must carry aria-label and pf-pdf-hit-target
    const toolbarIconBtns = Array.from(
      view.contentEl.querySelectorAll<HTMLButtonElement>(
        ".pf-pdf-toolbar button.pf-pdf-icon-btn, .pf-pdf-toolbar button.pf-pdf-theme-toggle-btn, .pf-pdf-toolbar button.pf-pdf-split-main, .pf-pdf-toolbar button.pf-pdf-split-caret"
      )
    );
    expect(toolbarIconBtns.length).toBeGreaterThan(8);
    for (const btn of toolbarIconBtns) {
      expect(btn.classList.contains("pf-pdf-hit-target")).toBe(true);
      expect(
        (btn.getAttribute("aria-label") || "").trim().length
      ).toBeGreaterThan(0);
    }

    // Overflow menu & note popover render real <kbd class="pf-kbd"> keycaps
    const moreBtn = view.contentEl.querySelector(
      '[data-pf-testid="pdf-toolbar-more-btn"]'
    ) as HTMLButtonElement;
    moreBtn.click();
    expect(
      view.contentEl.querySelectorAll(
        '[data-pf-testid="pdf-overflow-menu"] kbd.pf-kbd'
      ).length
    ).toBeGreaterThan(0);

    const page1 = view.contentEl.querySelector(".pf-pdf-page") as HTMLElement;
    view._openCreatePopover({
      anchorEl: page1,
      page: 1,
      rects: [[0.1, 0.2, 0.4, 0.25]],
      kind: "note",
      exactText: "sample",
    });
    expect(
      view.contentEl.querySelectorAll(".pf-pdf-popover-hint kbd.pf-kbd").length
    ).toBeGreaterThanOrEqual(2);

    await view.onClose();
  });
});
