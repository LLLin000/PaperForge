// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const noticeMessages: string[] = [];

vi.mock("obsidian", () => {
  class Component {
    load() {}
    unload() {}
  }
  class ItemView extends Component {
    app: any;
    leaf: any;
    contentEl = document.createElement("div");
    containerEl = document.createElement("div");
    constructor(leaf: any) {
      super();
      this.leaf = leaf;
      this.app = leaf?.app ?? {};
      this.containerEl.appendChild(this.contentEl);
    }
    async setState() {}
  }
  class Menu {
    addItem() {
      return this;
    }
    addSeparator() {
      return this;
    }
    showAtMouseEvent() {}
  }
  return {
    App: class {},
    Component,
    ItemView,
    Menu,
    MarkdownRenderer: {
      render: vi.fn(),
    },
    Platform: { resourcePathPrefix: "app://local/" },
    TFile: class {},
    WorkspaceLeaf: class {},
    Notice: class {
      constructor(msg: unknown) {
        noticeMessages.push(typeof msg === "string" ? msg : "[fragment]");
      }
      hide() {}
    },
    setIcon: vi.fn(),
    loadPdfJs: vi.fn(),
  };
});

import { setLanguagePreference } from "../src/i18n";
import { LAYER_PRIORITY, LayerStack } from "../src/uikit/layer-stack";
import { formatPdfShortcutLabel } from "../src/views/pdf-keymap";
import {
  DEFAULT_PDF_OPS,
  applyOklabDarkModeToCanvas,
  applyOklabDarkModeToImageData,
  extractPageImagePreserveRects,
  resolveProtectedPixelRects,
} from "../src/views/pdf-dark-mode";
import {
  PdfLiveTranslationController,
  buildTransConfirmModel,
  type TransPdfDocumentLike,
} from "../src/views/pdf-live-translation";
import { ReconstructReaderController } from "../src/views/reconstruct-reader";
import { PaperForgePdfView } from "../src/views/pdf-annotator";

function polyfillObsidianDom(): void {
  const proto = HTMLElement.prototype as any;
  if (!proto.createDiv) {
    proto.createDiv = function (opts?: any) {
      return this.createEl("div", opts);
    };
  }
  if (!proto.createEl) {
    proto.createEl = function (tag: string, opts?: any) {
      const el = (this.ownerDocument || document).createElement(tag);
      if (typeof opts === "string") {
        el.className = opts;
      } else if (opts && typeof opts === "object") {
        if (opts.cls) {
          el.className = Array.isArray(opts.cls)
            ? opts.cls.join(" ")
            : String(opts.cls);
        }
        if (opts.text !== undefined) el.textContent = String(opts.text);
        if (opts.type) (el as any).type = opts.type;
        if (opts.value !== undefined) (el as any).value = opts.value;
        if (opts.placeholder) (el as any).placeholder = opts.placeholder;
        if (opts.attr && typeof opts.attr === "object") {
          for (const [k, v] of Object.entries(opts.attr)) {
            if (v !== undefined && v !== null) el.setAttribute(k, String(v));
          }
        }
      }
      this.appendChild(el);
      return el;
    };
  }
  if (!proto.empty) {
    proto.empty = function () {
      this.textContent = "";
    };
  }
  if (!proto.addClass) {
    proto.addClass = function (...cls: string[]) {
      for (const c of cls) {
        for (const tok of String(c).split(/\s+/).filter(Boolean)) {
          this.classList.add(tok);
        }
      }
      return this;
    };
  }
  if (!proto.removeClass) {
    proto.removeClass = function (...cls: string[]) {
      for (const c of cls) {
        for (const tok of String(c).split(/\s+/).filter(Boolean)) {
          this.classList.remove(tok);
        }
      }
      return this;
    };
  }
  if (!proto.toggleClass) {
    proto.toggleClass = function (cls: string, force?: boolean) {
      for (const tok of String(cls).split(/\s+/).filter(Boolean)) {
        this.classList.toggle(tok, force);
      }
      return this;
    };
  }
  if (!proto.setText) {
    proto.setText = function (text: string) {
      this.textContent = text;
      return this;
    };
  }
}

function makeFakeTransDoc(
  numPages = 3,
  renderSpy?: ReturnType<typeof vi.fn>
): TransPdfDocumentLike {
  return {
    numPages,
    getPage: vi.fn(async (pageNum: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: Math.round(595 * scale),
        height: Math.round(842 * scale),
        transform: [scale, 0, 0, -scale, 0, Math.round(842 * scale)],
      }),
      render: (opts: any) => {
        renderSpy?.(pageNum, opts.viewport.width, opts.viewport.height);
        return { promise: Promise.resolve() };
      },
      getTextContent: vi.fn(async () => ({ items: [] })),
      getOperatorList: vi.fn(async () => ({ fnArray: [], argsArray: [] })),
    })),
    destroy: vi.fn(),
  };
}

function makePdfView(clientOverrides: Record<string, any> = {}) {
  const layerStack = new LayerStack();
  const client: Record<string, any> = {
    getPdfContext: vi.fn(async () => ({
      paper_id: "P_SPEC3",
      title: "Spec 3 Closed Loop Paper",
      page_count: 3,
      pdf_abs_path: "/tmp/p_spec3.pdf",
      annotations: [],
    })),
    listAnnotations: vi.fn(async () => []),
    reconstructStatus: vi.fn(async () => ({ available: true })),
    reconstructRender: vi.fn(async () => ({
      html: "<html><body><p>Reflowable body</p></body></html>",
      has_translation: true,
    })),
    nativeTransPaperStatus: vi.fn(async () => ({
      status: "done",
      paper_key: "P_SPEC3",
      target_lang: "zh",
      has_trans_bin: true,
      has_api_key: true,
    })),
    nativeTransStart: vi.fn(async () => ({
      job_id: "job-1",
      status: "queued" as const,
      paper_key: "P_SPEC3",
      target_lang: "zh",
    })),
    ...clientOverrides,
  };
  const app = {
    vault: {
      adapter: {
        getResourcePath: (p: string) => `app://local/${p}`,
        readBinary: vi.fn(),
      },
    },
    workspace: {
      on: vi.fn(() => ({})),
      offref: vi.fn(),
      trigger: vi.fn(),
      getLeavesOfType: vi.fn(() => []),
    },
  };
  const leaf = { app, updateHeader: vi.fn() };
  const plugin: any = {
    app,
    layerStack,
    settings: { trans_target_lang: "zh" },
    getClient: () => client,
    saveSettings: vi.fn(async () => {}),
  };
  const view = new PaperForgePdfView(leaf as any, plugin);
  document.body.appendChild(view.containerEl);
  return { view, client, layerStack, plugin };
}

beforeEach(() => {
  polyfillObsidianDom();
  noticeMessages.length = 0;
  document.body.innerHTML = "";
  setLanguagePreference("zh");
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("GAP-PDF-01: Async scroll echo prevention in _sRat", () => {
  it("blocks async echo scroll from target pane (preventing ping-pong & Shift+Wheel vertical jitter) while allowing real user opposite-pane scroll", async () => {
    const root = document.createElement("div");
    const srcScroll = document.createElement("div");
    const sbsHost = document.createElement("div");
    document.body.append(root, srcScroll, sbsHost);

    Object.defineProperty(srcScroll, "scrollHeight", {
      value: 2000,
      configurable: true,
    });
    Object.defineProperty(srcScroll, "clientHeight", {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(srcScroll, "scrollWidth", {
      value: 1200,
      configurable: true,
    });
    Object.defineProperty(srcScroll, "clientWidth", {
      value: 600,
      configurable: true,
    });

    const onScrollPage = vi.fn();
    const ctrl = new PdfLiveTranslationController({
      initialMode: "side_by_side",
      onScrollPage,
    });
    ctrl.setPaper("P_ECHO", "zh");
    ctrl.registerDocument("P_ECHO", "zh", "ram://P_ECHO/zh", makeFakeTransDoc(3));
    ctrl.attachContainers(root, new Map(), sbsHost, srcScroll);
    ctrl.setMode("side_by_side", { notify: false });

    const sbsScroll = sbsHost.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-trans-sbs-scroll"]'
    )!;
    expect(sbsScroll).not.toBeNull();
    Object.defineProperty(sbsScroll, "scrollHeight", {
      value: 3000,
      configurable: true,
    });
    Object.defineProperty(sbsScroll, "clientHeight", {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(sbsScroll, "scrollWidth", {
      value: 1200,
      configurable: true,
    });
    Object.defineProperty(sbsScroll, "clientWidth", {
      value: 600,
      configurable: true,
    });

    // 1. User scrolls left pane (50% vertical + horizontal Shift+Wheel)
    srcScroll.scrollTop = 500;
    srcScroll.scrollLeft = 240;
    srcScroll.dispatchEvent(new Event("scroll"));
    expect(sbsScroll.scrollTop).toBe(1000);
    expect(sbsScroll.scrollLeft).toBe(240);
    expect(onScrollPage).toHaveBeenCalledTimes(1);

    // 2. Browser fires async echo scroll on right pane at the exact programmatic coordinates
    sbsScroll.dispatchEvent(new Event("scroll"));
    // Echo MUST be ignored — no ping-pong write back to srcScroll or duplicate onScrollPage
    expect(onScrollPage).toHaveBeenCalledTimes(1);
    expect(srcScroll.scrollTop).toBe(500);
    expect(srcScroll.scrollLeft).toBe(240);

    // 3. Genuine user scroll on right pane (moves away from programmatic target) DOES sync back
    sbsScroll.scrollTop = 1600; // 80%
    sbsScroll.dispatchEvent(new Event("scroll"));
    expect(srcScroll.scrollTop).toBe(800);
    expect(onScrollPage).toHaveBeenCalledTimes(2);

    ctrl.destroy();
  });
});

describe("GAP-PDF-02: Independent right-pane SBS zoom burst pivot", () => {
  it("computes right stage transformOrigin from right pane own page/viewport geometry instead of left stage pixel coordinates", () => {
    const root = document.createElement("div");
    const srcScroll = document.createElement("div");
    const sbsHost = document.createElement("div");
    document.body.append(root, srcScroll, sbsHost);

    const ctrl = new PdfLiveTranslationController({
      initialMode: "side_by_side",
    });
    ctrl.setPaper("P_PIVOT", "zh");
    ctrl.registerDocument("P_PIVOT", "zh", "ram://P_PIVOT/zh", makeFakeTransDoc(3));
    ctrl.attachContainers(root, new Map(), sbsHost, srcScroll);
    ctrl.setMode("side_by_side", { notify: false });

    const sbsScroll = sbsHost.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-trans-sbs-scroll"]'
    )!;
    const sbsStage = sbsHost.querySelector<HTMLElement>(
      ".pf-trans-sbs-stage"
    )!;
    const p2Wrap = ctrl.getSideBySidePageEl(2)!;
    expect(p2Wrap).not.toBeNull();

    // Right stage has different vertical layout (page 2 starts at y=1400, height=1000)
    vi.spyOn(sbsStage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 700,
      height: 3600,
      right: 700,
      bottom: 3600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(p2Wrap, "getBoundingClientRect").mockReturnValue({
      left: 50,
      top: 1400,
      width: 600,
      height: 1000,
      right: 650,
      bottom: 2400,
      x: 50,
      y: 1400,
      toJSON: () => ({}),
    });
    Object.defineProperty(sbsScroll, "clientWidth", {
      value: 700,
      configurable: true,
    });
    Object.defineProperty(sbsScroll, "clientHeight", {
      value: 800,
      configurable: true,
    });

    // Even if left stage pixel y was 500, right stage pivots at right page 2's 50% (50+300=350, 1400+500=1900)
    ctrl.previewSbsScale(1.25, {
      x: 100,
      y: 500,
      pageNumber: 2,
      pageRelX: 0.5,
      pageRelY: 0.5,
      relViewportX: 0.5,
      relViewportY: 0.5,
    });
    expect(sbsStage.classList.contains("is-zoom-burst")).toBe(true);
    expect(sbsStage.style.transformOrigin).toBe("350px 1900px");

    ctrl.previewSbsScale(1);
    expect(sbsStage.classList.contains("is-zoom-burst")).toBe(false);
    expect(sbsStage.style.transformOrigin).toBe("");
    ctrl.destroy();
  });
});

describe("GAP-PDF-03: _wheelContentHandler scope guard", () => {
  it("never calls preventDefault on Ctrl+Wheel over toolbar, sidebar, lightbox, or in reconstruct mode, while handling PDF surface", () => {
    const { view } = makePdfView();
    (view as any)._ctx = { paper_id: "P_SPEC3", title: "Spec 3", page_count: 2 };
    (view as any)._doc = makeFakeTransDoc(2);
    (view as any)._buildChrome();

    const toolbar = view.contentEl.querySelector<HTMLElement>(".pf-pdf-toolbar")!;
    const sidebar = view.contentEl.querySelector<HTMLElement>(".pf-pdf-sidebar")!;
    const scrollEl = (view as any)._scrollEl as HTMLElement;

    // 1. Ctrl+Wheel over toolbar -> NOT swallowed
    const tbWheel = new WheelEvent("wheel", {
      deltaY: -100,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    toolbar.dispatchEvent(tbWheel);
    expect(tbWheel.defaultPrevented).toBe(false);

    // 2. Ctrl+Wheel over sidebar -> NOT swallowed
    const sbWheel = new WheelEvent("wheel", {
      deltaY: -100,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    sidebar.dispatchEvent(sbWheel);
    expect(sbWheel.defaultPrevented).toBe(false);

    // 3. Ctrl+Wheel in reconstruct mode -> NOT swallowed
    (view as any)._surfaceMode = "reconstruct";
    const reconWheel = new WheelEvent("wheel", {
      deltaY: -100,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    scrollEl.dispatchEvent(reconWheel);
    expect(reconWheel.defaultPrevented).toBe(false);

    // 4. Ctrl+Wheel while visual lightbox is open -> NOT swallowed
    (view as any)._surfaceMode = "pdf";
    (view as any)._openVisualLightbox("Diagram", (host: HTMLElement) => {
      host.textContent = "img";
    });
    const lbWheel = new WheelEvent("wheel", {
      deltaY: -100,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    scrollEl.dispatchEvent(lbWheel);
    expect(lbWheel.defaultPrevented).toBe(false);
    (view as any)._closeVisualLightbox(false);

    // 5. Ctrl+Wheel inside visible PDF scroll surface -> IS handled
    const pdfWheel = new WheelEvent("wheel", {
      deltaY: -100,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    scrollEl.dispatchEvent(pdfWheel);
    expect(pdfWheel.defaultPrevented).toBe(true);
  });
});

describe("GAP-PDF-04: setScale short-circuit race prevention", () => {
  it("syncPageRender does not poison target _scale so setScale still renders other visible pages", async () => {
    const root = document.createElement("div");
    const page1 = document.createElement("div");
    const page2 = document.createElement("div");
    root.append(page1, page2);
    document.body.appendChild(root);

    const renderedPages: Array<{ page: number; width: number }> = [];
    const renderSpy = vi.fn((p: number, w: number) => {
      renderedPages.push({ page: p, width: w });
    });
    const ctrl = new PdfLiveTranslationController({ initialMode: "translated" });
    ctrl.setPaper("P_SCALE", "zh");
    ctrl.registerDocument(
      "P_SCALE",
      "zh",
      "ram://P_SCALE/zh",
      makeFakeTransDoc(2, renderSpy)
    );
    ctrl.attachContainers(
      root,
      new Map([
        [1, page1],
        [2, page2],
      ]),
      null,
      null
    );

    // syncPageRender renders page 1 at 1.6x first
    ctrl.syncPageRender(1, 1.6);
    await new Promise((r) => setTimeout(r, 20));
    expect(page1.querySelector(".pf-trans-pdf-canvas")).not.toBeNull();
    expect(page2.querySelector(".pf-trans-pdf-canvas")).toBeNull();

    // setScale(1.6, [1, 2]) MUST NOT short-circuit and MUST render page 2!
    ctrl.setScale(1.6, [1, 2]);
    await new Promise((r) => setTimeout(r, 30));
    expect(page2.querySelector(".pf-trans-pdf-canvas")).not.toBeNull();

    ctrl.destroy();
  });
});

describe("GAP-PDF-05 / 06 / 07: <=520px search overlay, sticky more btn, zoom reset & retrans responsive class", () => {
  it("opens .is-search-open on Ctrl+F & overflow Search PDF, closes on Esc/blur, pins sticky more btn as direct toolbar child, adds zoom reset in overflow, and tags retrans btn secondary", () => {
    const { view, layerStack } = makePdfView();
    (view as any)._ctx = { paper_id: "P_SPEC3", title: "Spec 3", page_count: 2 };
    (view as any)._doc = makeFakeTransDoc(2);
    (view as any)._scale = 1.5;
    (view as any)._buildChrome();

    const toolbar = view.contentEl.querySelector<HTMLElement>(".pf-pdf-toolbar")!;
    const rightGroup = toolbar.querySelector<HTMLElement>(".pf-pdf-toolbar-right")!;
    const searchWrap = toolbar.querySelector<HTMLElement>(".pf-pdf-search-wrap")!;
    const searchInput = toolbar.querySelector<HTMLInputElement>(
      '[data-pf-testid="pdf-search-input"]'
    )!;
    const moreBtn = toolbar.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-toolbar-more-btn"]'
    )!;
    const retransBtn = toolbar.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-retranslate-btn"]'
    )!;

    // GAP-PDF-06: _toolbarMoreBtn is a direct child of .pf-pdf-toolbar (NOT inside rightGroup) with .pf-pdf-toolbar-more
    expect(moreBtn.parentElement).toBe(toolbar);
    expect(rightGroup.contains(moreBtn)).toBe(false);
    expect(moreBtn.classList.contains("pf-pdf-toolbar-more")).toBe(true);

    // GAP-PDF-07: _retransBtn has responsive priority class pf-pdf-tb-secondary
    expect(retransBtn.classList.contains("pf-pdf-tb-secondary")).toBe(true);

    // GAP-PDF-05 + 07: Overflow menu has Zoom Reset 100% AND Search PDF opens narrow search overlay
    moreBtn.click();
    const zoomResetItem = view.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-overflow-zoom-reset"]'
    );
    expect(zoomResetItem).not.toBeNull();
    zoomResetItem!.click();
    expect((view as any)._scale).toBeCloseTo(1.0, 2);

    // Re-open overflow menu and click Search PDF -> toggles .is-search-open & focuses input
    moreBtn.click();
    const searchMenuItem = view.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-overflow-search"]'
    )!;
    searchMenuItem.click();
    expect(toolbar.classList.contains("is-search-open")).toBe(true);
    expect(searchWrap.classList.contains("is-search-open")).toBe(true);
    expect(document.activeElement).toBe(searchInput);

    // Pressing Escape via LayerStack closes .is-search-open cleanly
    const handled = layerStack.handleKeyDown(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    );
    expect(handled).toBe(true);
    expect(toolbar.classList.contains("is-search-open")).toBe(false);
    expect(searchWrap.classList.contains("is-search-open")).toBe(false);

    // Ctrl+F re-opens .is-search-open, and blurring empty search input closes it cleanly
    (view as any)._bindKeyboardShortcuts();
    view.contentEl.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "f",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
    expect(toolbar.classList.contains("is-search-open")).toBe(true);
    searchInput.dispatchEvent(new FocusEvent("blur"));
    expect(toolbar.classList.contains("is-search-open")).toBe(false);
    expect(searchWrap.classList.contains("is-search-open")).toBe(false);
  });
});

describe("GAP-PDF-08: _teardownDocument complete symmetric cleanup", () => {
  it("clears _zoomBurstAnchor, _resizeFitTimer, _clearTocJumpFlash, _txPoll/trans-bar, handPan, wheel, altReveal, and detaches _liveTrans", () => {
    const { view, layerStack } = makePdfView();
    (view as any)._ctx = { paper_id: "P_SPEC3", title: "Spec 3", page_count: 2 };
    (view as any)._doc = { numPages: 2, destroy: vi.fn() };
    (view as any)._buildChrome();

    const handPanSpy = vi.fn();
    const altCleanupSpy = vi.fn();
    const cancelRendersSpy = vi.spyOn(
      (view as any)._liveTrans,
      "cancelActiveRenders"
    );
    const attachSpy = vi.spyOn((view as any)._liveTrans, "attachContainers");
    const removeWheelSpy = vi.spyOn(view.contentEl, "removeEventListener");

    (view as any)._zoomBurstAnchor = { pageEl: document.createElement("div") };
    (view as any)._resizeFitTimer = setTimeout(() => {}, 5000);
    (view as any)._handPanCleanup = handPanSpy;
    (view as any)._altRevealCleanup = altCleanupSpy;
    (view as any)._tx.t = setTimeout(() => {}, 5000);
    layerStack.register(`${(view as any)._layerPrefix}:trans-bar`, () => {}, {
      priority: LAYER_PRIORITY.inline,
    });

    (view as any)._teardownDocument();

    expect((view as any)._zoomBurstAnchor).toBeNull();
    expect((view as any)._resizeFitTimer).toBeNull();
    expect((view as any)._tx.t).toBeNull();
    expect(layerStack.topId()).toBeNull();
    expect(handPanSpy).toHaveBeenCalledTimes(1);
    expect(altCleanupSpy).toHaveBeenCalledTimes(1);
    expect((view as any)._wheelContentHandler).toBeNull();
    expect(
      removeWheelSpy.mock.calls.some(([evName]) => evName === "wheel")
    ).toBe(true);
    expect(cancelRendersSpy).toHaveBeenCalledTimes(1);
    expect(attachSpy).toHaveBeenCalledWith(null, expect.any(Map), null, null);
  });
});

describe("GAP-PDF-09 / 10 / 11 / 12 / 17: Reconstruct warm highlight clear, LayerStack priorities, modal Esc yield, iframe shortcuts & ERP error recovery", () => {
  it("clears deleted highlights on warm iframe reuse even when initialHighlights is empty (GAP-PDF-09)", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const ctrl = new ReconstructReaderController();
    const client = {
      reconstructRender: vi.fn(async () => ({
        html: "<html><body><p>Body</p></body></html>",
        has_translation: true,
      })),
    };

    await ctrl.mount(host, "P_HL", {
      client,
      initialHighlights: [{ id: "hl-1", quote: "hello", color: "yellow" }],
    });
    const iframe = ctrl.getIframe()!;
    const posted: any[] = [];
    Object.defineProperty(iframe, "contentWindow", {
      value: { postMessage: (msg: any) => posted.push(msg) },
      configurable: true,
    });

    ctrl.suspend();
    posted.length = 0;

    // Resume warm iframe after deleting the last highlight in PDF mode -> MUST post empty array!
    await ctrl.mount(host, "P_HL", {
      client,
      initialHighlights: [],
    });
    expect(client.reconstructRender).toHaveBeenCalledTimes(1);
    expect(posted).toContainEqual({
      type: "pf:apply-highlights",
      highlights: [],
    });

    ctrl.unmount();
  });

  it("registers reconstruct lightbox at LAYER_PRIORITY.lightbox (40), yields Escape to foreground Obsidian .modal-container, and localizes fallback alt (GAP-PDF-10, 11, 19)", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const layerStack = new LayerStack();
    const ctrl = new ReconstructReaderController();
    await ctrl.mount(host, "P_LB", {
      client: {
        reconstructRender: vi.fn(async () => ({
          html: "<html><body><p>Body</p></body></html>",
          has_translation: true,
        })),
      },
      layerStack,
      isZh: true,
    });

    // Register a lower-priority popover first, then open lightbox -> lightbox must sit on top (40 > 20)
    const popoverDismiss = vi.fn();
    layerStack.register("other:popover", popoverDismiss, {
      priority: LAYER_PRIORITY.popover,
    });
    ctrl.openLightbox("app://local/fig1.png", "");
    expect(ctrl.isLightboxOpen()).toBe(true);
    expect(layerStack.topId()).toContain(":lightbox");

    // GAP-PDF-19: empty caption localizes alt in ZH
    const lbImg = host.querySelector<HTMLImageElement>(
      '[data-pf-testid="reconstruct-lightbox-img"]'
    )!;
    expect(lbImg.alt).toBe("图表");

    // GAP-PDF-11: When a foreground Obsidian `.modal-container` is visible, Escape MUST NOT hijack & close lightbox
    const modal = document.createElement("div");
    modal.className = "modal-container";
    document.body.appendChild(modal);

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    );
    const handledWhileModal = layerStack.handleKeyDown(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    );
    expect(handledWhileModal).toBe(false);
    expect(ctrl.isLightboxOpen()).toBe(true);

    // Once modal closes, LayerStack dismisses lightbox first (priority 40), keeping lower popover (20) intact
    modal.remove();
    const handledAfterModal = layerStack.handleKeyDown(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    );
    expect(handledAfterModal).toBe(true);
    expect(ctrl.isLightboxOpen()).toBe(false);
    expect(popoverDismiss).not.toHaveBeenCalled();

    ctrl.unmount();
  });

  it("forwards D / Ctrl+Z / T from reconstruct iframe to host while guarding inputs & IME (GAP-PDF-12)", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const actions: string[] = [];
    const ctrl = new ReconstructReaderController();
    await ctrl.mount(host, "P_KEYS", {
      client: {
        reconstructRender: vi.fn(async () => ({
          html: "<html><body><p>Body</p></body></html>",
          has_translation: true,
        })),
      },
      onHostShortcut: (a) => actions.push(a),
    });

    const iframe = ctrl.getIframe()!;
    const idoc = document.implementation.createHTMLDocument("iframe");
    Object.defineProperty(iframe, "contentDocument", {
      value: idoc,
      configurable: true,
    });
    iframe.dispatchEvent(new Event("load"));

    // Forward D, Ctrl+Z, T
    idoc.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "d", bubbles: true, cancelable: true })
    );
    idoc.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "z",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
    idoc.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "t", bubbles: true, cancelable: true })
    );
    expect(actions).toEqual(["cycle_theme", "undo", "toggle_sidebar"]);

    // Ignore IME composition & typing in input
    const input = idoc.createElement("input");
    idoc.body.appendChild(input);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "d", bubbles: true, cancelable: true })
    );
    idoc.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "t",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      })
    );
    expect(actions).toEqual(["cycle_theme", "undo", "toggle_sidebar"]);

    ctrl.unmount();
  });

  it("recovers cleanly with Retry and Back to PDF on reconstructRender throw or empty HTML (GAP-PDF-17)", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    let attempt = 0;
    const onBackToPdf = vi.fn();
    const client = {
      reconstructRender: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("backend timeout");
        return {
          html: "<html><body><p>Recovered!</p></body></html>",
          has_translation: false,
        };
      }),
    };

    const ctrl = new ReconstructReaderController();
    const first = await ctrl.mount(host, "P_ERR", {
      client,
      onBackToPdf,
    });
    expect(first).toBeNull();
    const errBox = host.querySelector('[data-pf-testid="reconstruct-error-state"]');
    expect(errBox).not.toBeNull();
    expect(errBox!.textContent).toContain("backend timeout");

    // Back to PDF button works
    const backBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="reconstruct-back-to-pdf-btn"]'
    )!;
    expect(backBtn).not.toBeNull();
    backBtn.click();
    expect(onBackToPdf).toHaveBeenCalledTimes(1);

    // Retry button recovers cleanly into live iframe
    const retryBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="reconstruct-retry-btn"]'
    )!;
    expect(retryBtn).not.toBeNull();
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(ctrl.isMounted()).toBe(true);
    expect(
      host.querySelector('[data-pf-testid="reconstruct-reader-iframe"]')
    ).not.toBeNull();

    ctrl.unmount();
  });
});

describe("GAP-PDF-13 & GAP-PDF-19: PDF Visual Lightbox zoom parity, sidebar Figures lightbox + localized labels", () => {
  it("supports zoom 0.5x-3x + 1x<->2x click, proper Close (Esc) label, LAYER_PRIORITY.lightbox, localized 图/表, and opening lightbox from Figures tab with Jump to page", () => {
    const { view, layerStack } = makePdfView();
    (view as any)._ctx = { paper_id: "P_FIG", title: "Fig Paper", page_count: 4 };
    (view as any)._doc = { numPages: 4 };
    (view as any)._buildChrome();

    const scrollSpy = vi.spyOn(view, "scrollToPage").mockImplementation(() => {});
    (view as any)._boardObjects = [
      {
        id: "fig-1",
        kind: "figure",
        page: 3,
        caption: "Figure 1. Dose response",
        imagePath: "assets/fig1.png",
      },
      {
        id: "tab-1",
        kind: "table",
        page: 4,
        caption: "Table 1. Baseline",
      },
    ];

    setLanguagePreference("zh");
    const figHost = document.createElement("div");
    (view as any)._renderFiguresTab(figHost);
    const kindBadges = Array.from(
      figHost.querySelectorAll<HTMLElement>(".pf-pdf-toc-obj-kind")
    ).map((el) => el.textContent);
    expect(kindBadges).toEqual(["图", "表"]);

    // Click figure thumbnail -> opens upgraded PDF visual lightbox
    const thumb = figHost.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-figure-thumb"]'
    )!;
    thumb.click();

    const lb = view.contentEl.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-visual-lightbox"]'
    )!;
    expect(lb).not.toBeNull();
    expect(lb.classList.contains("is-darkroom")).toBe(true);

    // Close button label must be Close (Esc) / 关闭 (Esc), NEVER Cancel / 取消
    const closeBtn = lb.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-lightbox-close-btn"]'
    )!;
    expect(closeBtn.getAttribute("aria-label")).toContain("关闭");
    expect(closeBtn.getAttribute("aria-label")).not.toBe("取消");

    // Lightbox is registered at LAYER_PRIORITY.lightbox (above popover)
    const lowerPopover = vi.fn();
    layerStack.register("test:popover", lowerPopover, {
      priority: LAYER_PRIORITY.popover,
    });
    expect(layerStack.topId()).toBe(`${(view as any)._layerPrefix}:lightbox`);

    // Zoom controls (100% -> 125% -> 100%) + click image toggles 1x <-> 2x
    const zoomIn = lb.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-lightbox-zoom-in"]'
    )!;
    const zoomOut = lb.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-lightbox-zoom-out"]'
    )!;
    const zoomLabel = lb.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-lightbox-zoom-label"]'
    )!;
    const img = lb.querySelector<HTMLImageElement>(
      '[data-pf-testid="pdf-lightbox-img"]'
    )!;
    zoomIn.click();
    expect(zoomLabel.textContent).toBe("125%");
    zoomOut.click();
    expect(zoomLabel.textContent).toBe("100%");
    img.click();
    expect(zoomLabel.textContent).toBe("200%");
    img.click();
    expect(zoomLabel.textContent).toBe("100%");

    // Jump to page button closes lightbox and scrolls to page 3
    const jumpBtn = lb.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-lightbox-jump-page"]'
    )!;
    expect(jumpBtn).not.toBeNull();
    jumpBtn.click();
    expect(scrollSpy).toHaveBeenCalledWith(3);
    expect(
      view.contentEl.querySelector('[data-pf-testid="pdf-visual-lightbox"]')
    ).toBeNull();

    // Switching language to EN updates Figures tab dynamically
    setLanguagePreference("en");
    const figHostEn = document.createElement("div");
    (view as any)._renderFiguresTab(figHostEn);
    const kindBadgesEn = Array.from(
      figHostEn.querySelectorAll<HTMLElement>(".pf-pdf-toc-obj-kind")
    ).map((el) => el.textContent);
    expect(kindBadgesEn).toEqual(["Fig", "Table"]);
  });
});

describe("GAP-PDF-15 & GAP-PDF-16: Dark mode async race, stencil mask / white chart XObjects, popout Document isolation, and zero translated canvas flash", () => {
  it("excludes paintImageMaskXObject (opcode 83) in extractPageImagePreserveRects and rejects monochrome stencil / white-background charts in resolveProtectedPixelRects", async () => {
    const fakePage = {
      getViewport: () => ({
        width: 600,
        height: 800,
        transform: [1, 0, 0, -1, 0, 800],
      }),
      getOperatorList: async () => ({
        fnArray: [
          DEFAULT_PDF_OPS.save,
          DEFAULT_PDF_OPS.transform,
          DEFAULT_PDF_OPS.paintImageMaskXObject,
          DEFAULT_PDF_OPS.restore,
        ],
        argsArray: [null, [200, 0, 0, 150, 100, 200], ["mask_0"], null],
      }),
    };
    const rects = await extractPageImagePreserveRects(fakePage);
    expect(rects).toHaveLength(0);

    // 100x100 white page with:
    // - monochrome black-on-white stencil mask at [0.1..0.4, 0.1..0.4]
    // - white-background line chart (mostly white + thin blue axis) at [0.5..0.9, 0.1..0.4]
    // - true H&E histology photo at [0.1..0.4, 0.5..0.9]
    const w = 100;
    const h = 100;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = 255;
      data[i * 4 + 1] = 255;
      data[i * 4 + 2] = 255;
      data[i * 4 + 3] = 255;
    }
    // Monochrome stencil: alternating black & white vertical stripes (50% black, 50% white, 0% vivid/mid)
    for (let y = 10; y < 40; y++) {
      for (let x = 10; x < 40; x++) {
        if (x % 2 === 0) {
          const o = (y * w + x) * 4;
          data[o] = 0;
          data[o + 1] = 0;
          data[o + 2] = 0;
        }
      }
    }
    // White-background chart: 95% white, 1 thin blue horizontal line
    for (let x = 50; x < 90; x++) {
      const o = (25 * w + x) * 4;
      data[o] = 20;
      data[o + 1] = 90;
      data[o + 2] = 220;
    }
    // H&E histology photo: vivid pink stain
    for (let y = 50; y < 90; y++) {
      for (let x = 10; x < 40; x++) {
        const o = (y * w + x) * 4;
        data[o] = 212;
        data[o + 1] = 98;
        data[o + 2] = 165;
      }
    }

    const protectedRects = resolveProtectedPixelRects(data, w, h, [
      [0.1, 0.1, 0.4, 0.4], // stencil mask -> MUST be rejected (invert cleanly!)
      [0.5, 0.1, 0.9, 0.4], // white-bg chart -> MUST be rejected (invert cleanly!)
      [0.1, 0.5, 0.4, 0.9], // H&E photo -> MUST be protected!
    ]);
    expect(protectedRects).toEqual([{ x0: 10, y0: 50, x1: 40, y1: 90 }]);

    // After Oklab dark mode, black stencil ink becomes bright off-white (readable, NOT invisible!)
    applyOklabDarkModeToImageData(data, w, h, {
      imageRects: [
        [0.1, 0.1, 0.4, 0.4],
        [0.5, 0.1, 0.9, 0.4],
        [0.1, 0.5, 0.4, 0.9],
      ],
    });
    const stencilBlackIdx = (15 * w + 16) * 4;
    expect(data[stencilBlackIdx]).toBeGreaterThan(150);
    // H&E pixel stays untouched true-color
    const heIdx = (70 * w + 25) * 4;
    expect([data[heIdx], data[heIdx + 1], data[heIdx + 2]]).toEqual([
      212, 98, 165,
    ]);
  });

  it("creates independent 64x64 probe canvases per Document (popout window isolation)", () => {
    const doc1 = document.implementation.createHTMLDocument("main");
    const doc2 = document.implementation.createHTMLDocument("popout");
    const spy1 = vi.spyOn(doc1, "createElement");
    const spy2 = vi.spyOn(doc2, "createElement");

    const makeMockCanvas = (ownerDoc: Document) => {
      const c = ownerDoc.createElement("canvas");
      c.width = 16;
      c.height = 16;
      const buf = new Uint8ClampedArray(16 * 16 * 4).fill(255);
      vi.spyOn(c, "getContext").mockReturnValue({
        getImageData: () => ({ data: buf, width: 16, height: 16 }),
        putImageData: vi.fn(),
        clearRect: vi.fn(),
        drawImage: vi.fn(),
      } as any);
      return c;
    };

    const c1 = makeMockCanvas(doc1);
    const c2 = makeMockCanvas(doc2);
    spy1.mockClear();
    spy2.mockClear();

    applyOklabDarkModeToCanvas(c1);
    applyOklabDarkModeToCanvas(c2);
    // Each Document created its own probe canvas instead of sharing a single global one
    expect(spy1).toHaveBeenCalledWith("canvas");
    expect(spy2).toHaveBeenCalledWith("canvas");
  });

  it("re-checks _readingTheme after awaiting imageRectsPromise in _ensurePageRendered (GAP-PDF-15) and avoids CSS invert flash on translated canvases", async () => {
    const { view } = makePdfView();
    (view as any)._ctx = { paper_id: "P_DARK", title: "Dark", page_count: 1 };
    (view as any)._readingTheme = "dark";
    (view as any)._scale = 1.25;

    let resolveOps!: (val: any) => void;
    const opListPromise = new Promise((r) => {
      resolveOps = r;
    });
    const fakePage = {
      getViewport: ({ scale }: { scale: number }) => ({
        width: 595 * scale,
        height: 842 * scale,
        transform: [scale, 0, 0, -scale, 0, 842 * scale],
      }),
      render: () => ({ promise: Promise.resolve() }),
      getTextContent: async () => ({ items: [] }),
      getOperatorList: () => opListPromise,
    };
    (view as any)._doc = { numPages: 1, getPage: async () => fakePage };

    const pageEl = document.createElement("div");
    pageEl.className = "pf-pdf-page";
    view.contentEl.appendChild(pageEl);
    (view as any)._pageEls.set(1, pageEl);

    const renderPromise = (view as any)._ensurePageRendered(1);
    await new Promise((r) => setTimeout(r, 10));
    // User switches from Dark -> Paper while imageRectsPromise is still pending!
    (view as any)._readingTheme = "paper";
    resolveOps({ fnArray: [], argsArray: [] });
    await renderPromise;

    const canvas = pageEl.querySelector<HTMLCanvasElement>(".pf-pdf-canvas")!;
    expect(canvas).not.toBeNull();
    // Must NOT have been Oklab-inverted because theme switched to paper before await resolved
    expect(canvas.dataset.pfDarkMode).toBeUndefined();

    // Also test translated canvas dark switch does not leave pfDarkMode unset (no CSS invert flash)
    const transCanvas = document.createElement("canvas");
    transCanvas.className = "pf-trans-pdf-canvas";
    transCanvas.setAttribute("data-page-number", "1");
    transCanvas.width = 16;
    transCanvas.height = 16;
    view.contentEl.appendChild(transCanvas);

    let resolveTransRects!: (val: any) => void;
    vi.spyOn((view as any)._liveTrans, "getTranslatedPageImageRects").mockReturnValue(
      undefined
    );
    vi.spyOn(
      (view as any)._liveTrans,
      "ensureTranslatedPageImageRects"
    ).mockReturnValue(
      new Promise((r) => {
        resolveTransRects = r;
      })
    );
    (view as any)._readingTheme = "dark";
    (view as any)._syncRenderedCanvasesForTheme();
    // Immediately marked "preserved" (dimmed, NOT raw CSS invert flash) while awaiting rects
    expect(transCanvas.dataset.pfDarkMode).toBe("preserved");
    resolveTransRects([]);
    await new Promise((r) => setTimeout(r, 10));
  });
});

describe("GAP-PDF-18: Translation force cache safety, missing-RPC honesty & error pill LayerStack + fresh retry", () => {
  it("preserves old translated cache when force re-translate RPC fails, invalidates only on success, and reports missing nativeTransStart honestly", async () => {
    // 1. Force re-translate RPC failure MUST preserve cached translated doc
    const startMock = vi.fn(async () => {
      throw new Error("quota exceeded");
    });
    const { view } = makePdfView({ nativeTransStart: startMock });
    (view as any)._state = { paperKey: "P_TX" };
    (view as any)._ctx = { paper_id: "P_TX", title: "Tx", page_count: 2 };
    (view as any)._liveTrans.setPaper("P_TX", "zh");
    (view as any)._liveTrans.registerDocument(
      "P_TX",
      "zh",
      "ram://P_TX/zh",
      makeFakeTransDoc(2)
    );

    await view.startTranslation({ force: true });
    expect((view as any)._liveTrans.hasCachedDoc("P_TX", "zh")).toBe(true);
    expect((view as any)._tx.st?.status).toBe("failed");

    // 2. When nativeTransStart succeeds, cache IS invalidated
    startMock.mockResolvedValueOnce({
      job_id: "job-ok",
      status: "queued",
      paper_key: "P_TX",
      target_lang: "zh",
    });
    await view.startTranslation({ force: true });
    expect((view as any)._liveTrans.hasCachedDoc("P_TX", "zh")).toBe(false);
    (view as any)._stopTxPoll();

    // 3. Missing nativeTransStart surfaces honest error + Notice (no silent return)
    const { view: viewNoRpc } = makePdfView({ nativeTransStart: undefined });
    (viewNoRpc as any)._state = { paperKey: "P_NO_RPC" };
    noticeMessages.length = 0;
    await viewNoRpc.startTranslation({ force: true });
    expect((viewNoRpc as any)._tx.st?.status).toBe("failed");
    expect(noticeMessages.length).toBeGreaterThanOrEqual(1);
  });

  it("registers live-translation error pill in LayerStack and retries with fresh visiblePages & scale", async () => {
    const root = document.createElement("div");
    const page1 = document.createElement("div");
    const page3 = document.createElement("div");
    root.append(page1, page3);
    document.body.appendChild(root);

    const layerStack = new LayerStack();
    let currentPages = [1];
    let currentScale = 1.0;

    const ctrl = new PdfLiveTranslationController({
      initialMode: "translated",
      layerStack,
      getCurrentRenderContext: () => ({
        visiblePages: currentPages,
        scale: currentScale,
      }),
    });
    ctrl.setPaper("P_RETRY", "zh");
    ctrl.attachContainers(
      root,
      new Map([
        [1, page1],
        [3, page3],
      ]),
      null,
      null
    );

    let failFirst = true;
    const renderSpy = vi.fn();
    const loader = vi.fn(async () => {
      if (failFirst) {
        failFirst = false;
        return null;
      }
      return { pdfPath: "ram://P_RETRY/zh", doc: makeFakeTransDoc(3, renderSpy) };
    });

    const ok1 = await ctrl.ensureLoadedAndRender(loader, [1], 1.0);
    expect(ok1).toBe(false);
    expect(layerStack.topId()).toContain(":error-pill");

    // User scrolled to page 3 and zoomed to 1.75x before clicking Retry!
    currentPages = [3];
    currentScale = 1.75;
    const retryBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-trans-pill-retry"]'
    )!;
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    expect(page3.querySelector(".pf-trans-pdf-canvas")).not.toBeNull();
    expect(layerStack.hasOpen()).toBe(false);

    // Trigger another error to verify Esc dismisses the error pill via LayerStack
    ctrl.invalidatePaperCache("P_RETRY", "zh");
    ctrl.setMode("translated");
    await ctrl.ensureLoadedAndRender(async () => null, [3], 1.75);
    const pill = root.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-trans-status-pill"]'
    )!;
    expect(pill.classList.contains("pf-is-hidden")).toBe(false);
    const escHandled = layerStack.handleKeyDown(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    );
    expect(escHandled).toBe(true);
    expect(pill.classList.contains("pf-is-hidden")).toBe(true);

    ctrl.destroy();
  });
});

describe("GAP-PDF-19: Runtime localization across keymap, confirm bar, and live translation", () => {
  it("formatPdfShortcutLabel respects active language dynamically", () => {
    setLanguagePreference("zh");
    expect(formatPdfShortcutLabel("zoom_in")).toBe("放大 (Ctrl/⌘++)");
    setLanguagePreference("en");
    expect(formatPdfShortcutLabel("zoom_in")).toBe("Zoom in (Ctrl/⌘++)");
  });

  it("buildTransConfirmModel formats non-ZH target_lang dynamically", () => {
    const jaModel = buildTransConfirmModel(
      {
        status: "none",
        paper_key: "P_JA",
        target_lang: "ja",
        has_trans_bin: true,
        has_api_key: true,
        page_count: 8,
      },
      { isZh: true }
    );
    expect(jaModel.msg).toContain("日文译文");
    expect(jaModel.msg).not.toContain("中文译文");

    const frModel = buildTransConfirmModel(
      {
        status: "none",
        paper_key: "P_FR",
        target_lang: "fr",
        has_trans_bin: true,
        has_api_key: true,
      },
      { isZh: false }
    );
    expect(frModel.msg).toContain("French");
  });

  it("PdfLiveTranslationController updates runtime language without constructor freeze", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    setLanguagePreference("zh");
    const ctrl = new PdfLiveTranslationController({ initialMode: "translated" });
    ctrl.setPaper("P_LANG", "zh");
    ctrl.attachContainers(root, new Map(), null, null);

    // Switch language to English AFTER construction -> error pill must render in English!
    setLanguagePreference("en");
    await ctrl.ensureLoadedAndRender(async () => null, [1], 1.0);
    const pill = root.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-trans-status-pill"]'
    )!;
    expect(pill.textContent).toContain("Translation unavailable");
    ctrl.destroy();
  });
});
