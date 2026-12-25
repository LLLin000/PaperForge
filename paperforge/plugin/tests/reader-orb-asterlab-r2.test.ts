// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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
  class SuggestModal<T> {
    app: unknown;
    modalEl = document.createElement("div");
    inputEl = document.createElement("input");
    limit = 50;
    lastInstructions: Array<{ command: string; purpose: string }> = [];
    constructor(app: unknown) {
      this.app = app;
    }
    setPlaceholder() {}
    setInstructions(insts: Array<{ command: string; purpose: string }>) {
      this.lastInstructions = insts;
    }
    onOpen() {}
    getSuggestions(_q: string): T[] {
      return [];
    }
    renderSuggestion(_v: T, _el: HTMLElement) {}
    onChooseSuggestion(_v: T, _evt: MouseEvent | KeyboardEvent) {}
  }
  return {
    App: class {},
    Component,
    ItemView,
    SuggestModal,
    MarkdownView: class {},
    Platform: { resourcePathPrefix: "app://local/" },
    TFile: class {},
    WorkspaceLeaf: class {},
    Notice: class {
      constructor(_msg: string) {}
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
    loadPdfJs: vi.fn().mockResolvedValue(null),
  };
});

import { LayerStack } from "../src/uikit/layer-stack";
import { CommandRegistry } from "../src/uikit/commands";
import {
  PaperForgeFloatingOrb,
  classifyFetchOutcome,
} from "../src/views/floating-orb";
import {
  DEFAULT_PDF_OPS,
  applyOklabDarkModeToImageData,
  extractImageXObjectBBoxes,
  resolveProtectedPixelRects,
} from "../src/views/pdf-dark-mode";
import { resolvePdfKeyAction } from "../src/views/pdf-keymap";
import {
  PaperForgePdfView,
  computeSmartColumnZoomScale,
} from "../src/views/pdf-annotator";
import { ReconstructReaderController } from "../src/views/reconstruct-reader";
import { PaperForgeQuickSwitcherModal } from "../src/views/quick-switcher";
import type { BasePaperRowDto } from "../src/client/paperforge-client";
import { setLanguage } from "../src/i18n";

function patchObsidianDomHelpers(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (typeof proto.empty !== "function") {
    proto.empty = function (this: HTMLElement) {
      this.textContent = "";
    };
  }
  if (typeof proto.addClass !== "function") {
    proto.addClass = function (this: HTMLElement, ...cls: string[]) {
      for (const c of cls)
        for (const t of String(c || "")
          .split(/\s+/)
          .filter(Boolean))
          this.classList.add(t);
    };
  }
  if (typeof proto.removeClass !== "function") {
    proto.removeClass = function (this: HTMLElement, ...cls: string[]) {
      for (const c of cls)
        for (const t of String(c || "")
          .split(/\s+/)
          .filter(Boolean))
          this.classList.remove(t);
    };
  }
  if (typeof proto.toggleClass !== "function") {
    proto.toggleClass = function (
      this: HTMLElement,
      cls: string,
      force?: boolean
    ) {
      this.classList.toggle(cls, force);
    };
  }
  if (typeof proto.setText !== "function") {
    proto.setText = function (this: HTMLElement, text: string) {
      this.textContent = text;
    };
  }
  if (typeof proto.createEl !== "function") {
    proto.createEl = function (
      this: HTMLElement,
      tag: string,
      opts?: Record<string, any>
    ) {
      const el = this.ownerDocument.createElement(tag);
      if (opts?.cls)
        for (const c of String(opts.cls).split(/\s+/).filter(Boolean))
          el.classList.add(c);
      if (opts?.text !== undefined) el.textContent = String(opts.text);
      if (opts?.type && "type" in el) (el as HTMLInputElement).type = opts.type;
      if (opts?.value !== undefined && "value" in el)
        (el as HTMLInputElement).value = opts.value;
      if (opts?.placeholder !== undefined && "placeholder" in el)
        (el as HTMLInputElement).placeholder = opts.placeholder;
      if (opts?.attr)
        for (const [k, v] of Object.entries(opts.attr))
          if (v != null) el.setAttribute(k, String(v));
      this.appendChild(el);
      return el;
    };
  }
  if (typeof proto.createDiv !== "function") {
    proto.createDiv = function (this: HTMLElement, opts?: Record<string, any>) {
      return (this as any).createEl("div", opts);
    };
  }
}

describe("Round-2 Deliverable 1: Global LayerStack LIFO Esc, Spotlight Focus Restoration & classifyFetchOutcome", () => {
  let mount: HTMLElement;

  beforeEach(() => {
    patchObsidianDomHelpers();
    setLanguage({} as any, "zh");
    document.body.innerHTML = "";
    mount = document.createElement("div");
    document.body.appendChild(mount);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("enforces strict 1-Esc-per-overlay LIFO stacking on FloatingOrb via shared LayerStack", () => {
    const stack = new LayerStack();
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      layerStack: stack,
      isZh: true,
      getContextMode: () => "library",
    });

    // Open fanout -> then open popover (2 stacked layers)
    orb.openMenu();
    orb.openPopover("queue");
    expect(orb.isOpen()).toBe(true);
    expect(orb.getActivePopover()).toBe("queue");

    // 1st Esc closes ONLY the topmost popover, keeping fanout open!
    const ev1 = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    expect(stack.handleKeyDown(ev1)).toBe(true);
    expect(orb.getActivePopover()).toBeNull();
    expect(orb.isOpen()).toBe(true);

    // 2nd Esc closes the fanout menu
    const ev2 = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    expect(stack.handleKeyDown(ev2)).toBe(true);
    expect(orb.isOpen()).toBe(false);
    expect(stack.hasOpen()).toBe(false);

    orb.destroy();
  });

  it("restores focus to previouslyFocusedEl on Spotlight Esc instead of hard-focusing orb button", () => {
    const stack = new LayerStack();
    const externalInput = document.createElement("input");
    document.body.appendChild(externalInput);
    externalInput.focus();
    expect(document.activeElement).toBe(externalInput);

    const orb = new PaperForgeFloatingOrb({
      container: mount,
      layerStack: stack,
      isZh: true,
      getSearchItems: () => [{ key: "K1", title: "Shoulder MRI" }],
    });

    orb.openMorphSearch();
    expect(orb.isMorphSearchOpen()).toBe(true);
    const morphInput = mount.querySelector<HTMLInputElement>(
      '[data-pf-testid="floating-orb-morph-input"]'
    )!;
    expect(document.activeElement).toBe(morphInput);

    // Press Esc inside Spotlight -> closes morph & restores focus to externalInput!
    const escEv = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    expect(orb.handleMorphKey(escEv)).toBe(true);
    expect(orb.isMorphSearchOpen()).toBe(false);
    expect(document.activeElement).toBe(externalInput);

    orb.destroy();
  });

  it("classifies all non-success fetch outcomes honestly (NEVER falls through to done / 已写回 Zotero)", () => {
    const nonDoneCodes = [
      "NOT_ENTITLED",
      "PAYWALLED",
      "MANUAL_REQUIRED",
      "RATE_LIMITED",
      "BLOCKED_BY_HOST",
      "NOT_FOUND",
      "WEBVPN_EXPIRED",
      "UNEXPECTED_NEW_ERROR_CODE",
    ];
    for (const code of nonDoneCodes) {
      const out = classifyFetchOutcome({
        query: "10.1000/test",
        auto_sync: true,
        synced: false,
        fetch: { status: code, provider: "Elsevier" },
      });
      expect(out.stage, `status ${code} must not be done`).not.toBe("done");
      expect(out.statusTextZh).not.toContain("已写回 Zotero");
    }

    expect(
      classifyFetchOutcome({
        query: "10.1000/test",
        auto_sync: true,
        synced: false,
        fetch: { status: "NOT_ENTITLED" },
      }).stage
    ).toBe("failed");

    expect(
      classifyFetchOutcome({
        query: "10.1000/test",
        auto_sync: true,
        synced: false,
        fetch: { status: "MANUAL_REQUIRED" },
      }).stage
    ).toBe("needs_login");

    expect(
      classifyFetchOutcome({
        query: "10.1000/test",
        auto_sync: true,
        synced: true,
        fetch: { status: "OK", source: "PMC OA" },
      })
    ).toMatchObject({ stage: "done", statusTextZh: "已写回 Zotero · 已入库" });
  });

  it("surfaces webvpn_expired amber badge + 1-click WebVPN login button in Orb Fetch header", async () => {
    const loginMock = vi.fn().mockResolvedValue({ ok: true });
    const fakeClient = {
      nativeFetchStatus: vi.fn().mockResolvedValue({
        available: true,
        chrome_session_ready: false,
        webvpn_state: "expired",
        webvpn_base: "https://webvpn.example.edu",
      }),
      nativeZoteroCollections: vi.fn().mockResolvedValue({ collections: [] }),
      nativeFetchLogin: loginMock,
    } as any;

    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getClient: () => fakeClient,
    });

    orb.openPopover("fetch");
    await Promise.resolve();
    await Promise.resolve();

    const badge = mount.querySelector(
      '[data-pf-testid="floating-orb-webvpn-expired"]'
    );
    expect(badge).not.toBeNull();
    expect(badge?.classList.contains("is-warning")).toBe(true);
    expect(badge?.textContent).toContain("WebVPN 已过期");

    const loginBtn = mount.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-webvpn-login"]'
    );
    expect(loginBtn).not.toBeNull();
    loginBtn!.click();
    expect(loginMock).toHaveBeenCalledWith("webvpn");

    orb.destroy();
  });
});

describe("Round-2 Deliverable 2: Quick-Switcher badge & command-mode fixes", () => {
  const makeRow = (over: Partial<BasePaperRowDto> = {}): BasePaperRowDto => ({
    zotero_key: "K1",
    title: "Osteoarthritis Biomarkers",
    first_author: "Wang",
    year: "2025",
    journal: "OAC",
    impact_factor: "7.2",
    impact_factor_source: "jcr",
    journal_partition: "Q1",
    domain: "Cartilage",
    collections: [],
    has_pdf: true,
    ocr_status: "pending",
    deep_reading_status: "pending",
    main_note_path: "Lit/K1.md",
    pdf_path: "K1.pdf",
    user_ann_count: 0,
    agent_ann_count: 0,
    memory_facet_count: 0,
    needs_diagnostic: false,
    ...over,
  });

  it("removes duplicate [仅 PDF] [PDF] badges, deduplicates command categories, and switches footer instructions in > mode", () => {
    setLanguage({} as any, "zh");
    const reg = new CommandRegistry();
    reg.register({
      id: "sync",
      title: "同步文献库",
      category: "文献库",
      run: vi.fn(),
    });
    const host = {
      getBaseSnapshotCache: () => ({
        generated_at: "2026-01-01",
        row_count: 1,
        rows: { K1: makeRow() },
      }),
      refreshBaseSnapshot: vi.fn(async () => null),
      openPaperPdf: vi.fn(async () => undefined),
      openPaperSplitReading: vi.fn(async () => undefined),
      getCommandRegistry: () => reg,
    };

    const modal = new PaperForgeQuickSwitcherModal({} as any, host, "open");

    // Pending (仅 PDF) row should NOT render a second redundant [PDF] badge
    const rowEl = document.createElement("div");
    modal.renderSuggestion(
      makeRow({ ocr_status: "pending", has_pdf: true }),
      rowEl
    );
    expect(
      rowEl.querySelector('[data-pf-testid="qs-status-badge"]')?.textContent
    ).toBe("仅 PDF");
    expect(rowEl.querySelector(".pf-qs-badge-pdf")).toBeNull();

    // Switching to > mode dynamically updates footer instructions
    const cmdHits = modal.getSuggestions("> 同步");
    expect(cmdHits).toHaveLength(1);
    expect((modal as any).lastInstructions.map((i: any) => i.command)).toEqual([
      "↵",
      "↑↓",
      "Esc",
    ]);

    // Command suggestion without subtitle should NOT duplicate category in both meta and badge
    const cmdEl = document.createElement("div");
    modal.renderSuggestion(cmdHits[0], cmdEl);
    expect(cmdEl.querySelector(".pf-qs-meta")).toBeNull();
    expect(cmdEl.querySelector(".pf-qs-badge-cmd")?.textContent).toContain(
      "文献库"
    );
  });
});

describe("Round-2 Deliverable 3: Keymap completeness, 1-col column-zoom cap & contextual toolbar morph", () => {
  beforeEach(() => {
    patchObsidianDomHelpers();
    setLanguage({} as any, "zh");
  });

  it("supports t, j, k, g, G in declarative pdf-keymap", () => {
    const baseCtx = {
      inInput: false,
      inSearchInput: false,
      hasSearchValue: false,
      hasSelection: false,
      currentPage: 2,
      totalPages: 10,
    };
    expect(resolvePdfKeyAction({ key: "t" }, baseCtx)).toEqual({
      action: "toggle_sidebar",
    });
    expect(resolvePdfKeyAction({ key: "j" }, baseCtx)).toEqual({
      action: "scroll_down",
    });
    expect(resolvePdfKeyAction({ key: "k" }, baseCtx)).toEqual({
      action: "scroll_up",
    });
    expect(resolvePdfKeyAction({ key: "g", shiftKey: false }, baseCtx)).toEqual(
      {
        action: "first_page",
      }
    );
    expect(resolvePdfKeyAction({ key: "G", shiftKey: true }, baseCtx)).toEqual({
      action: "last_page",
    });
  });

  it("caps smart column zoom on 1-column pages to <= fitWidth * 1.35 while allowing 2-column zoom", () => {
    const fitWidthScale = 1.2;
    const oneColScale = computeSmartColumnZoomScale({
      isTwoCol: false,
      colFrac: 0.45,
      baseW: 600,
      availW: 720,
      fitWidthScale,
    });
    expect(oneColScale).toBeLessThanOrEqual(fitWidthScale * 1.35 + 1e-6);

    const twoColScale = computeSmartColumnZoomScale({
      isTwoCol: true,
      colFrac: 0.45,
      baseW: 600,
      availW: 720,
      fitWidthScale,
    });
    expect(twoColScale).toBeGreaterThan(fitWidthScale * 1.35);
  });

  it("renders [原文|译文|并排|重构] mode pill, hides PDF controls & morphs Reconstruct controls when active, and registers PDF popups on LayerStack", async () => {
    const stack = new LayerStack();
    const mockClient = {
      getPdfContext: vi.fn().mockResolvedValue({
        paper_id: "P1",
        title: "Cartilage Repair",
        page_count: 3,
        is_vault_relative: false,
        pdf_abs_path: "",
      }),
      listAnnotations: vi.fn().mockResolvedValue([]),
      reconstructRender: vi.fn().mockResolvedValue({
        paper_key: "P1",
        source_kind: "jats_xml",
        html: "<!doctype html><html><body><p>Reflowable text</p></body></html>",
        has_translation: true,
      }),
      reconstructStatus: vi.fn().mockResolvedValue({ available: true }),
    };
    const fakePlugin = {
      layerStack: stack,
      getClient: () => mockClient,
    };
    const view = new PaperForgePdfView(
      { app: { workspace: {} } } as any,
      fakePlugin as any
    );
    (view as any)._ctx = {
      paper_id: "P1",
      title: "Cartilage Repair",
      page_count: 3,
    };
    (view as any)._state = { paperKey: "P1" };
    (view as any)._buildChrome();

    const root = view.contentEl;
    // Mode pill has all 4 segments
    expect(
      root.querySelector('[data-pf-testid="pdf-mode-original"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="pdf-mode-translated"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="pdf-mode-side_by_side"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="pdf-mode-reconstruct"]')
    ).not.toBeNull();

    // History cluster uses arrow-left / arrow-right and is hidden when history is empty
    const backBtn = root.querySelector('[data-pf-testid="pdf-jump-back"]')!;
    expect(backBtn.querySelector('[data-icon="arrow-left"]')).not.toBeNull();
    expect(
      root
        .querySelector(".pf-pdf-history-cluster")
        ?.classList.contains("pf-is-hidden")
    ).toBe(true);

    // Before switching to reconstruct: PDF nav/zoom visible, reconstruct controls hidden
    expect(
      root
        .querySelector(".pf-pdf-nav-cluster")
        ?.classList.contains("pf-is-hidden")
    ).toBe(false);
    expect(
      root
        .querySelector('[data-pf-testid="pdf-reconstruct-controls"]')
        ?.classList.contains("pf-is-hidden")
    ).toBe(true);

    // Switch to reconstruct mode -> toolbar morphs!
    await view.setSurfaceMode("reconstruct");
    expect(
      root
        .querySelector(".pf-pdf-nav-cluster")
        ?.classList.contains("pf-is-hidden")
    ).toBe(true);
    expect(
      root
        .querySelector(".pf-pdf-zoom-cluster")
        ?.classList.contains("pf-is-hidden")
    ).toBe(true);
    expect(
      root
        .querySelector('[data-pf-testid="pdf-reconstruct-controls"]')
        ?.classList.contains("pf-is-hidden")
    ).toBe(false);
    expect(
      root.querySelector('[data-pf-testid="pdf-reconstruct-layout-zen"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="pdf-reconstruct-layout-journal"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="pdf-reconstruct-lang-bilingual"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="pdf-reconstruct-font-inc"]')
    ).not.toBeNull();

    // Verify LayerStack LIFO on PDF popups: highlight dropdown + lightbox -> 2 Escapes needed
    await view.setSurfaceMode("pdf");
    (view as any)._toggleHighlightDropdown(root);
    (view as any)._openVisualLightbox("Fig 1", (h: HTMLElement) => {
      h.textContent = "img";
    });
    expect(
      root.querySelector('[data-pf-testid="pdf-highlight-dropdown"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="pdf-visual-lightbox"]')
    ).not.toBeNull();

    // 1st Esc closes ONLY lightbox!
    stack.handleKeyDown(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    );
    expect(
      root.querySelector('[data-pf-testid="pdf-visual-lightbox"]')
    ).toBeNull();
    expect(
      root.querySelector('[data-pf-testid="pdf-highlight-dropdown"]')
    ).not.toBeNull();

    // 2nd Esc closes highlight dropdown!
    stack.handleKeyDown(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    );
    expect(
      root.querySelector('[data-pf-testid="pdf-highlight-dropdown"]')
    ).toBeNull();
  });
});

describe("Round-2 Deliverable 4: Exact-BBox PDF Dark Mode Image Protection", () => {
  it("extracts exact normalized image XObject bboxes from PDF.js operator list via CTM stack", () => {
    const opList = {
      fnArray: [
        DEFAULT_PDF_OPS.save,
        DEFAULT_PDF_OPS.transform,
        DEFAULT_PDF_OPS.paintImageXObject,
        DEFAULT_PDF_OPS.restore,
        DEFAULT_PDF_OPS.save,
        DEFAULT_PDF_OPS.transform,
        DEFAULT_PDF_OPS.paintInlineImageXObject,
        DEFAULT_PDF_OPS.restore,
      ],
      argsArray: [
        [],
        [200, 0, 0, 150, 50, 500], // x=[50..250], pdfY=[500..650] -> topY=[150..300] on 800h page
        ["img_he_stain"],
        [],
        [],
        [5, 0, 0, 5, 10, 10], // tiny 5x5 bullet icon -> should be filtered out!
        [{}],
        [],
      ],
    };
    const viewport = {
      width: 500,
      height: 800,
      transform: [1, 0, 0, -1, 0, 800],
    };
    const rects = extractImageXObjectBBoxes(opList, viewport);
    expect(rects).toHaveLength(1);
    expect(rects[0][0]).toBeCloseTo(0.1, 4);
    expect(rects[0][1]).toBeCloseTo(150 / 800, 4);
    expect(rects[0][2]).toBeCloseTo(0.5, 4);
    expect(rects[0][3]).toBeCloseTo(300 / 800, 4);
  });

  it("protects H&E histology at exact pixel edges while inverting Page-1 shaded light-gray vector Abstract box", () => {
    const w = 100;
    const h = 100;
    const data = new Uint8ClampedArray(w * h * 4);

    // Fill entire page with white paper
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = 255;
      data[i * 4 + 1] = 255;
      data[i * 4 + 2] = 255;
      data[i * 4 + 3] = 255;
    }

    // Paint Page-1 shaded light-gray vector Abstract box at x=[10..90), y=[10..35)
    for (let y = 10; y < 35; y++) {
      for (let x = 10; x < 90; x++) {
        const o = (y * w + x) * 4;
        data[o] = 236;
        data[o + 1] = 238;
        data[o + 2] = 240;
      }
    }

    // Paint H&E histology raster XObject at exact rect x=[20..60), y=[50..85)
    for (let y = 50; y < 85; y++) {
      for (let x = 20; x < 60; x++) {
        const o = (y * w + x) * 4;
        data[o] = 212; // eosin pink
        data[o + 1] = 98;
        data[o + 2] = 165;
      }
    }

    // Even if OCR mistakenly passed the vector Abstract box in preserveRects, flat gray must NOT be protected
    const protectedRects = resolveProtectedPixelRects(
      data,
      w,
      h,
      [[0.2, 0.5, 0.6, 0.85]], // exact image XObject from getOperatorList
      [[0.1, 0.1, 0.9, 0.35]] // flat gray abstract box -> rejected!
    );
    expect(protectedRects).toEqual([{ x0: 20, y0: 50, x1: 60, y1: 85 }]);

    applyOklabDarkModeToImageData(data, w, h, {
      imageRects: [[0.2, 0.5, 0.6, 0.85]],
      preserveRects: [[0.1, 0.1, 0.9, 0.35]],
    });

    // Inside exact H&E rect (including exact border pixel x=20,y=50 and x=59,y=84): untouched true-color!
    for (const [px, py] of [
      [20, 50],
      [40, 65],
      [59, 84],
    ]) {
      const o = (py * w + px) * 4;
      expect([data[o], data[o + 1], data[o + 2]]).toEqual([212, 98, 165]);
    }
    // 1 pixel outside H&E rect (x=19,y=50): inverted to dark paper!
    const outsideO = (50 * w + 19) * 4;
    expect(data[outsideO]).toBeLessThan(45);

    // Inside Page-1 shaded light-gray vector Abstract box (x=50,y=20): cleanly inverted to dark gray!
    const absO = (20 * w + 50) * 4;
    expect(data[absO]).toBeLessThan(70);
    expect(data[absO + 1]).toBeLessThan(70);
    expect(data[absO + 2]).toBeLessThan(70);
  });
});

describe("Round-2 Deliverable 5: Reconstruct 9-Tool Selection Mini-Bar & Darkroom Lightbox", () => {
  let host: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it("renders all 9 selection tools (5 colors incl. purple + underline + note + cite + ask-ai) and registers on LayerStack", async () => {
    const stack = new LayerStack();
    const onCreateAnnotation = vi.fn().mockResolvedValue([]);
    const onCopyCitation = vi.fn();
    const onAskAi = vi.fn();
    const ctrl = new ReconstructReaderController();

    await ctrl.mount(host, "RSNA99", {
      client: {
        reconstructRender: vi.fn().mockResolvedValue({
          paper_key: "RSNA99",
          source_kind: "jats_xml",
          html: "<!doctype html><html><body><figure><img src='fig1.png' alt='Fig 1'/></figure></body></html>",
          has_translation: true,
        }),
      },
      layerStack: stack,
      isZh: true,
      onCreateAnnotation,
      onCopyCitation,
      onAskAi,
    });

    const iframe = host.querySelector<HTMLIFrameElement>("iframe")!;
    const fakeWin = { postMessage: vi.fn() };
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeWin,
      configurable: true,
    });

    // Trigger pf:selection
    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWin as any,
        data: {
          type: "pf:selection",
          block_id: "b-42",
          page: 4,
          quote: "Safranin-O staining revealed proteoglycan loss",
          anchor_lang: "en",
          rect: { left: 100, top: 120, width: 140, height: 20 },
        },
      })
    );

    const bar = host.querySelector(
      '[data-pf-testid="reconstruct-selection-bar"]'
    )!;
    expect(bar).not.toBeNull();
    // 5 color swatches including purple
    for (const c of ["yellow", "green", "blue", "pink", "purple"]) {
      expect(
        bar.querySelector(`[data-pf-testid="reconstruct-hl-${c}"]`)
      ).not.toBeNull();
    }
    // + 4 action tools = 9 tools total
    expect(
      bar.querySelector('[data-pf-testid="reconstruct-sel-underline"]')
    ).not.toBeNull();
    expect(
      bar.querySelector('[data-pf-testid="reconstruct-sel-note"]')
    ).not.toBeNull();
    expect(
      bar.querySelector('[data-pf-testid="reconstruct-sel-cite"]')
    ).not.toBeNull();
    expect(
      bar.querySelector('[data-pf-testid="reconstruct-sel-ask-ai"]')
    ).not.toBeNull();

    // Open Darkroom Lightbox over the open selection bar (2 layers on LayerStack!)
    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWin as any,
        data: {
          type: "pf:figure-zoom",
          src: "app://local/fig1.png",
          caption: "Figure 1 — H&E Histology",
        },
      })
    );
    expect(ctrl.isLightboxOpen()).toBe(true);
    expect(
      host.querySelector('[data-pf-testid="reconstruct-lightbox"]')
    ).not.toBeNull();

    // 1st Esc closes ONLY the Darkroom Lightbox, leaving selection bar open!
    stack.handleKeyDown(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    );
    expect(ctrl.isLightboxOpen()).toBe(false);
    expect(
      host.querySelector('[data-pf-testid="reconstruct-selection-bar"]')
    ).not.toBeNull();

    // Test inline Add Note flow
    const noteBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="reconstruct-sel-note"]'
    )!;
    noteBtn.click();
    const noteInput = host.querySelector<HTMLInputElement>(
      '[data-pf-testid="reconstruct-note-input"]'
    )!;
    noteInput.value = "Key finding for Discussion";
    host
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="reconstruct-note-save"]'
      )!
      .click();
    expect(onCreateAnnotation).toHaveBeenCalledWith(
      expect.objectContaining({
        block_id: "b-42",
        page: 4,
        comment: "Key finding for Discussion",
      })
    );

    // Font scale adjustment
    expect(ctrl.adjustFontScale(0.1)).toBe(1.1);
    expect(ctrl.adjustFontScale(-0.2)).toBe(0.9);

    ctrl.unmount();
  });
});
