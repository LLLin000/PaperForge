import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
(globalThis as any).document = dom.window.document;
(globalThis as any).window = dom.window;
(globalThis as any).HTMLElement = dom.window.HTMLElement;
(globalThis as any).SVGElement = dom.window.SVGElement;
(globalThis as any).Node = dom.window.Node;

vi.mock("obsidian", () => ({
  Component: class {
    load() {}
    unload() {}
  },
  Notice: class {
    constructor(_msg: string) {}
  },
}));

import {
  PaperForgeBasesView,
  patchBaseColumnSizeYaml,
  type PaperForgeBasesHost,
} from "../src/views/paperforge-base-view";
import {
  PaperForgeFloatingOrb,
  ORB_RING_CENTER,
  ORB_RING_CIRCUMFERENCE,
  ORB_RING_RADIUS,
  computeOrbHaloGeometry,
  parseFetchInputEntries,
} from "../src/views/floating-orb";
import {
  PaperForgeClient,
  type BaseTableSnapshotDto,
} from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";
import { setLanguage } from "../src/i18n";

function makePtrEvent(type: string, clientX: number): Event {
  const Ctor = (dom.window as any).PointerEvent || dom.window.MouseEvent;
  return new Ctor(type, { bubbles: true, cancelable: true, clientX });
}

describe("PaperForgeBasesView — frozen-px column resizing", () => {
  let snapshot: BaseTableSnapshotDto;
  let host: PaperForgeBasesHost;
  let configStore: Record<string, unknown>;

  beforeEach(() => {
    setLanguage({} as any, "zh");
    configStore = {};
    snapshot = {
      seq: 1,
      updated_at: "2026-12-22T00:00:00Z",
      rows: {
        K1: {
          zotero_key: "K1",
          title: "Deep Learning in Radiology",
          first_author: "Lin",
          year: "2025",
          journal: "Radiology",
          impact_factor: "15.2",
          domain: "AI",
          has_pdf: true,
          do_ocr: false,
          analyze: false,
          ocr_status: "done",
          deep_reading_status: "pending",
          main_note_path: "Lit/AI/K1/K1.md",
          user_ann_count: 1,
          agent_ann_count: 2,
          memory_facet_count: 0,
          memory_updated_at: "",
          needs_diagnostic: false,
        },
      },
    };
    host = {
      app: {
        workspace: {
          on: () => ({}),
          offref: vi.fn(),
          openLinkText: vi.fn().mockResolvedValue(undefined),
        },
      } as any,
      getClient: () => ({}) as any,
      getBaseSnapshotCache: () => snapshot,
      refreshBaseSnapshot: vi.fn().mockResolvedValue(snapshot),
      isOcrRunningForKey: () => false,
      openPaperPdf: vi.fn().mockResolvedValue(undefined),
      requestOcrRun: vi.fn().mockResolvedValue(undefined),
      triggerManualSync: vi.fn(),
      openOcrDiagnostic: vi.fn(),
    };
  });

  function mountView(container: HTMLElement) {
    const view = new PaperForgeBasesView({} as any, container, host);
    (view as any).config = {
      get: (k: string) => configStore[k],
      set: (k: string, v: unknown) => {
        configStore[k] = v;
      },
      getOrder: () => [
        "note.title",
        "note.first_author",
        "note.year",
        "note.journal",
      ],
      getDisplayName: (id: string) => id.replace(/^note\./, ""),
    };
    (view as any).data = {
      data: [
        {
          file: { path: "Lit/AI/K1/K1.md", basename: "K1" },
          getValue: (propId: string) =>
            propId === "note.zotero_key"
              ? { data: "K1", toString: () => "K1" }
              : null,
        },
      ],
    };
    view.onload();
    view.onDataUpdated();
    return view;
  }

  it("freezes ALL sibling <col> widths to px on pointerdown and grows table width without squeezing left columns", () => {
    const container = dom.window.document.createElement("div");
    const view = mountView(container);

    const table = container.querySelector<HTMLTableElement>(
      "table.pf-base-table"
    )!;
    const cols = Array.from(
      table.querySelectorAll<HTMLElement>("colgroup col")
    );
    const ths = Array.from(table.querySelectorAll<HTMLElement>("thead th"));
    expect(cols.length).toBe(ths.length);
    expect(cols.length).toBeGreaterThanOrEqual(5); // checkbox + 4+ data columns

    // Mock rendered widths matching a realistic viewport
    const renderedWidths = cols.map((_, i) =>
      i === 0 ? 34 : i === 1 ? 300 : i === 2 ? 120 : i === 3 ? 58 : 160
    );
    const baseSum = renderedWidths.reduce((a, b) => a + b, 0);
    let leftCursor = 0;
    ths.forEach((th, i) => {
      const w = renderedWidths[i];
      const left = leftCursor;
      leftCursor += w;
      th.getBoundingClientRect = () =>
        ({
          left,
          right: left + w,
          top: 0,
          bottom: 32,
          width: w,
          height: 32,
          x: left,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
    });
    const wrap = container.querySelector<HTMLElement>(".pf-base-table-wrap")!;
    wrap.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 900,
        top: 0,
        bottom: 400,
        width: 900,
        height: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    // Drag the 2nd data column (`first_author`, col index 2, resizer index 1)
    const resizers = Array.from(
      container.querySelectorAll<HTMLElement>(".pf-base-col-resizer")
    );
    const authorResizer = resizers[1]; // `first_author` (startW = 120)
    authorResizer.dispatchEvent(makePtrEvent("pointerdown", 454));

    // ALL <col> elements frozen to exact px widths immediately
    expect(cols.map((c) => c.style.width)).toEqual(
      renderedWidths.map((w) => `${w}px`)
    );
    expect(table.style.width).toBe(`${baseSum}px`);

    // Guide line & floating pill appear cleanly
    const guide = container.querySelector<HTMLElement>(
      '[data-pf-testid="base-resize-guide"]'
    );
    const pill = container.querySelector<HTMLElement>(
      '[data-pf-testid="base-resize-pill"]'
    );
    expect(guide).not.toBeNull();
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain("120px");
    expect(pill?.textContent).toContain("锁定左侧列宽");

    // Drag right by +80px -> ONLY `first_author` changes (120 -> 200), table grows by +80px
    dom.window.document.dispatchEvent(makePtrEvent("pointermove", 534));
    expect(cols[0].style.width).toBe("34px");
    expect(cols[1].style.width).toBe("300px"); // left column untouched!
    expect(cols[2].style.width).toBe("200px"); // target column grew +80px
    for (let i = 3; i < cols.length; i++) {
      expect(cols[i].style.width).toBe(`${renderedWidths[i]}px`); // right siblings untouched!
    }
    expect(table.style.width).toBe(`${baseSum + 80}px`);
    expect(pill?.textContent).toContain("200px");

    // Pointerup removes overlay and persists full frozen px map
    dom.window.document.dispatchEvent(makePtrEvent("pointerup", 534));
    expect(
      container.querySelector('[data-pf-testid="base-resize-guide"]')
    ).toBeNull();
    expect(
      container.querySelector('[data-pf-testid="base-resize-pill"]')
    ).toBeNull();

    const saved = configStore.columnSize as Record<string, number>;
    expect(saved["note.title"]).toBe(300);
    expect(saved["note.first_author"]).toBe(200);
    expect(saved["note.year"]).toBe(58);
    expect(saved["note.journal"]).toBe(160);

    // Double-click resets only `first_author` width
    authorResizer.dispatchEvent(
      new dom.window.MouseEvent("dblclick", { bubbles: true, cancelable: true })
    );
    const afterReset = configStore.columnSize as Record<string, number>;
    expect(afterReset["note.first_author"]).toBeUndefined();
    expect(afterReset["note.title"]).toBe(300);
    expect(afterReset["note.journal"]).toBe(160);

    view.onunload();
  });

  it("restores pre-drag inline widths on pointercancel without persisting", () => {
    const container = dom.window.document.createElement("div");
    const view = mountView(container);
    const table = container.querySelector<HTMLTableElement>(
      "table.pf-base-table"
    )!;
    const cols = Array.from(
      table.querySelectorAll<HTMLElement>("colgroup col")
    );
    const prevCol1 = cols[1].style.width;
    const prevTableW = table.style.width;

    const resizer = container.querySelector<HTMLElement>(
      ".pf-base-col-resizer"
    )!;
    resizer.dispatchEvent(makePtrEvent("pointerdown", 100));
    dom.window.document.dispatchEvent(makePtrEvent("pointermove", 250));
    dom.window.document.dispatchEvent(makePtrEvent("pointercancel", 250));

    expect(cols[1].style.width).toBe(prevCol1);
    expect(table.style.width).toBe(prevTableW);
    expect(configStore.columnSize).toBeUndefined();
    view.onunload();
  });
});

describe("PaperForgeFloatingOrb — Precision Halo, Hover Peek, Fan-Out & Fetch Drawer", () => {
  let mount: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers();
    setLanguage({} as any, "zh");
    mount = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(mount);
  });

  afterEach(() => {
    vi.useRealTimers();
    mount.remove();
  });

  it("computes exact SVG halo arc geometry for 0%, 50%, and 100%", () => {
    const g0 = computeOrbHaloGeometry(0);
    expect(g0.clampedPct).toBe(0);
    expect(g0.dashOffset).toBeCloseTo(ORB_RING_CIRCUMFERENCE, 4);
    expect(g0.showTip).toBe(false);

    const g50 = computeOrbHaloGeometry(50);
    expect(g50.clampedPct).toBe(50);
    expect(g50.dashOffset).toBeCloseTo(ORB_RING_CIRCUMFERENCE / 2, 4);
    expect(g50.tipX).toBeCloseTo(ORB_RING_CENTER, 2);
    expect(g50.tipY).toBeCloseTo(ORB_RING_CENTER + ORB_RING_RADIUS, 2);
    expect(g50.showTip).toBe(true);

    const g100 = computeOrbHaloGeometry(120); // clamped to 100
    expect(g100.clampedPct).toBe(100);
    expect(g100.dashOffset).toBeCloseTo(0, 4);
    expect(g100.showTip).toBe(false);
  });

  it("parses DOIs, multi-line paste, BibTeX, and RIS payloads cleanly", () => {
    expect(
      parseFetchInputEntries("10.1000/xyz\n10.1000/XYZ\nPMID:12345678\n")
    ).toEqual(["10.1000/xyz", "PMID:12345678"]);

    expect(
      parseFetchInputEntries(`
        @article{k1,
          title = {Alpha Paper},
          doi = {10.1148/radiol.2025001}
        }
        @article{k2,
          title = {Beta Paper Without DOI}
        }
      `)
    ).toEqual(["10.1148/radiol.2025001", "Beta Paper Without DOI"]);

    expect(
      parseFetchInputEntries(
        "TY  - JOUR\nDO  - 10.1038/s41591-025-0001\nTI  - Nature Med\nER  -\n"
      )
    ).toEqual(["10.1038/s41591-025-0001"]);
  });

  it("handles idle, active halo progress, 600ms completion ripple, and hover peek pill", () => {
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getPaperCount: () => 186,
    });
    const root = orb.getElement();
    const peek = root.querySelector<HTMLElement>(
      '[data-pf-testid="floating-orb-hover-peek"]'
    )!;
    const anchor = root.querySelector<HTMLElement>(".pf-orb-anchor")!;
    const arc = root.querySelector<SVGCircleElement>(
      '[data-pf-testid="floating-orb-halo-arc"]'
    )!;
    const tip = root.querySelector<SVGCircleElement>(
      '[data-pf-testid="floating-orb-halo-tip"]'
    )!;
    const pctLabel = root.querySelector<HTMLElement>(
      '[data-pf-testid="floating-orb-pct"]'
    )!;

    // Idle state
    expect(root.getAttribute("data-tone")).toBe("ready");
    expect(peek.textContent).toContain("186 篇文献");
    expect(tip.classList.contains("is-visible")).toBe(false);

    // Hover peek glides left on pointerenter and hides on pointerleave
    anchor.dispatchEvent(new dom.window.Event("pointerenter"));
    expect(peek.classList.contains("is-peeking")).toBe(true);
    anchor.dispatchEvent(new dom.window.Event("pointerleave"));
    expect(peek.classList.contains("is-peeking")).toBe(false);

    // Active task at 50% (3/6)
    orb.update({
      tasks: [
        {
          kind: "ocr",
          label: "正在 OCR 解析",
          current: 3,
          total: 6,
        },
      ],
    });
    expect(root.getAttribute("data-tone")).toBe("active");
    expect(root.classList.contains("is-busy")).toBe(true);
    expect(Number(arc.getAttribute("stroke-dashoffset"))).toBeCloseTo(
      ORB_RING_CIRCUMFERENCE / 2,
      2
    );
    expect(tip.classList.contains("is-visible")).toBe(true);
    expect(pctLabel.textContent).toBe("50%");
    expect(peek.textContent).toContain("正在 OCR 解析");
    expect(peek.textContent).toContain("3/6 篇");
    expect(peek.textContent).toContain("50%");

    // Transition to complete triggers 600ms emerald ripple then settles
    orb.update({ tasks: [] });
    expect(root.classList.contains("is-complete-ripple")).toBe(true);
    expect(root.getAttribute("data-tone")).toBe("ready");
    vi.advanceTimersByTime(620);
    expect(root.classList.contains("is-complete-ripple")).toBe(false);

    orb.destroy();
  });

  it("fans out 3 buttons upward (4 with translate drawer on PDF view) and dismisses on Escape / outside click", () => {
    let isPdf = false;
    const snapState: any = {
      mode: "original",
      status: "none",
      pageCount: 5,
      cacheBytes: 16179,
      progressPct: 42,
      stage: "第 2/5 页",
      error: "HTTP 429",
      hasApiKey: true,
      hasTransBin: true,
      targetLang: "zh",
      fontPreset: "medium_serif",
      setMode: vi.fn(),
      startTranslate: vi.fn(),
      cancelTranslate: vi.fn(),
      setTargetLang: vi.fn(),
      setFontPreset: vi.fn(),
      openSettings: vi.fn(),
    };
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      isPdfViewActive: () => isPdf,
      getTranslationBridge: () => (isPdf ? snapState : null),
    });
    const root = orb.getElement();
    const btn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-btn"]'
    )!;

    btn.click();
    expect(orb.isOpen()).toBe(true);
    expect(root.classList.contains("is-open")).toBe(true);
    expect(root.querySelectorAll('[role="menuitem"]').length).toBe(3);
    expect(
      root.querySelector('[data-pf-testid="floating-orb-tool-translate"]')
    ).toBeNull();

    // Contextual translate tool appears when active view is PDF
    isPdf = true;
    orb.update();
    expect(root.querySelectorAll('[role="menuitem"]').length).toBe(4);
    const transTool = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-tool-translate"]'
    )!;
    expect(transTool.classList.contains("has-ready-dot")).toBe(false);
    transTool.click();
    expect(orb.getActivePopover()).toBe("translate");
    expect(
      root.querySelector('[data-pf-testid="floating-orb-translate-popover"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="orb-trans-status-badge"]')
        ?.textContent
    ).toContain("未翻译 · 5 页");

    // Clicking translated when status="none" MUST NOT call setMode or startTranslate; highlights strip
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-mode-translated"]'
      )!
      .click();
    expect(snapState.setMode).not.toHaveBeenCalled();
    expect(snapState.startTranslate).not.toHaveBeenCalled();
    expect(
      root
        .querySelector('[data-pf-testid="orb-trans-action-strip"]')
        ?.classList.contains("is-highlighted")
    ).toBe(true);

    // Explicit [开始翻译] triggers startTranslate({ force: false })
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-start-btn"]'
      )!
      .click();
    expect(snapState.startTranslate).toHaveBeenCalledWith({ force: false });

    // Translating state pulses dot & renders slim progress bar + cancel
    snapState.status = "translating";
    orb.update();
    expect(transTool.classList.contains("is-translating")).toBe(true);
    expect(
      root.querySelector('[data-pf-testid="orb-trans-status-badge"]')
        ?.textContent
    ).toContain("42%");
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-cancel-btn"]'
      )!
      .click();
    expect(snapState.cancelTranslate).toHaveBeenCalledTimes(1);

    // Missing API key prompts Settings
    snapState.status = "none";
    snapState.hasApiKey = false;
    orb.update();
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-settings-btn"]'
      )!
      .click();
    expect(snapState.openSettings).toHaveBeenCalledTimes(1);

    // Stale prompts force re-translate
    snapState.hasApiKey = true;
    snapState.status = "stale";
    orb.update();
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-start-btn"]'
      )!
      .click();
    expect(snapState.startTranslate).toHaveBeenLastCalledWith({ force: true });

    // Done state: emerald dot, instant mode flip, lang select, re-translate, settings
    snapState.status = "done";
    orb.update();
    expect(transTool.classList.contains("has-ready-dot")).toBe(true);
    expect(
      root.querySelector('[data-pf-testid="orb-trans-status-badge"]')
        ?.textContent
    ).toContain("15.8 KB");
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-mode-side_by_side"]'
      )!
      .click();
    expect(snapState.setMode).toHaveBeenCalledWith("side_by_side");
    const langSel = root.querySelector<HTMLSelectElement>(
      '[data-pf-testid="orb-trans-lang-select"]'
    )!;
    langSel.value = "ja";
    langSel.dispatchEvent(new dom.window.Event("change"));
    expect(snapState.setTargetLang).toHaveBeenCalledWith("ja");
    const fontSel = root.querySelector<HTMLSelectElement>(
      '[data-pf-testid="orb-trans-font-select"]'
    )!;
    expect(fontSel).not.toBeNull();
    expect(Array.from(fontSel.options).map((o) => o.textContent)).toEqual([
      "中宋",
      "思源",
      "宋体",
      "等线",
    ]);
    fontSel.value = "modern_sans";
    fontSel.dispatchEvent(new dom.window.Event("change"));
    expect(snapState.setFontPreset).toHaveBeenCalledWith("modern_sans");
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-retranslate-btn"]'
      )!
      .click();
    expect(snapState.startTranslate).toHaveBeenLastCalledWith({ force: true });

    // Dismiss popover then menu with Escape
    dom.window.document.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    expect(orb.getActivePopover()).toBeNull();
    expect(orb.isOpen()).toBe(true);
    dom.window.document.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    expect(orb.isOpen()).toBe(false);

    // Re-open and dismiss via outside pointerdown
    btn.click();
    expect(orb.isOpen()).toBe(true);
    dom.window.document.body.dispatchEvent(makePtrEvent("pointerdown", 10));
    expect(orb.isOpen()).toBe(false);

    orb.destroy();
  });

  it("pre-selects Zotero collection and dispatches nativeFetchRun with honest status classification", async () => {
    vi.useRealTimers();
    const nativeFetchStatus = vi.fn().mockResolvedValue({
      available: true,
      program: "/usr/local/bin/paperforge-fetch",
      chrome_session_ready: true,
    });
    const getOrgTree = vi.fn().mockResolvedValue({
      folders: [
        { id: "f1", name: "HCC 影像组学", parent_id: null },
        { id: "f2", name: "多参数 MRI", parent_id: "f1" },
      ],
    });
    const nativeFetchRun = vi
      .fn()
      .mockResolvedValueOnce({
        query: "10.1000/oa-paper",
        zotero_collection: "PaperForge",
        auto_sync: false,
        synced: false,
        resolved_zotero_key: "ZKEY_OA_1",
        assigned_folder_id: "f2",
        fetch: { status: "OK", source: "PMC OA", title: "OA Trial Paper" },
      })
      .mockResolvedValueOnce({
        query: "10.1000/paywall-paper",
        zotero_collection: "PaperForge",
        auto_sync: false,
        synced: false,
        fetch: { status: "NEEDS_LOGIN", source: "Chrome 机构" },
      });

    const onOpenChrome = vi.fn();
    const onFetchBatchComplete = vi.fn();
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getOrgTree,
      getActiveOrgFolderId: () => "f2",
      getInboxCollectionName: () => "pf-inbox",
      getClient: () =>
        ({
          nativeFetchStatus,
          nativeFetchRun,
        }) as unknown as PaperForgeClient,
      onOpenChrome,
      onFetchBatchComplete,
    });

    orb.openPopover("fetch");
    await vi.waitFor(() => {
      expect(getOrgTree).toHaveBeenCalledTimes(1);
      expect(nativeFetchStatus).toHaveBeenCalledTimes(1);
    });

    const root = orb.getElement();
    const chromeStatus = root.querySelector<HTMLElement>(
      '[data-pf-testid="floating-orb-chrome-status"]'
    )!;
    await vi.waitFor(() => {
      expect(chromeStatus.textContent).toContain("Chrome 会话就绪");
    });

    const select = root.querySelector<HTMLSelectElement>(
      '[data-pf-testid="floating-orb-fetch-project"]'
    )!;
    expect(select.value).toBe("f2");
    expect(select.textContent).toContain("暂存收件箱（Inbox）");
    expect(select.textContent).toContain("HCC 影像组学");
    expect(select.textContent).toContain("└ 多参数 MRI");

    const hint = root.querySelector<HTMLElement>(
      '[data-pf-testid="floating-orb-fetch-hint"]'
    )!;
    expect(hint.textContent).toContain("pf-inbox");

    const input = root.querySelector<HTMLTextAreaElement>(
      '[data-pf-testid="floating-orb-fetch-input"]'
    )!;
    const submit = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-fetch-submit"]'
    )!;
    input.value = "10.1000/oa-paper\n10.1000/paywall-paper";
    submit.click();

    await vi.waitFor(() => {
      expect(nativeFetchRun).toHaveBeenCalledTimes(2);
    });

    expect(nativeFetchRun).toHaveBeenNthCalledWith(1, "10.1000/oa-paper", {
      zoteroCollection: "pf-inbox",
      autoSync: false,
      orgFolderId: "f2",
      browser: true,
      interactive: true,
    });
    expect(onFetchBatchComplete).toHaveBeenCalledTimes(1);
    expect(onFetchBatchComplete).toHaveBeenCalledWith({
      resolvedKeys: ["ZKEY_OA_1"],
      orgFolderId: "f2",
      queries: ["10.1000/oa-paper"],
      needsSync: true,
    });

    const queueText =
      root.querySelector('[data-pf-testid="floating-orb-fetch-queue"]')
        ?.textContent ?? "";
    expect(queueText).toContain("OA Trial Paper");
    expect(queueText).toContain("PMC OA");
    expect(queueText).toContain("已入库并归入项目");
    expect(queueText).toContain("需登录");

    // Click inline "打开 Chrome" button
    const chromeBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-fetch-queue"] .pf-orb-inline-link'
    )!;
    chromeBtn.click();
    expect(onOpenChrome).toHaveBeenCalledTimes(1);

    orb.destroy();
  });

  it("morphs orb into search bar, runs nativeEmbedSearch, and jumps with pdf_anchor on hit click", async () => {
    vi.useRealTimers();
    const nativeEmbedSearch = vi.fn().mockResolvedValue({
      query: "radgraph",
      mode: "hybrid",
      expanded_variants: [],
      duration_ms: 1.4,
      hits: [
        {
          doc_id: "ABCD1234",
          unit_id: "u-9",
          kind: "body",
          section_path: "Results",
          page: 4,
          block_id: "b-19",
          text: "RadGraph F1 improved significantly on the external test set.",
          score: 0.91,
          metadata: {
            title: "Clinical LLM Audit",
            first_author: "Lin",
            year: "2025",
            journal: "Radiology",
          },
        },
      ],
    });
    const onOpenPaper = vi.fn();

    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getClient: () => ({ nativeEmbedSearch }) as unknown as PaperForgeClient,
      onOpenPaper,
    });

    orb.openMenu();
    orb
      .getElement()
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-tool-search"]'
      )!
      .click();

    expect(orb.isMorphSearchOpen()).toBe(true);
    expect(orb.getElement().classList.contains("is-morph-search")).toBe(true);

    const input = orb
      .getElement()
      .querySelector<HTMLInputElement>(
        '[data-pf-testid="floating-orb-morph-input"]'
      )!;
    input.value = "radgraph";
    input.dispatchEvent(new dom.window.Event("input"));

    await vi.waitFor(() => {
      expect(nativeEmbedSearch).toHaveBeenCalledWith("radgraph", {
        mode: "hybrid",
        limit: 8,
      });
      expect(
        orb.getElement().querySelector(".pf-orb-morph-hit")
      ).not.toBeNull();
    });

    expect(
      orb.getElement().querySelector(".pf-orb-morph-latency")?.textContent
    ).toBe("1.4 ms");
    expect(
      orb.getElement().querySelector(".pf-orb-morph-meta")?.textContent
    ).toContain("Lin · 2025 · Radiology");
    orb
      .getElement()
      .querySelector<HTMLButtonElement>(".pf-orb-morph-hit")!
      .click();
    expect(onOpenPaper).toHaveBeenCalledWith("ABCD1234", {
      target: "note",
      page: 4,
      unitId: "u-9",
      pdfAnchor: { page: 4, anchor_id: "u-9", block_id: "b-19" },
    });

    orb.destroy();
  });

  it("supports toggleMorphSearch, extensible engines pill, and full keyboard navigation (Arrow/Enter/Ctrl+Enter/Alt+Enter/Shift+Enter/Escape)", async () => {
    vi.useRealTimers();
    const onOpenPaper = vi.fn();
    const onCopyCitation = vi.fn().mockResolvedValue(true);
    const pubmedSearch = vi.fn().mockResolvedValue([
      {
        key: "PM1",
        title: "PubMed Result",
        firstAuthor: "Chen",
        year: "2026",
        badge: "PubMed",
      },
    ]);

    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getSearchItems: () => [
        {
          key: "K1",
          title: "Alpha Paper",
          firstAuthor: "Lin",
          year: "2025",
          journal: "Radiology",
          citekey: "lin2025alpha",
        },
        {
          key: "K2",
          title: "Beta Paper",
          firstAuthor: "Wang",
          year: "2024",
          journal: "Nature Med",
          citekey: "wang2024beta",
        },
      ],
      searchEngines: [
        { id: "library", label: "库内", labelEn: "Library" },
        {
          id: "pubmed",
          label: "PubMed",
          labelEn: "PubMed",
          search: pubmedSearch,
        },
      ],
      onOpenPaper,
      onCopyCitation,
    });

    // Toggle open
    orb.toggleMorphSearch();
    expect(orb.isMorphSearchOpen()).toBe(true);
    const root = orb.getElement();
    const input = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="floating-orb-morph-input"]'
    )!;
    const engBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-morph-engine"]'
    )!;
    expect(engBtn.textContent).toBe("库内");
    expect(root.querySelectorAll(".pf-orb-morph-hit").length).toBe(2);

    // ArrowDown -> select second item -> Shift+Enter copies citation without closing
    input.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
      })
    );
    expect(
      root
        .querySelectorAll(".pf-orb-morph-hit")[1]
        .classList.contains("is-selected")
    ).toBe(true);
    input.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey: true,
        bubbles: true,
      })
    );
    await vi.waitFor(() => {
      expect(onCopyCitation).toHaveBeenCalledWith(
        expect.objectContaining({ key: "K2" })
      );
    });
    expect(orb.isMorphSearchOpen()).toBe(true);

    // Ctrl+Enter -> open PDF & retract
    input.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
      })
    );
    expect(onOpenPaper).toHaveBeenLastCalledWith(
      "K2",
      expect.objectContaining({ target: "pdf" })
    );
    expect(orb.isMorphSearchOpen()).toBe(false);

    // Re-open -> Alt+Enter -> open Split & retract
    orb.openMorphSearch();
    input.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "Enter",
        altKey: true,
        bubbles: true,
      })
    );
    expect(onOpenPaper).toHaveBeenLastCalledWith(
      "K1",
      expect.objectContaining({ target: "split" })
    );

    // Switch engine pill -> PubMed custom search
    orb.openMorphSearch();
    engBtn.click();
    expect(engBtn.textContent).toBe("PubMed");
    await vi.waitFor(() => {
      expect(pubmedSearch).toHaveBeenCalledWith("");
      expect(
        root.querySelector('[data-pf-testid="floating-orb-morph-hit-PM1"]')
      ).not.toBeNull();
    });

    // Escape retracts smoothly
    input.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    expect(orb.isMorphSearchOpen()).toBe(false);
    expect(root.classList.contains("is-morph-closing")).toBe(true);

    orb.destroy();
  });

  it("v2.1.2: capture-phase keydown stops Ctrl+Enter bubbling, guards IME composition, and wires @ deep evidence search", async () => {
    vi.useRealTimers();
    const onOpenPaper = vi.fn();
    const nativeEmbedSearch = vi.fn().mockResolvedValue({
      status: "succeeded",
      duration_ms: 4.2,
      hits: [
        {
          doc_id: "ROTATOR1",
          unit_id: "u-9",
          block_id: "b-4",
          page: 7,
          score: 0.94,
          text: "Full-thickness rotator cuff tear showed significantly higher fatty infiltration on MRI.",
          metadata: {
            title: "Rotator Cuff MRI Findings",
            first_author: "Zhang",
            year: "2026",
            journal: "Radiology",
          },
        },
      ],
    });
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getClient: () =>
        ({
          nativeEmbedSearch,
        }) as unknown as import("../src/client/paperforge-client").PaperForgeClient,
      getSearchItems: () => [
        {
          key: "TITLE_ONLY",
          title: "Unrelated Local Paper",
          firstAuthor: "Li",
          year: "2025",
        },
      ],
      onOpenPaper,
    });

    orb.openMorphSearch();
    const root = orb.getElement();
    const input = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="floating-orb-morph-input"]'
    )!;
    const engBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-morph-engine"]'
    )!;

    // Hint copy check
    expect(input.placeholder).toContain("空格多词搜索");
    expect(input.placeholder).toContain("@");
    expect(root.querySelector(".pf-orb-morph-footer")?.textContent).toContain(
      "@ 深度检索"
    );

    // IME composing / keyCode 229 guard must NOT activate or close
    const imeEvent = new dom.window.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imeEvent, "isComposing", { value: true });
    input.focus();
    input.dispatchEvent(imeEvent);
    expect(onOpenPaper).not.toHaveBeenCalled();
    expect(orb.isMorphSearchOpen()).toBe(true);

    const ime229 = new dom.window.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ime229, "keyCode", { value: 229 });
    input.dispatchEvent(ime229);
    expect(orb.isMorphSearchOpen()).toBe(true);

    // `@` prefix toggles deep evidence search & renders .pf-orb-morph-snippet + page badge
    input.value = "@rotator cuff MRI";
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));

    await vi.waitFor(() => {
      expect(engBtn.textContent).toBe("@ 深度");
      expect(engBtn.classList.contains("is-deep")).toBe(true);
      expect(nativeEmbedSearch).toHaveBeenCalledWith("rotator cuff MRI", {
        mode: "hybrid",
        limit: 10,
      });
      const snippet = root.querySelector(".pf-orb-morph-snippet");
      expect(snippet?.textContent).toContain(
        "Full-thickness rotator cuff tear"
      );
      expect(root.querySelector(".pf-orb-morph-badge")?.textContent).toBe(
        "p.7"
      );
    });

    // Bubble-phase global listener (simulating Obsidian toggle-checklist hotkey) must NEVER fire
    const bubbleSpy = vi.fn();
    dom.window.document.addEventListener("keydown", bubbleSpy);
    try {
      const ctrlEnter = new dom.window.KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(ctrlEnter);
      expect(ctrlEnter.defaultPrevented).toBe(true);
      expect(bubbleSpy).not.toHaveBeenCalled();
      expect(onOpenPaper).toHaveBeenCalledWith(
        "ROTATOR1",
        expect.objectContaining({ target: "pdf", page: 7 })
      );
    } finally {
      dom.window.document.removeEventListener("keydown", bubbleSpy);
    }

    // Re-open in deep mode: plain Enter on a paged hit also jumps directly to PDF page!
    orb.openMorphSearch("@rotator cuff MRI");
    await vi.waitFor(() => {
      expect(root.querySelector(".pf-orb-morph-snippet")).not.toBeNull();
    });
    input.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      })
    );
    expect(onOpenPaper).toHaveBeenLastCalledWith(
      "ROTATOR1",
      expect.objectContaining({ target: "pdf", page: 7 })
    );

    orb.destroy();
  });

  it("QA O1/O2: refreshes project tree on reopen, supports openTool(fetch, orgFolderId), batch stop/retry/clear, and switches fetch -> search popover cleanly", async () => {
    vi.useRealTimers();
    const nativeFetchStatus = vi.fn().mockResolvedValue({
      available: true,
      chrome_session_ready: false,
    });
    const getOrgTree = vi
      .fn()
      .mockResolvedValueOnce({ folders: [] })
      .mockResolvedValue({
        folders: [
          { id: "p_mri", name: "MRI 组学", parent_id: null },
          { id: "p_cx", name: "宫颈癌", parent_id: "p_mri" },
        ],
      });
    let releaseFirstFetch: ((val: unknown) => void) | null = null;
    const nativeFetchRun = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirstFetch = resolve;
          })
      )
      .mockResolvedValueOnce({
        query: "10.1000/second-retry",
        zotero_collection: "PaperForge",
        auto_sync: false,
        synced: false,
        local_pdf_archived: true,
        zotero_status: "staged_locally",
        fetch: { status: "OK", source: "OA", title: "Retried Staged Paper" },
      });
    const onFetchBatchComplete = vi.fn();
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getOrgTree,
      onFetchBatchComplete,
      getClient: () =>
        ({
          nativeFetchStatus,
          nativeFetchRun,
          nativeEmbedSearch: vi.fn().mockResolvedValue({
            query: "mri",
            mode: "hybrid",
            expanded_variants: [],
            hits: [],
          }),
        }) as unknown as PaperForgeClient,
    });

    // First open gets empty project folders
    orb.openPopover("fetch");
    await vi.waitFor(() => {
      expect(getOrgTree).toHaveBeenCalledTimes(1);
      expect(
        orb
          .getElement()
          .querySelector('[data-pf-testid="floating-orb-chrome-status"]')
          ?.textContent
      ).toContain("Chrome 需登录");
    });
    expect(orb.getElement().classList.contains("has-popover")).toBe(true);

    // Switch directly from fetch popover to morph search bar via fan-out button
    orb
      .getElement()
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-tool-search"]'
      )!
      .click();
    expect(orb.isMorphSearchOpen()).toBe(true);
    expect(orb.getActivePopover()).toBeNull();
    expect(
      orb
        .getElement()
        .querySelector('[data-pf-testid="floating-orb-morph-bar"]')
    ).not.toBeNull();

    // Re-open fetch via openTool targeting project p_cx -> refreshes project tree & selects p_cx
    orb.openTool("fetch", { orgFolderId: "p_cx" });
    await vi.waitFor(() => {
      expect(getOrgTree).toHaveBeenCalledTimes(2);
      const sel = orb
        .getElement()
        .querySelector<HTMLSelectElement>(
          '[data-pf-testid="floating-orb-fetch-project"]'
        )!;
      expect(sel.textContent).toContain("MRI 组学");
      expect(sel.textContent).toContain("└ 宫颈癌");
      expect(sel.value).toBe("p_cx");
    });

    // Dispatch 2-item batch, click 停止 while item 1 is in flight -> cancels item 2 cleanly
    const input = orb
      .getElement()
      .querySelector<HTMLTextAreaElement>(
        '[data-pf-testid="floating-orb-fetch-input"]'
      )!;
    const submit = orb
      .getElement()
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-fetch-submit"]'
      )!;
    input.value = "10.1000/first-item\n10.1000/second-retry";
    submit.click();

    await vi.waitFor(() => {
      expect(
        orb
          .getElement()
          .querySelector('[data-pf-testid="floating-orb-fetch-cancel"]')
      ).not.toBeNull();
    });
    orb
      .getElement()
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-fetch-cancel"]'
      )!
      .click();
    releaseFirstFetch?.({
      query: "10.1000/first-item",
      zotero_collection: "PaperForge",
      auto_sync: false,
      synced: false,
      resolved_zotero_key: "ZK1",
      fetch: { status: "OK", source: "OA", title: "First Done Paper" },
    });

    await vi.waitFor(() => {
      expect(
        orb
          .getElement()
          .querySelector('[data-pf-testid="floating-orb-fetch-retry-failed"]')
      ).not.toBeNull();
    });
    expect(nativeFetchRun).toHaveBeenCalledTimes(1);

    // Click 重试失败项 (1) -> runs the cancelled 2nd item and classifies staged_locally
    orb
      .getElement()
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-fetch-retry-failed"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(nativeFetchRun).toHaveBeenCalledTimes(2);
      expect(
        orb
          .getElement()
          .querySelector('[data-pf-testid="floating-orb-fetch-queue"]')
          ?.textContent
      ).toContain("已本地归档 · Zotero 离线");
    });

    // Click 清空已完成 -> clears done items cleanly
    orb
      .getElement()
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-fetch-clear-done"]'
      )!
      .click();
    expect(orb.getElement().querySelectorAll(".pf-orb-fetch-row").length).toBe(
      0
    );

    orb.closePopover();
    expect(orb.getElement().classList.contains("has-popover")).toBe(false);
    orb.destroy();
  });

  it("CSS contract: custom PaperForge button selectors beat Obsidian button:not(.clickable-icon) (0,1,1) and reset box-shadow", () => {
    const fs = require("fs");
    const path = require("path");
    const css: string = fs.readFileSync(
      path.resolve(__dirname, "../styles.css"),
      "utf-8"
    );
    expect(css).not.toMatch(/!important/i);
    for (const sel of [
      ".pf-orb-root button.pf-orb-btn",
      ".pf-orb-root button.pf-orb-tool-btn",
      ".pf-orb-root button.pf-orb-fetch-submit",
      ".pf-orb-root button.pf-orb-inline-link",
      ".pf-orb-root button.pf-orb-search-hit",
      ".pf-orb-root button.pf-orb-trans-mode-btn",
      ".pf-orb-root button.pf-orb-trans-action-btn",
      ".pf-orb-root button.pf-orb-trans-icon-btn",
      ".pf-settings-scope button.pf-set-seg-btn",
      ".pf-settings-scope button.pf-set-btn",
      ".pf-settings-scope button.pf-set-chip",
      ".pf-trans-mode-toggle button.pf-trans-mode-btn",
      ".pf-companion-lens-chips button.pf-companion-lens-chip",
      ".pf-companion-ann-actions button.pf-companion-ann-action-btn",
      ".pf-companion-lens-panel button.pf-companion-outline-row",
      ".pf-base-view-root button.pf-base-filter-pill",
      ".pf-base-view-root button.pf-base-load-more-btn",
      ".pf-base-table button.pf-base-inline-edit-btn",
    ]) {
      expect(css).toContain(sel);
    }
    const toolBtnMatch = css.match(
      /\.pf-orb-root button\.pf-orb-tool-btn\s*\{([^}]*)\}/
    );
    expect(toolBtnMatch).not.toBeNull();
    expect(toolBtnMatch![1]).toContain("box-shadow: none");
    expect(toolBtnMatch![1]).toContain("background-color: transparent");
    expect(toolBtnMatch![1]).toContain("height: auto");
    expect(toolBtnMatch![1]).toContain("border-radius: 0");
    // Silky liquid motion contracts
    expect(css).toContain("@keyframes pf-orb-popover-in");
    expect(css).toContain("@keyframes pf-orb-morph-in");
    expect(css).toContain("@keyframes pf-orb-morph-out");
    expect(css).toContain(".pf-orb-root button.pf-orb-morph-engine");
    expect(css).toContain(".pf-orb-root button.pf-orb-morph-close");
    expect(css).toContain(".pf-orb-root button.pf-orb-morph-hit");
    expect(css).toContain(".pf-orb-root:not(.is-open) button.pf-orb-tool-btn");
    expect(css).toContain("var(--pf-orb-stagger-max");
    expect(css).toContain(".pf-orb-root.is-open .pf-orb-tool-tip");
    expect(css).toContain(".pf-orb-tool-btn:hover .pf-orb-tool-circle");
    expect(css).toContain(".pf-orb-tool-btn:active .pf-orb-tool-circle");
  });

  it("preserves exact fan-out button DOM node identity across openMenu/closeMenu/openPopover/closePopover", () => {
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getClient: () =>
        ({
          nativeFetchStatus: vi.fn().mockResolvedValue({
            available: true,
            chrome_session_ready: true,
          }),
          nativeZoteroCollections: vi.fn().mockResolvedValue({
            found: true,
            snapshot_mode: "lock_free_ro",
            zotero_data_dir: "",
            total_papers: 0,
            count: 0,
            collections: [],
          }),
        }) as unknown as PaperForgeClient,
    });
    const root = orb.getElement();
    const initialButtons = Array.from(
      root.querySelectorAll<HTMLButtonElement>("button.pf-orb-tool-btn")
    );
    expect(initialButtons.length).toBe(3);
    expect(
      initialButtons[0].style.getPropertyValue("--pf-orb-stagger-max")
    ).toBe("2");

    orb.openMenu();
    const openButtons = Array.from(
      root.querySelectorAll<HTMLButtonElement>("button.pf-orb-tool-btn")
    );
    expect(openButtons.length).toBe(3);
    openButtons.forEach((btn, i) => {
      expect(btn).toBe(initialButtons[i]);
    });

    orb.openPopover("fetch");
    const fetchButtons = Array.from(
      root.querySelectorAll<HTMLButtonElement>("button.pf-orb-tool-btn")
    );
    fetchButtons.forEach((btn, i) => {
      expect(btn).toBe(initialButtons[i]);
    });
    expect(
      root
        .querySelector('[data-pf-testid="floating-orb-tool-fetch"]')!
        .classList.contains("is-active")
    ).toBe(true);

    orb.closePopover();
    expect(
      root
        .querySelector('[data-pf-testid="floating-orb-tool-fetch"]')!
        .classList.contains("is-active")
    ).toBe(false);

    orb.closeMenu();
    const closedButtons = Array.from(
      root.querySelectorAll<HTMLButtonElement>("button.pf-orb-tool-btn")
    );
    expect(closedButtons.length).toBe(3);
    closedButtons.forEach((btn, i) => {
      expect(btn).toBe(initialButtons[i]);
    });

    orb.destroy();
  });
});

describe("PaperForgeClient — native.trans.* & native.fetch.* companion RPCs", () => {
  function makeClient(
    rpcImpl: (payload: Record<string, unknown>) => Promise<string>
  ) {
    const transport: Transport = {
      execute: vi.fn(),
      stream: vi.fn(),
      rpc: vi.fn(rpcImpl),
      getVaultPath: () => "/vault/demo",
    } as unknown as Transport;
    return {
      client: new PaperForgeClient({ transport, vaultPath: "/vault/demo" }),
      rpc: transport.rpc as ReturnType<typeof vi.fn>,
    };
  }

  it("parses nativeTransStatus and falls back to null on errors", async () => {
    const ok = makeClient(async () =>
      JSON.stringify({
        ok: true,
        data: { available: true, program: "/bin/paperforge-trans" },
      })
    );
    await expect(ok.client.nativeTransStatus()).resolves.toEqual({
      available: true,
      program: "/bin/paperforge-trans",
    });
    expect(ok.rpc).toHaveBeenCalledWith({ op: "native.trans.status" }, 5000);

    const err = makeClient(async () => {
      throw new Error("boom");
    });
    await expect(err.client.nativeTransStatus()).resolves.toBeNull();

    const noRpc = new PaperForgeClient({
      transport: { execute: vi.fn(), stream: vi.fn() } as unknown as Transport,
    });
    await expect(noRpc.nativeTransStatus()).resolves.toBeNull();
  });

  it("parses nativeTransLayout and sends exact RPC parameters", async () => {
    const { client, rpc } = makeClient(async () =>
      JSON.stringify({
        ok: true,
        data: {
          cached: true,
          paper_key: "KEY1",
          target_lang: "zh",
          cache_path: "/vault/demo/.pf/trans-layout.zh.json",
          layout: {
            schema_version: 1,
            page_count: 10,
            translated_pages: [1, 2],
            blocks: [{ block_id: "b1", page: 1, target_text: "译文" }],
          },
        },
      })
    );

    const res = await client.nativeTransLayout("KEY1", {
      pages: [1, 2],
      targetLang: "zh",
      force: true,
    });
    expect(rpc).toHaveBeenCalledWith(
      {
        op: "native.trans.layout",
        vault: "/vault/demo",
        paper_key: "KEY1",
        pages: [1, 2],
        target_lang: "zh",
        force: true,
      },
      120000
    );
    expect(res?.cached).toBe(true);
    expect(res?.layout.blocks).toHaveLength(1);

    await expect(client.nativeTransLayout("   ")).resolves.toBeNull();

    const failed = makeClient(async () =>
      JSON.stringify({ ok: false, error: { code: "TRANS_UNAVAILABLE" } })
    );
    await expect(failed.client.nativeTransLayout("KEY1")).resolves.toBeNull();
  });

  it("parses nativeFetchStatus and nativeFetchRun with null fallback on older daemons", async () => {
    const { client, rpc } = makeClient(async (payload) => {
      if (payload.op === "native.fetch.status") {
        return JSON.stringify({
          ok: true,
          data: {
            available: true,
            program: "/bin/paperforge-fetch",
            chrome_session_ready: false,
          },
        });
      }
      return JSON.stringify({
        ok: true,
        data: {
          query: "10.1000/test",
          zotero_collection: "PaperForge Inbox",
          auto_sync: true,
          synced: true,
          fetch: { status: "OK", source: "PMC OA" },
          sync: { exit_code: 0 },
        },
      });
    });

    await expect(client.nativeFetchStatus()).resolves.toEqual({
      available: true,
      program: "/bin/paperforge-fetch",
      chrome_session_ready: false,
    });

    const run = await client.nativeFetchRun("10.1000/test", {
      zoteroCollection: "PaperForge Inbox",
      autoSync: true,
    });
    expect(rpc).toHaveBeenLastCalledWith(
      {
        op: "native.fetch.run",
        vault: "/vault/demo",
        query: "10.1000/test",
        zotero_collection: "PaperForge Inbox",
        auto_sync: true,
      },
      180000
    );
    expect(run?.synced).toBe(true);
    expect(run?.fetch).toEqual({ status: "OK", source: "PMC OA" });

    await expect(client.nativeFetchRun("")).resolves.toBeNull();

    const badJson = makeClient(async () => "not-json");
    await expect(badJson.client.nativeFetchStatus()).resolves.toBeNull();
    await expect(
      badJson.client.nativeFetchRun("10.1000/test")
    ).resolves.toBeNull();
  });
});

describe("R3 regression: Base raw file filtering & columnSize YAML persistence", () => {
  it("excludes raw .pdf, .jsonl, and unkeyed sidecar notes while keeping real papers", () => {
    const container = dom.window.document.createElement("div");
    const snapshot: BaseTableSnapshotDto = {
      seq: 1,
      updated_at: "2026-12-22T00:00:00Z",
      rows: {
        K1: {
          zotero_key: "K1",
          title: "AlphaFold",
          first_author: "Jumper",
          year: "2021",
          journal: "Nature",
          impact_factor: "60",
          domain: "AI",
          has_pdf: true,
          do_ocr: false,
          analyze: false,
          ocr_status: "done",
          deep_reading_status: "pending",
          main_note_path: "Lit/AI/K1/AlphaFold.md",
          user_ann_count: 0,
          agent_ann_count: 0,
          memory_facet_count: 0,
          memory_updated_at: "",
          needs_diagnostic: false,
        },
      },
    };
    const host: PaperForgeBasesHost = {
      app: {
        workspace: {
          on: () => ({}),
          offref: vi.fn(),
          openLinkText: vi.fn().mockResolvedValue(undefined),
        },
      } as any,
      getClient: () => ({}) as any,
      getBaseSnapshotCache: () => snapshot,
      refreshBaseSnapshot: vi.fn().mockResolvedValue(snapshot),
      isOcrRunningForKey: () => false,
      openPaperPdf: vi.fn().mockResolvedValue(undefined),
      requestOcrRun: vi.fn().mockResolvedValue(undefined),
      triggerManualSync: vi.fn(),
      openOcrDiagnostic: vi.fn(),
    };
    const view = new PaperForgeBasesView({} as any, container, host);
    (view as any).config = {
      get: () => undefined,
      set: vi.fn(),
      getOrder: () => ["note.title", "note.year"],
      getDisplayName: (id: string) => id,
    };
    (view as any).data = {
      data: [
        {
          file: {
            path: "Lit/AI/K1/AlphaFold.md",
            basename: "AlphaFold",
            extension: "md",
          },
          getValue: (p: string) =>
            p === "note.zotero_key"
              ? { data: "K1", toString: () => "K1" }
              : null,
        },
        {
          file: {
            path: "Lit/AI/K1/af2_full.pdf",
            basename: "af2_full",
            extension: "pdf",
          },
          getValue: () => null,
        },
        {
          file: {
            path: "Lit/AI/K1/annotations.md",
            basename: "annotations",
            extension: "md",
          },
          getValue: () => null,
        },
        {
          file: {
            path: "Lit/AI/K1/annotations.jsonl",
            basename: "annotations",
            extension: "jsonl",
          },
          getValue: () => null,
        },
      ],
    };
    view.onload();
    view.onDataUpdated();

    const rows = container.querySelectorAll("tbody tr.pf-base-row");
    expect(rows).toHaveLength(1);
    expect(container.textContent).toContain("AlphaFold");
    expect(container.textContent).not.toContain("af2_full");
    expect(container.textContent).not.toContain("annotations.jsonl");
    view.onunload();
  });

  it("patches columnSize YAML in the matching view idempotently while preserving filters", () => {
    const src = [
      "filters:",
      "  and:",
      '    - file.inFolder("Literature")',
      '    - file.ext == "md"',
      "views:",
      "  - type: paperforge-table",
      '    name: "文献库"',
      "    order:",
      "      - note.title",
      "      - note.year",
      "  - type: table",
      '    name: "其他视图"',
    ].join("\n");
    const updated = patchBaseColumnSizeYaml(src, "文献库", {
      "note.year": 178,
      "note.title": 300,
    });
    expect(updated).toContain('    - file.ext == "md"');
    expect(updated).toContain("    columnSize:");
    expect(updated).toContain("      note.title: 300");
    expect(updated).toContain("      note.year: 178");
    expect(updated).toContain('    name: "其他视图"');
    // Idempotent second call returns identical string
    expect(
      patchBaseColumnSizeYaml(updated, "文献库", {
        "note.title": 300,
        "note.year": 178,
      })
    ).toBe(updated);
    // Clearing columnSize removes the block cleanly
    const cleared = patchBaseColumnSizeYaml(updated, "文献库", {});
    expect(cleared).not.toContain("columnSize:");
  });
});

describe("Context-Aware Adaptive Floating Toolbox & Round-5 QA polishes", () => {
  let mount: HTMLElement;

  beforeEach(() => {
    setLanguage({} as any, "zh");
    mount = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(mount);
  });

  afterEach(() => {
    vi.useRealTimers();
    mount.remove();
  });

  it("renders strictly <= 5 tools per context mode with fixed universal base [search, queue]", () => {
    let mode: "library" | "pdf" | "paper_note" | "writing" = "library";
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getContextMode: () => mode,
    });
    const getToolIds = () =>
      Array.from(
        orb
          .getElement()
          .querySelectorAll<HTMLButtonElement>("button.pf-orb-tool-btn")
      ).map((b) =>
        (b.getAttribute("data-pf-testid") || "").replace(
          "floating-orb-tool-",
          ""
        )
      );

    expect(getToolIds()).toEqual(["search", "queue", "fetch", "library_ops"]);
    expect(getToolIds().length).toBeLessThanOrEqual(5);

    mode = "pdf";
    orb.update();
    expect(getToolIds()).toEqual([
      "search",
      "queue",
      "translate",
      "reader_appearance",
      "paper_ai",
    ]);
    expect(getToolIds().length).toBe(5);

    // Open PDF-only drawer, then switch to paper_note -> stale drawer closes cleanly
    orb.openPopover("reader_appearance");
    expect(orb.getActivePopover()).toBe("reader_appearance");
    mode = "paper_note";
    orb.update();
    expect(orb.getActivePopover()).toBeNull();
    expect(getToolIds()).toEqual(["search", "queue", "open_pdf", "paper_ai"]);
    expect(getToolIds().length).toBe(4);

    mode = "writing";
    orb.update();
    expect(getToolIds()).toEqual(["search", "queue", "fetch", "insert_cite"]);
    expect(getToolIds().length).toBe(4);

    orb.destroy();
  });

  it("wires library_ops, reader_appearance, paper_ai, and insert_cite drawers cleanly", async () => {
    vi.useFakeTimers();
    let mode: "library" | "pdf" | "paper_note" | "writing" = "library";
    let theme: "paper" | "sepia" | "dark" = "paper";
    const bridge = {
      syncZotero: vi.fn(),
      backfillEmbeddings: vi.fn(),
      openHealthCheck: vi.fn(),
      openLiteratureBase: vi.fn(),
      openSettings: vi.fn(),
      getReaderAppearance: () => ({
        theme,
        scale: 1.2,
        setTheme: vi.fn((t: "paper" | "sepia" | "dark") => {
          theme = t;
        }),
        setFitWidth: vi.fn(),
        resetZoom: vi.fn(),
        openCompanionNote: vi.fn(),
      }),
      getActivePaper: () => ({
        key: "K2026",
        title: "Precision Radiology Benchmark",
        citekey: "lin2026precision",
        notePath: "Lit/AI/K2026.md",
      }),
      copyText: vi.fn().mockResolvedValue(true),
      openCompanionNote: vi.fn(),
      openPaperPdf: vi.fn(),
      runPaperIndexOrOcr: vi.fn(),
      searchCitations: vi.fn().mockResolvedValue([
        {
          key: "K2026",
          title: "Precision Radiology Benchmark",
          firstAuthor: "Lin",
          year: "2026",
          citekey: "lin2026precision",
          notePath: "Lit/AI/K2026.md",
        },
      ]),
      insertCitation: vi.fn().mockResolvedValue(true),
    };
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getContextMode: () => mode,
      getToolboxBridge: () => bridge,
    });
    const root = orb.getElement();

    // Library Ops
    orb.openPopover("library_ops");
    root
      .querySelector<HTMLButtonElement>('[data-pf-testid="orb-lib-sync"]')!
      .click();
    expect(bridge.syncZotero).toHaveBeenCalledTimes(1);
    orb.openPopover("library_ops");
    root
      .querySelector<HTMLButtonElement>('[data-pf-testid="orb-lib-backfill"]')!
      .click();
    expect(bridge.backfillEmbeddings).toHaveBeenCalledTimes(1);
    orb.openPopover("library_ops");
    root
      .querySelector<HTMLButtonElement>('[data-pf-testid="orb-lib-health"]')!
      .click();
    expect(bridge.openHealthCheck).toHaveBeenCalledTimes(1);
    orb.openPopover("library_ops");
    root
      .querySelector<HTMLButtonElement>('[data-pf-testid="orb-lib-open-base"]')!
      .click();
    expect(bridge.openLiteratureBase).toHaveBeenCalledTimes(1);
    orb.openPopover("library_ops");
    root
      .querySelector<HTMLButtonElement>('[data-pf-testid="orb-lib-settings"]')!
      .click();
    expect(bridge.openSettings).toHaveBeenCalledTimes(1);

    // PDF Reader Appearance
    mode = "pdf";
    orb.update();
    orb.openPopover("reader_appearance");
    root
      .querySelector<HTMLButtonElement>('[data-pf-testid="orb-theme-sepia"]')!
      .click();
    expect(theme).toBe("sepia");
    expect(
      root
        .querySelector('[data-pf-testid="orb-theme-sepia"]')
        ?.classList.contains("is-active")
    ).toBe(true);
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-reader-fit-width"]'
      )!
      .click();
    expect(orb.getActivePopover()).toBeNull();

    // PDF Paper AI capsule: copy MCP prompt & citekey with brief feedback + hover detail tip
    orb.openPopover("paper_ai");
    expect(
      root
        .querySelector(".pf-orb-popover")
        ?.classList.contains("pf-orb-capsule-popover")
    ).toBe(true);
    const mcpBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="orb-paper-copy-mcp"]'
    )!;
    expect(mcpBtn.getAttribute("data-tip")).toContain(
      "Precision Radiology Benchmark"
    );
    mcpBtn.click();
    await Promise.resolve();
    expect(bridge.copyText).toHaveBeenCalledWith(
      expect.stringContaining("paperforge_deep_read")
    );
    expect(mcpBtn.textContent).toContain("已复制");
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-paper-copy-cite"]'
      )!
      .click();
    await Promise.resolve();
    expect(bridge.copyText).toHaveBeenLastCalledWith("[@lin2026precision]");

    // Smooth reverse retract animation on closePopover()
    orb.closePopover();
    const popEl = root.querySelector<HTMLElement>(".pf-orb-popover")!;
    expect(orb.getActivePopover()).toBeNull();
    expect(popEl.classList.contains("is-closing")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(popEl.hidden).toBe(true);
    expect(popEl.classList.contains("is-closing")).toBe(false);

    // Paper Note mode: 1-click open_pdf
    mode = "paper_note";
    orb.update();
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-tool-open_pdf"]'
      )!
      .click();
    expect(bridge.openPaperPdf).toHaveBeenCalledTimes(1);

    // Writing mode: citation inserter
    mode = "writing";
    orb.update();
    orb.openPopover("insert_cite");
    await Promise.resolve();
    await Promise.resolve();
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-cite-fmt-wikilink"]'
      )!
      .click();
    const hit = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="orb-cite-item-K2026"]'
    )!;
    expect(hit).not.toBeNull();
    hit.click();
    await Promise.resolve();
    expect(bridge.insertCitation).toHaveBeenCalledWith(
      expect.objectContaining({ key: "K2026" }),
      "wikilink"
    );

    orb.destroy();
  });

  it("remembers side_by_side target mode when clicking [开始翻译] on an untranslated paper", () => {
    const snap: any = {
      mode: "original",
      status: "none",
      pageCount: 5,
      hasApiKey: true,
      hasTransBin: true,
      targetLang: "zh",
      setMode: vi.fn(),
      setPendingTargetMode: vi.fn(),
      startTranslate: vi.fn(),
      cancelTranslate: vi.fn(),
      setTargetLang: vi.fn(),
      openSettings: vi.fn(),
    };
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getContextMode: () => "pdf",
      getTranslationBridge: () => snap,
    });
    orb.openPopover("translate");
    orb
      .getElement()
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-mode-side_by_side"]'
      )!
      .click();
    expect(snap.setPendingTargetMode).toHaveBeenCalledWith("side_by_side");
    orb
      .getElement()
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-start-btn"]'
      )!
      .click();
    expect(snap.startTranslate).toHaveBeenCalledWith({
      force: false,
      targetMode: "side_by_side",
    });
    orb.destroy();
  });

  it("notifies Scope host on morph search open/close and deduplicates handleMorphKey across Scope + capture listener", () => {
    const onMorphSearchActiveChange = vi.fn();
    const onOpenPaper = vi.fn();
    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getSearchItems: () => [{ key: "K1", title: "Scope Paper", year: "2026" }],
      onOpenPaper,
      onMorphSearchActiveChange,
    });

    orb.openMorphSearch();
    expect(onMorphSearchActiveChange).toHaveBeenCalledWith(true);

    const input = orb
      .getElement()
      .querySelector<HTMLInputElement>(
        '[data-pf-testid="floating-orb-morph-input"]'
      )!;
    input.focus();

    // IME composition event must be ignored by handleMorphKey
    const imeEv = new dom.window.KeyboardEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imeEv, "isComposing", { value: true });
    Object.defineProperty(imeEv, "target", { value: input });
    expect(orb.handleMorphKey(imeEv)).toBe(false);
    expect(onOpenPaper).not.toHaveBeenCalled();

    // Real Ctrl+Enter handled via Scope must claim once & never double-fire when re-entered
    const ctrlEv = new dom.window.KeyboardEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ctrlEv, "target", { value: input });
    expect(orb.handleMorphKey(ctrlEv)).toBe(true);
    expect(orb.handleMorphKey(ctrlEv)).toBe(true);
    expect(onOpenPaper).toHaveBeenCalledTimes(1);
    expect(onOpenPaper).toHaveBeenCalledWith(
      "K1",
      expect.objectContaining({ target: "pdf" })
    );
    expect(onMorphSearchActiveChange).toHaveBeenLastCalledWith(false);

    orb.destroy();
  });

  it("CSS polish contract: removes loud green orb statuses, hides tooltip peek, and scopes toolbox buttons", () => {
    const fs = require("fs");
    const path = require("path");
    const css: string = fs.readFileSync(
      path.resolve(__dirname, "../styles.css"),
      "utf-8"
    );
    const doneBadge = css.match(
      /\.pf-orb-trans-badge\[data-status="done"\]\s*\{([^}]*)\}/
    );
    expect(doneBadge).not.toBeNull();
    expect(doneBadge![1]).not.toContain("--pf-success");
    expect(doneBadge![1]).toContain("--pf-elevated");

    const readyDot = css.match(
      /\.pf-orb-root button\.pf-orb-tool-btn\.has-ready-dot \.pf-orb-tool-circle::after\s*\{([^}]*)\}/
    );
    expect(readyDot).not.toBeNull();
    expect(readyDot![1]).not.toContain("--pf-success");

    const tipHidden = css.match(
      /\.pf-orb-root\.has-popover \.pf-orb-tool-tip\s*\{([^}]*)\}/
    );
    expect(tipHidden).not.toBeNull();
    expect(tipHidden![1]).toContain("display: none");

    const orbReadyDot = css.match(
      /\.pf-orb-status-dot\[data-tone="ready"\][\s\S]*?\{([^}]*)\}/
    );
    expect(orbReadyDot).not.toBeNull();
    expect(orbReadyDot![1]).toContain("opacity: 0");

    expect(css).not.toContain(".pf-trans-sbs-header");
    expect(css).toContain("@keyframes pf-orb-capsule-in");
    expect(css).toContain(".pf-orb-popover.pf-orb-capsule-popover.is-closing");
    expect(css).toContain(".pf-orb-capsule [data-tip]::after");
    for (const sel of [
      ".pf-orb-root button.pf-orb-cap-btn",
      ".pf-orb-root button.pf-orb-cap-swatch-btn",
      ".pf-orb-root button.pf-orb-toolbox-row",
      ".pf-orb-root button.pf-orb-theme-btn",
      ".pf-orb-root button.pf-orb-cite-fmt-btn",
    ]) {
      expect(css).toContain(sel);
    }
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(cssNoComments).not.toMatch(/!important/i);
  });

  it("v2.1.3 fix 3: decouples orb progress spin from fanout DOM and unrelated translate popover DOM", () => {
    let embedCurrent = 1;
    let transStatus: "none" | "done" = "none";
    const orb = new PaperForgeFloatingOrb({
      container: document.body,
      isZh: () => true,
      getContextMode: () => "pdf",
      getTasks: () => [
        {
          kind: "embed",
          label: "语义索引",
          current: embedCurrent,
          total: 100,
        },
      ],
      getTranslationBridge: () => ({
        mode: "original",
        status: transStatus,
        pageCount: 12,
        hasApiKey: false,
        hasTransBin: true,
        targetLang: "zh",
        setMode: vi.fn(),
        startTranslate: vi.fn(),
        cancelTranslate: vi.fn(),
        setTargetLang: vi.fn(),
        openSettings: vi.fn(),
      }),
    });

    try {
      orb.openPopover("translate");
      const popover = document.body.querySelector<HTMLElement>(
        '[data-pf-testid="floating-orb-translate-popover"]'
      )!;
      const fanout =
        document.body.querySelector<HTMLElement>(".pf-orb-fanout")!;
      const iconSlot =
        document.body.querySelector<HTMLElement>(".pf-orb-icon")!;
      expect(popover).not.toBeNull();
      const firstBadge = popover.querySelector(
        '[data-pf-testid="orb-trans-status-badge"]'
      );
      const firstFanoutBtn = fanout.firstElementChild;
      const firstIconSvg = iconSlot.firstElementChild;
      expect(firstBadge).not.toBeNull();
      expect(firstFanoutBtn).not.toBeNull();

      // Simulate rapid background embed progress ticks (no translation change)
      for (const next of [5, 18, 42, 79, 95]) {
        embedCurrent = next;
        orb.update();
      }

      expect(
        popover.querySelector('[data-pf-testid="orb-trans-status-badge"]')
      ).toBe(firstBadge);
      expect(fanout.firstElementChild).toBe(firstFanoutBtn);
      expect(iconSlot.firstElementChild).toBe(firstIconSvg);

      // Now change translation status -> popover DOES update
      transStatus = "done";
      orb.update();
      expect(
        popover.querySelector('[data-pf-testid="orb-trans-status-badge"]')
      ).not.toBe(firstBadge);
      expect(
        popover.querySelector('[data-pf-testid="orb-trans-status-badge"]')
          ?.textContent
      ).toContain("已译");
    } finally {
      orb.destroy();
    }
  });

  it("re-queries live getContextMode on openMenu() / update() even after a prior patched contextMode", () => {
    let liveMode: "library" | "pdf" | "paper_note" | "writing" = "library";
    const orb = new PaperForgeFloatingOrb({
      container: document.body,
      isZh: () => true,
      getContextMode: () => liveMode,
    });
    const getToolIds = () =>
      Array.from(
        orb
          .getElement()
          .querySelectorAll<HTMLButtonElement>("button.pf-orb-tool-btn")
      ).map((b) =>
        (b.getAttribute("data-pf-testid") || "").replace(
          "floating-orb-tool-",
          ""
        )
      );
    try {
      // Simulate _syncFloatingOrb stamping library into _state
      orb.update({ contextMode: "library", isPdfViewActive: false });
      expect(getToolIds()).toEqual(["search", "queue", "fetch", "library_ops"]);

      // Panel switches to PDF without pushing a patched contextMode
      liveMode = "pdf";
      orb.openMenu();
      expect(orb.getContextMode()).toBe("pdf");
      expect(getToolIds()).toEqual([
        "search",
        "queue",
        "translate",
        "reader_appearance",
        "paper_ai",
      ]);

      // Background task-only update also respects live panel context
      liveMode = "paper_note";
      orb.update({ tasks: [] });
      expect(orb.getContextMode()).toBe("paper_note");
      expect(getToolIds()).toEqual(["search", "queue", "open_pdf", "paper_ai"]);
    } finally {
      orb.destroy();
    }
  });

  it("flags incomplete translation cache (e.g. 13/107 hit, 151 missing) as partial/stale with one-click re-translate", () => {
    const startTranslate = vi.fn();
    const orb = new PaperForgeFloatingOrb({
      container: document.body,
      isZh: () => true,
      getContextMode: () => "pdf",
      getTranslationBridge: () => ({
        mode: "translated",
        status: "stale",
        missingUnits: 151,
        tasksHit: 13,
        tasksTotal: 107,
        hasApiKey: true,
        hasTransBin: true,
        targetLang: "zh",
        setMode: vi.fn(),
        startTranslate,
        cancelTranslate: vi.fn(),
        setTargetLang: vi.fn(),
        openSettings: vi.fn(),
      }),
    });
    try {
      orb.openPopover("translate");
      const badge = document.body.querySelector<HTMLElement>(
        '[data-pf-testid="orb-trans-status-badge"]'
      )!;
      expect(badge.textContent).toContain("缺段 13/107");
      expect(badge.getAttribute("data-tip")).toContain("缺 151 段");
      const btn = document.body.querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-trans-start-btn"]'
      )!;
      btn.click();
      expect(startTranslate).toHaveBeenCalledWith({ force: false });
    } finally {
      orb.destroy();
    }
  });
});
