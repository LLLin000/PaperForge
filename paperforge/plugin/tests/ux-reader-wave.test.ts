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
    items: Array<{ title?: string; cb?: () => void }> = [];
    addItem(fn: (item: any) => void) {
      const rec: { title?: string; cb?: () => void } = {};
      fn({
        setTitle(title: string) {
          rec.title = title;
          return this;
        },
        setIcon() {
          return this;
        },
        onClick(cb: () => void) {
          rec.cb = cb;
          return this;
        },
      });
      this.items.push(rec);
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

import * as obsidian from "obsidian";
import { setLanguage } from "../src/i18n";
import { resolvePdfKeyAction } from "../src/views/pdf-keymap";
import {
  DEFAULT_PDF_OPS,
  extractImageXObjectBBoxes,
  projectRectsToTile,
  applyOklabDarkModeToImageData,
} from "../src/views/pdf-dark-mode";
import { renderRichAnnotationContent } from "../src/views/pdf-rich-render";
import {
  PdfLiveTranslationController,
  buildTransConfirmModel,
  openTransSettings,
} from "../src/views/pdf-live-translation";
import { ReconstructReaderController } from "../src/views/reconstruct-reader";
import {
  buildPageTextModel,
  selectWordAt,
} from "../src/views/pdf-selection-engine";
import { PaperForgePdfView } from "../src/views/pdf-annotator";
import { LayerStack } from "../src/uikit/layer-stack";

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
  if (!proto.setText) {
    proto.setText = function (txt: string) {
      this.textContent = txt;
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
}

beforeEach(() => {
  polyfillObsidianDom();
  noticeMessages.length = 0;
  setLanguage({} as any, "zh");
  document.body.innerHTML = "";
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("W1-03 + W2-02: pdf-keymap IME guard, Shift constraints, and reconstruct surfaceMode", () => {
  const baseCtx = {
    inInput: false,
    inSearchInput: false,
    hasSearchValue: false,
    hasSelection: true,
    currentPage: 2,
    totalPages: 10,
  };

  it("ignores IME composing events (isComposing=true or keyCode=229)", () => {
    expect(
      resolvePdfKeyAction(
        { key: "f", ctrlKey: true, isComposing: true },
        baseCtx
      )
    ).toBeNull();
    expect(
      resolvePdfKeyAction({ key: "Escape", keyCode: 229 }, baseCtx)
    ).toBeNull();
    expect(
      resolvePdfKeyAction({ key: "j", isComposing: true }, baseCtx)
    ).toBeNull();
    expect(resolvePdfKeyAction({ key: "h", keyCode: 229 }, baseCtx)).toBeNull();
  });

  it("enforces shift: false on h/u/n/d/w so Shift+key does not misfire", () => {
    expect(resolvePdfKeyAction({ key: "h", shiftKey: false }, baseCtx)).toEqual(
      { action: "selection_highlight" }
    );
    expect(
      resolvePdfKeyAction({ key: "H", shiftKey: true }, baseCtx)
    ).toBeNull();
    expect(
      resolvePdfKeyAction({ key: "U", shiftKey: true }, baseCtx)
    ).toBeNull();
    expect(
      resolvePdfKeyAction({ key: "N", shiftKey: true }, baseCtx)
    ).toBeNull();
    expect(
      resolvePdfKeyAction({ key: "D", shiftKey: true }, baseCtx)
    ).toBeNull();
    expect(
      resolvePdfKeyAction({ key: "W", shiftKey: true }, baseCtx)
    ).toBeNull();
    expect(resolvePdfKeyAction({ key: "d", shiftKey: false }, baseCtx)).toEqual(
      { action: "cycle_theme" }
    );
    expect(resolvePdfKeyAction({ key: "w", shiftKey: false }, baseCtx)).toEqual(
      { action: "fit_width" }
    );
  });

  it("suppresses hidden PDF shortcuts in reconstruct surfaceMode while keeping escape/theme/undo/sidebar", () => {
    const reconCtx = { ...baseCtx, surfaceMode: "reconstruct" as const };
    expect(
      resolvePdfKeyAction({ key: "f", ctrlKey: true }, reconCtx)
    ).toBeNull();
    expect(resolvePdfKeyAction({ key: "j" }, reconCtx)).toBeNull();
    expect(resolvePdfKeyAction({ key: "k" }, reconCtx)).toBeNull();
    expect(resolvePdfKeyAction({ key: "w" }, reconCtx)).toBeNull();
    expect(resolvePdfKeyAction({ key: "h" }, reconCtx)).toBeNull();
    expect(resolvePdfKeyAction({ key: "ArrowRight" }, reconCtx)).toBeNull();
    expect(
      resolvePdfKeyAction({ key: "=", ctrlKey: true }, reconCtx)
    ).toBeNull();

    expect(resolvePdfKeyAction({ key: "Escape" }, reconCtx)).toEqual({
      action: "escape",
    });
    expect(resolvePdfKeyAction({ key: "d" }, reconCtx)).toEqual({
      action: "cycle_theme",
    });
    expect(resolvePdfKeyAction({ key: "z", ctrlKey: true }, reconCtx)).toEqual({
      action: "undo",
    });
    expect(resolvePdfKeyAction({ key: "t" }, reconCtx)).toEqual({
      action: "toggle_sidebar",
    });
  });
});

describe("W1-04: pdf-dark-mode opcode 83 & cropped high-zoom tile XObject projection", () => {
  it("extracts paintImageMaskXObject (opcode 83) bounding boxes", () => {
    const rects = extractImageXObjectBBoxes(
      {
        fnArray: [
          DEFAULT_PDF_OPS.save,
          DEFAULT_PDF_OPS.transform,
          DEFAULT_PDF_OPS.paintImageMaskXObject,
          DEFAULT_PDF_OPS.restore,
        ],
        argsArray: [null, [200, 0, 0, 150, 100, 200], ["img_mask_0"], null],
      },
      { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }
    );
    expect(rects).toHaveLength(1);
    expect(rects[0][0]).toBeCloseTo(100 / 600, 3);
    expect(rects[0][2]).toBeCloseTo(300 / 600, 3);
  });

  it("projects full-page imageRects into cropped tile coordinates and protects exact sub-region", () => {
    // Photo at page [0.5, 0.5, 0.9, 0.9]; tile covers bottom-right quadrant [0.4, 0.4, 0.8, 0.8]
    const projected = projectRectsToTile(
      [
        [0.5, 0.5, 0.9, 0.9],
        [0.05, 0.05, 0.2, 0.2], // outside tile -> discarded
      ],
      [0.4, 0.4, 0.8, 0.8]
    );
    expect(projected).toHaveLength(1);
    expect(projected![0][0]).toBeCloseTo(0.25, 3);
    expect(projected![0][1]).toBeCloseTo(0.25, 3);
    expect(projected![0][2]).toBeCloseTo(1.0, 3);
    expect(projected![0][3]).toBeCloseTo(1.0, 3);

    // 40x40 tile: white paper everywhere, red photo pixel in bottom-right [10..40, 10..40]
    const w = 40;
    const h = 40;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        if (x >= 10 && y >= 10) {
          data[idx] = 210;
          data[idx + 1] = 40;
          data[idx + 2] = 60;
          data[idx + 3] = 255;
        } else {
          data[idx] = 255;
          data[idx + 1] = 255;
          data[idx + 2] = 255;
          data[idx + 3] = 255;
        }
      }
    }
    const res = applyOklabDarkModeToImageData(data, w, h, {
      imageRects: [[0.5, 0.5, 0.9, 0.9]],
      tileNormRect: [0.4, 0.4, 0.8, 0.8],
      forceTransform: true,
      preserveEmbeddedPhotos: true,
    });
    expect(res).toBe("oklab");
    // Top-left paper pixel (2, 2) must be inverted to dark slate (< 60)
    const paperIdx = (2 * w + 2) * 4;
    expect(data[paperIdx]).toBeLessThan(60);
    // Inside projected photo (25, 25) must stay exact true-color (210, 40, 60)
    const photoIdx = (25 * w + 25) * 4;
    expect(data[photoIdx]).toBe(210);
    expect(data[photoIdx + 1]).toBe(40);
    expect(data[photoIdx + 2]).toBe(60);
  });
});

describe("W1-14: pdf-rich-render compact lightbox triggers, multi-Mermaid, and semantic ARIA", () => {
  it("renders zoom buttons in compact mode for inline SVG and ALL Mermaid diagrams with semantic aria-label", async () => {
    const host = document.createElement("div");
    const lightboxSpy = vi.fn();
    (obsidian.MarkdownRenderer.render as any).mockImplementation(
      async (_app: unknown, _md: string, el: HTMLElement) => {
        const m1 = el.ownerDocument.createElement("div");
        m1.className = "mermaid";
        m1.textContent = "Mermaid Diagram 1";
        const m2 = el.ownerDocument.createElement("div");
        m2.className = "mermaid";
        m2.textContent = "Mermaid Diagram 2";
        el.appendChild(m1);
        el.appendChild(m2);
      }
    );

    renderRichAnnotationContent({
      app: new (obsidian.App as any)(),
      markdown:
        '```svg\n<svg viewBox="0 0 80 40"><rect width="60" height="20" /></svg>\n```\n```mermaid\ngraph TD\nA-->B\n```',
      containerEl: host,
      sourcePath: "paper.md",
      component: {} as any,
      compact: true,
      isZh: true,
      onOpenLightbox: lightboxSpy,
    });

    await vi.waitFor(() => {
      const btns = host.querySelectorAll<HTMLButtonElement>(
        ".pf-pdf-visual-zoom-btn"
      );
      expect(btns).toHaveLength(3); // 1 SVG + 2 Mermaid blocks even in compact mode
      for (const btn of Array.from(btns)) {
        expect(btn.getAttribute("aria-label")).toBe("放大查看图表");
      }
    });

    const btns = Array.from(
      host.querySelectorAll<HTMLButtonElement>(".pf-pdf-visual-zoom-btn")
    );
    btns[2].click();
    expect(lightboxSpy).toHaveBeenCalledTimes(1);
    const lbHost = document.createElement("div");
    lightboxSpy.mock.calls[0][1](lbHost);
    // Cloned Mermaid diagram inside lightbox must not contain a nested zoom button
    expect(lbHost.querySelector(".pf-pdf-visual-zoom-btn")).toBeNull();
    expect(lbHost.textContent).toContain("Mermaid Diagram 2");
  });
});

describe("W2-02: pdf-live-translation rollback, actionable error pill, openTransSettings order, XObjects, and jargon scrub", () => {
  it("rolls back mode on failure, exposes Retry/Dismiss buttons on error pill, and retries cleanly", async () => {
    const root = document.createElement("div");
    const page1 = document.createElement("div");
    page1.className = "pf-pdf-page";
    page1.setAttribute("data-page-number", "1");
    root.appendChild(page1);
    document.body.appendChild(root);

    let attempt = 0;
    const fakeDoc = {
      numPages: 1,
      getPage: vi.fn(async () => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 600 * scale,
          height: 800 * scale,
        }),
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
      })),
    };
    const loader = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) return null;
      return { pdfPath: "ram://K1/zh", doc: fakeDoc };
    });

    const ctrl = new PdfLiveTranslationController({ isZh: true });
    ctrl.setPaper("K1", "zh");
    ctrl.attachContainers(root, new Map([[1, page1]]), null, null);
    ctrl.setMode("translated");

    const ok = await ctrl.ensureLoadedAndRender(loader, [1], 1.2);
    expect(ok).toBe(false);
    // Rolled back out of stuck translated mode to original!
    expect(ctrl.getMode()).toBe("original");

    const pill = root.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-trans-status-pill"]'
    )!;
    expect(pill).not.toBeNull();
    expect(pill.classList.contains("pf-is-hidden")).toBe(false);
    expect(pill.textContent).not.toMatch(/paperforge-trans/i);

    const retryBtn = pill.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-trans-pill-retry"]'
    )!;
    const closeBtn = pill.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-trans-pill-close"]'
    )!;
    expect(retryBtn).not.toBeNull();
    expect(closeBtn).not.toBeNull();

    // Clicking Retry restores translated mode and succeeds on attempt 2
    retryBtn.click();
    await vi.waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(2);
      expect(ctrl.getMode()).toBe("translated");
    });

    ctrl.destroy();
  });

  it("openTransSettings sets activeTab before opening settings modal and tab", () => {
    const order: string[] = [];
    const settingTab: { activeTab?: string } = {};
    const app = {
      setting: {
        open: vi.fn(() => {
          order.push(`open:${settingTab.activeTab}`);
        }),
        openTabById: vi.fn((id: string) => {
          order.push(`tab:${id}:${settingTab.activeTab}`);
        }),
      },
    };
    const plugin = {
      _settingTab: settingTab,
      settings: { _navMemory: undefined as any },
      saveSettings: vi.fn(async () => {}),
    };

    openTransSettings(app, plugin);
    expect(order).toEqual([
      "open:reading_trans",
      "tab:paperforge:reading_trans",
    ]);
    expect(plugin.settings._navMemory).toEqual({
      destination: "reading_trans",
    });
  });

  it("buildTransConfirmModel removes PaperForge-trans and OCR 文本包 jargon", () => {
    const base = {
      paper_key: "K1",
      target_lang: "zh",
      has_trans_bin: false,
      has_api_key: true,
    };
    const noBin = buildTransConfirmModel({ ...base, status: "none" });
    expect(noBin.msg).not.toMatch(/PaperForge-trans/i);
    const staleNoOcr = buildTransConfirmModel({
      ...base,
      has_trans_bin: true,
      status: "stale",
      ocr_bundle_missing: true,
    });
    expect(staleNoOcr.msg).not.toContain("OCR 文本包");
  });

  it("extracts translated page own image XObject rects in dark mode and passes them to onCanvasRendered", async () => {
    const root = document.createElement("div");
    root.classList.add("pf-pdf-theme-dark");
    const page1 = document.createElement("div");
    page1.className = "pf-pdf-page";
    page1.setAttribute("data-page-number", "1");
    root.appendChild(page1);
    document.body.appendChild(root);

    const renderedRects: Array<number[][] | undefined> = [];
    const fakeDoc = {
      numPages: 1,
      getPage: vi.fn(async () => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 600 * scale,
          height: 800 * scale,
          transform: [scale, 0, 0, -scale, 0, 800 * scale],
        }),
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
        getOperatorList: async () => ({
          fnArray: [
            DEFAULT_PDF_OPS.save,
            DEFAULT_PDF_OPS.transform,
            DEFAULT_PDF_OPS.paintImageXObject,
            DEFAULT_PDF_OPS.restore,
          ],
          argsArray: [null, [180, 0, 0, 120, 60, 100], ["trans_img_1"], null],
        }),
      })),
    };

    const ctrl = new PdfLiveTranslationController({
      isZh: true,
      onCanvasRendered: (_canvas, _p, imageRects) => {
        renderedRects.push(imageRects);
      },
    });
    ctrl.setPaper("K_DARK", "zh");
    ctrl.attachContainers(root, new Map([[1, page1]]), null, null);
    ctrl.registerDocument("K_DARK", "zh", "ram://K_DARK/zh", fakeDoc);
    ctrl.setMode("translated");
    await ctrl.ensureLoadedAndRender(
      async () => ({ pdfPath: "ram://K_DARK/zh", doc: fakeDoc }),
      [1],
      1.0
    );

    expect(renderedRects.length).toBeGreaterThanOrEqual(1);
    const latest = renderedRects[renderedRects.length - 1];
    expect(latest).toHaveLength(1);
    expect(latest![0][0]).toBeCloseTo(60 / 600, 3);
    ctrl.destroy();
  });
});

describe("W2-02 + W1-03: ReconstructReaderController color, IME guard, scrollable zoom, focus return, and jargon removal", () => {
  it("uses plain copy on empty render, respects defaultHighlightColor, guards IME on note input, and restores lightbox focus", async () => {
    const host = document.createElement("div");
    const triggerBtn = document.createElement("button");
    triggerBtn.textContent = "Focus Anchor";
    document.body.appendChild(triggerBtn);
    document.body.appendChild(host);

    // 1. Empty state has zero XML/HTML/OCR jargon
    const emptyCtrl = new ReconstructReaderController();
    await emptyCtrl.mount(host, "EMPTY_K", {
      client: {
        reconstructRender: vi.fn(async () => ({ html: "" }) as any),
      },
      isZh: true,
    });
    expect(host.textContent).not.toMatch(/XML|HTML|OCR/);
    emptyCtrl.unmount();

    // 2. Mounted reconstruct respects active highlight color + IME guard + lightbox zoom/focus return
    const onCreate = vi.fn();
    const stack = new LayerStack(window);
    const ctrl = new ReconstructReaderController();
    await ctrl.mount(host, "REC1", {
      client: {
        reconstructRender: vi.fn(
          async () =>
            ({
              paper_key: "REC1",
              source_kind: "jats_xml",
              html: "<!DOCTYPE html><html><body><article>Hello</article></body></html>",
              has_translation: true,
            }) as any
        ),
      },
      layerStack: stack,
      defaultHighlightColor: "blue",
      isZh: true,
      onCreateAnnotation: onCreate,
    });

    const iframe = ctrl.getIframe()!;
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: {
          type: "pf:selection",
          quote: "Important finding",
          block_id: "b-1",
          page: 2,
          anchor_lang: "en",
        },
      })
    );

    // Underline uses active highlight color ("blue"), not hardcoded "yellow"
    host
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="reconstruct-sel-underline"]'
      )!
      .click();
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ color: "blue", kind: "underline" })
    );

    // Re-open selection popover and test IME guard on inline note input
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: {
          type: "pf:selection",
          quote: "Second quote",
          block_id: "b-2",
          page: 3,
        },
      })
    );
    host
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="reconstruct-sel-note"]'
      )!
      .click();
    const noteInput = host.querySelector<HTMLInputElement>(
      '[data-pf-testid="reconstruct-note-input"]'
    )!;
    noteInput.value = "中文输入中";
    const imeEv = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imeEv, "isComposing", { value: true });
    noteInput.dispatchEvent(imeEv);
    expect(onCreate).toHaveBeenCalledTimes(1); // Not submitted while IME composing!

    // Submit with normal Enter -> uses active color ("blue")
    noteInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      })
    );
    expect(onCreate).toHaveBeenCalledTimes(2);
    expect(onCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ color: "blue", comment: "中文输入中" })
    );

    // Darkroom lightbox 2x zoom marks stage & img zoomed with top-left origin, and restores focus on close
    triggerBtn.focus();
    ctrl.openLightbox("app://local/fig1.png", "Figure 1");
    const zoomInBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="reconstruct-lightbox-zoom-in"]'
    )!;
    zoomInBtn.click();
    const stage = host.querySelector<HTMLElement>(
      ".pf-reconstruct-lightbox-stage"
    )!;
    const img = host.querySelector<HTMLImageElement>(
      '[data-pf-testid="reconstruct-lightbox-img"]'
    )!;
    expect(stage.classList.contains("is-zoomed")).toBe(true);
    expect(img.classList.contains("is-zoomed")).toBe(true);
    expect(img.style.transform).toContain("scale(");

    ctrl.closeLightbox();
    expect(document.activeElement).toBe(triggerBtn);

    ctrl.unmount();
  });
});

describe("W2-02 + W3-01: PaperForgePdfView narrow toolbar, focus return, reconstruct sync, window mouseup, and CJK fallback", () => {
  it("handles reconstruct-only PDF tab click with Notice, respects paper theme, supports Undo & figure jump ID, narrow overflow menu, and zero listener leaks", async () => {
    const deleteAnnotation = vi.fn(async () => ({ deleted: true }));
    const addAnnotation = vi.fn(async (_key: string, payload: any) => ({
      ann_id: "ann-recon-1",
      paper_id: "P_RECON",
      page: payload.page,
      rects: payload.rects,
      kind: payload.kind,
      color: payload.color,
      exact_text: payload.exact_text,
      comment: payload.comment,
      style: payload.style,
      author: "user",
    }));
    const reconstructRender = vi.fn(async () => ({
      paper_key: "P_RECON",
      source_kind: "jats_xml",
      html: "<!DOCTYPE html><html><body><article><figure id='fig-2'>Fig 2</figure></article></body></html>",
      has_translation: true,
      figures: [{ id: "fig-2", label: "Figure 2", page: 3 }],
    }));

    const layerStack = new LayerStack(window);
    const plugin: any = {
      layerStack,
      settings: {},
      getClient: () => ({
        getPdfContext: vi.fn(async () => ({
          paper_id: "P_RECON",
          title: "Reflowable Only Paper",
          pdf_abs_path: "",
          pdf_rel_path: "",
          page_count: 4,
          annotations: [],
        })),
        reconstructStatus: vi.fn(async () => ({
          available: true,
          paper_key: "P_RECON",
          preferred_source: "jats_xml",
        })),
        reconstructRender,
        addAnnotation,
        deleteAnnotation,
        getPaperBoard: vi.fn(async () => ({
          paper_id: "P_RECON",
          objects: [{ id: "fig-2", kind: "figure", page: 3, caption: "Fig 2" }],
          outline: [],
        })),
      }),
    };
    const leaf: any = {
      app: {
        workspace: { on: vi.fn(), offref: vi.fn(), trigger: vi.fn() },
        vault: { adapter: { getResourcePath: (p: string) => p } },
      },
    };

    const view = new PaperForgePdfView(leaf, plugin);
    document.body.appendChild(view.contentEl);
    await view.onOpen();
    await view.setState({ paperKey: "P_RECON" }, { history: false });

    // 1. Reconstruct-only paper starts in reconstruct mode & theme is "light" (respects paper reading theme)
    expect(view.getSurfaceMode()).toBe("reconstruct");
    expect((view as any)._reconstructReader.getTheme()).toBe("light");

    // 2. Clicking disabled PDF mode tab gives explicit Notice instead of silent no-op
    const origBtn = view.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-mode-original"]'
    )!;
    expect(origBtn.getAttribute("aria-disabled")).toBe("true");
    origBtn.click();
    await vi.waitFor(() => {
      expect(noticeMessages.some((m) => m.includes("尚未关联原文 PDF"))).toBe(
        true
      );
    });

    // 3. Reconstruct annotation pushes onto Undo stack and Ctrl+Z deletes it
    await (view as any)._handleReconstructAnnotation({
      anchor_kind: "block_text",
      block_id: "b-9",
      page: 2,
      quote: "Clinical outcome",
      anchor_lang: "en",
      color: "green",
    });
    expect(addAnnotation).toHaveBeenCalledTimes(1);
    view.contentEl.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "z",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
    await vi.waitFor(() => {
      expect(deleteAnnotation).toHaveBeenCalledWith("P_RECON", "ann-recon-1");
    });

    // 4. Figure card click in reconstruct mode preserves obj.id via scrollReconstructTarget
    const scrollSpy = vi.spyOn(view, "scrollReconstructTarget");
    (view as any)._boardObjects = [
      { id: "fig-2", kind: "figure", page: 3, caption: "Figure 2" },
    ];
    const figHost = document.createElement("div");
    (view as any)._renderFiguresTab(figHost);
    const figCard = figHost.querySelector<HTMLElement>(
      '[data-pf-testid="pdf-figure-card"]'
    )!;
    figCard.click();
    expect(scrollSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: "fig-2", page: 3 })
    );

    // 5. Narrow breakpoint <= 520px activates is-ultra-narrow & overflow menu restores focus on close
    Object.defineProperty(view.contentEl, "clientWidth", {
      value: 500,
      configurable: true,
    });
    (view as any)._bindNarrowObserver();
    expect(view.contentEl.classList.contains("is-narrow")).toBe(true);
    expect(view.contentEl.classList.contains("is-ultra-narrow")).toBe(true);
    const moreBtn = view.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-toolbar-more-btn"]'
    )!;
    expect(moreBtn.classList.contains("pf-is-hidden")).toBe(false);
    moreBtn.focus();
    moreBtn.click();
    expect(
      view.contentEl.querySelector('[data-pf-testid="pdf-overflow-menu"]')
    ).not.toBeNull();
    (view as any)._closeOverflowMenu(true);
    expect(document.activeElement).toBe(moreBtn);

    // 6. Visual lightbox restores focus on close
    moreBtn.focus();
    (view as any)._openVisualLightbox("Diagram", (el: HTMLElement) => {
      el.textContent = "SVG";
    });
    (view as any)._closeVisualLightbox(true);
    expect(document.activeElement).toBe(moreBtn);

    // 7. Rebuilding chrome removes previous _txBarEscHandler (zero leak across papers)
    const removeSpy = vi.spyOn(view.contentEl, "removeEventListener");
    await view.onClose();
    expect(removeSpy.mock.calls.some(([evName]) => evName === "keydown")).toBe(
      true
    );
  });

  it("completes area drag when mouseup fires on window outside pageEl (cross-margin drag)", async () => {
    const plugin: any = {
      settings: {},
      getClient: () => ({}),
    };
    const leaf: any = {
      app: {
        workspace: { on: vi.fn(), offref: vi.fn(), trigger: vi.fn() },
        vault: { adapter: { getResourcePath: (p: string) => p } },
      },
    };
    const view = new PaperForgePdfView(leaf, plugin);
    document.body.appendChild(view.contentEl);
    (view as any)._activeTool = "area";
    const pageEl = document.createElement("div");
    pageEl.className = "pf-pdf-page";
    vi.spyOn(pageEl, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 600,
      width: 400,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    view.contentEl.appendChild(pageEl);
    (view as any)._attachPageInteractions(pageEl, 1);

    // Start drag inside pageEl
    pageEl.dispatchEvent(
      new MouseEvent("mousedown", {
        button: 0,
        clientX: 40,
        clientY: 60,
        bubbles: true,
      })
    );
    // Release OUTSIDE pageEl (on window, simulating page margin)
    window.dispatchEvent(
      new MouseEvent("mouseup", {
        button: 0,
        clientX: 360,
        clientY: 420,
        bubbles: true,
      })
    );

    expect(
      pageEl.querySelector('[data-pf-testid="pdf-area-float"]')
    ).not.toBeNull();
    await view.onClose();
  });

  it("selectWordAt falls back cleanly to 4–6 char CJK phrase / punctuation clause when Intl.Segmenter is unavailable", () => {
    const origSegmenter = (Intl as any).Segmenter;
    try {
      (Intl as any).Segmenter = undefined;
      const model = buildPageTextModel(
        {
          items: [
            {
              str: "本研究系统评估了肩关节磁共振成像诊断效能，效果显著。",
              transform: [12, 0, 0, 12, 50, 700],
              width: 300,
              height: 12,
            },
          ],
        },
        { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }
      );
      // Double-click inside long CJK sentence -> selects 4-char phrase (not 1 char and not entire 20-char clause!)
      const resLong = selectWordAt(model, 0.25, 0.125);
      expect(resLong).not.toBeNull();
      expect(resLong!.exactText.length).toBeGreaterThanOrEqual(4);
      expect(resLong!.exactText.length).toBeLessThanOrEqual(6);

      // Double-click inside short 4-char clause after comma ("效果显著") -> selects exact bounded clause
      const resShort = selectWordAt(model, 0.54, 0.125);
      expect(resShort).not.toBeNull();
      expect(resShort!.exactText).toBe("效果显著");
    } finally {
      (Intl as any).Segmenter = origSegmenter;
    }
  });
});
