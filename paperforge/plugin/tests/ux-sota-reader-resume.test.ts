// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "obsidian-test-mocks/jest-setup";
import * as fs from "fs";
import * as path from "path";

const toastPushes: Array<Record<string, unknown>> = [];
const noticeMessages: string[] = [];

vi.mock("obsidian", () => {
  class Component {
    load() {}
    unload() {}
    register() {}
    registerEvent() {}
    registerDomEvent() {}
    registerInterval(id: number) {
      return id;
    }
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
  class Modal {
    contentEl = document.createElement("div");
    open() {}
    close() {}
  }
  return {
    App: class {},
    Component,
    ItemView,
    Modal,
    View: ItemView,
    MarkdownRenderer: { render: vi.fn() },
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
import { setLanguagePreference } from "../src/i18n";
import {
  clearReadingProgress,
  formatReadingProgressLabel,
  getAllReadingProgress,
  getReadingProgress,
  saveReadingProgress,
} from "../src/services/reading-progress";
import { PaperForgePdfView } from "../src/views/pdf-annotator";
import { PaperForgeStatusView } from "../src/views/dashboard";

function makeFakePdfDoc(numPages = 12) {
  return {
    numPages,
    destroy: vi.fn(async () => {}),
    getPage: vi.fn(async () => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 800 * scale,
      }),
      render: vi.fn(() => ({
        promise: Promise.resolve(),
        cancel: vi.fn(),
      })),
      getTextContent: vi.fn(async () => ({ items: [] })),
      getOperatorList: vi.fn(async () => ({ fnArray: [], argsArray: [] })),
    })),
    getOutline: vi.fn(async () => null),
  };
}

function makePdfView(opts?: {
  client?: Record<string, unknown>;
  toastQueue?: { push: (item: Record<string, unknown>) => string };
}) {
  const toastQueue = opts?.toastQueue ?? {
    push: (item: Record<string, unknown>) => {
      toastPushes.push(item);
      return String(item.id ?? "toast");
    },
  };
  const vault = {
    getAbstractFileByPath: vi.fn(() => ({ path: "papers/TEST.pdf" })),
    getResourcePath: vi.fn(() => "app://local/papers/TEST.pdf"),
    adapter: { getResourcePath: vi.fn(() => "app://local/papers/TEST.pdf") },
  };
  const workspace = {
    on: vi.fn(() => ({})),
    offref: vi.fn(),
    trigger: vi.fn(),
    getLeavesOfType: vi.fn(() => []),
  };
  const app = { vault, workspace, plugins: { getPlugin: vi.fn(() => null) } };
  const leaf = { app, updateHeader: vi.fn() };
  const plugin = {
    app,
    toastQueue,
    settings: { language: "zh" },
    getClient: () =>
      opts?.client ?? {
        getPdfContext: vi.fn(async (key: string) => ({
          paper_id: key,
          title: "Test Paper",
          pdf_rel_path: "papers/TEST.pdf",
          pdf_abs_path: "/mock/TEST.pdf",
          page_count: 12,
          annotations: [
            {
              ann_id: "ann-9",
              page: 9,
              kind: "highlight",
              color: "yellow",
              author: "user",
              rects: [[0.1, 0.2, 0.5, 0.24]],
              exact_text: "Deep link annotation",
            },
          ],
        })),
        reconstructStatus: vi.fn(async () => ({ available: false })),
        nativeTransPaperStatus: vi.fn(async () => ({ status: "none" })),
      },
  };
  const view = new PaperForgePdfView(leaf as any, plugin as any);
  return { view, plugin, app, toastQueue };
}

describe("reading-progress LRU store", () => {
  beforeEach(() => {
    clearReadingProgress();
    toastPushes.length = 0;
    noticeMessages.length = 0;
    setLanguagePreference("zh");
  });

  afterEach(() => {
    clearReadingProgress();
    vi.restoreAllMocks();
  });

  it("saves, restores, formats bilingual labels, and evicts oldest entries past 500", () => {
    saveReadingProgress({
      key: "P_MAIN",
      page: 5,
      totalPages: 20,
      scrollRatio: 0.42,
      scale: 1.25,
      surfaceMode: "side_by_side",
      updatedAt: 1000,
    });
    const entry = getReadingProgress("P_MAIN");
    expect(entry?.page).toBe(5);
    expect(entry?.totalPages).toBe(20);
    expect(entry?.surfaceMode).toBe("side_by_side");
    expect(formatReadingProgressLabel(entry, true)).toBe("第 5/20 页 · 25%");
    expect(formatReadingProgressLabel(entry, false)).toBe("p. 5/20 · 25%");

    // Populate > 500 items with ascending timestamps; oldest should be evicted.
    for (let i = 0; i < 505; i++) {
      saveReadingProgress({
        key: `K_${i}`,
        page: 2,
        totalPages: 10,
        scrollRatio: 0.1,
        updatedAt: 2000 + i,
      });
    }
    const all = getAllReadingProgress();
    expect(Object.keys(all).length).toBe(500);
    expect(getReadingProgress("P_MAIN")).toBeNull();
    expect(getReadingProgress("K_0")).toBeNull();
    expect(getReadingProgress("K_504")?.page).toBe(2);
  });
});

describe("PaperForgePdfView resume, focus mode & 1-step selection bar", () => {
  beforeEach(() => {
    clearReadingProgress();
    toastPushes.length = 0;
    noticeMessages.length = 0;
    setLanguagePreference("zh");
    vi.mocked(obsidian.loadPdfJs).mockResolvedValue({
      getDocument: () => ({ promise: Promise.resolve(makeFakePdfDoc(12)) }),
    } as any);
  });

  afterEach(() => {
    clearReadingProgress();
    vi.restoreAllMocks();
  });

  it("resumes saved page and surfaceMode when no explicit deep-link is passed", async () => {
    saveReadingProgress({
      key: "RESUME1",
      page: 6,
      totalPages: 12,
      scrollRatio: 0.5,
      surfaceMode: "translated",
      updatedAt: Date.now(),
    });
    const { view } = makePdfView();
    const transSpy = vi
      .spyOn(view, "setLiveTransMode")
      .mockResolvedValue(undefined);
    await view.setState({ paperKey: "RESUME1" }, { history: true });

    expect((view as any)._currentPage).toBe(6);
    expect(transSpy).toHaveBeenCalledWith("translated");

    // Moving to page 8 and closing flushes updated progress cleanly.
    view.scrollToPage(8);
    await view.onClose();
    expect(getReadingProgress("RESUME1")?.page).toBe(8);
  });

  it("gives explicit page and annId deep-links precedence over saved progress", async () => {
    saveReadingProgress({
      key: "DEEP1",
      page: 7,
      totalPages: 12,
      scrollRatio: 0.6,
      surfaceMode: "translated",
      updatedAt: Date.now(),
    });
    const { view } = makePdfView();
    const transSpy = vi
      .spyOn(view, "setLiveTransMode")
      .mockResolvedValue(undefined);

    await view.setState({ paperKey: "DEEP1", page: 2 }, { history: true });
    expect((view as any)._currentPage).toBe(2);
    expect(transSpy).not.toHaveBeenCalled();

    await view.setState(
      { paperKey: "DEEP1", annId: "ann-9" },
      { history: true }
    );
    expect((view as any)._currentPage).toBe(9);
    expect(transSpy).not.toHaveBeenCalled();
  });

  it("toggles Focus Reading Mode via toolbar button & f key while respecting IME guard", async () => {
    const { view } = makePdfView();
    (view as any)._bindKeyboardShortcuts();
    await view.setState({ paperKey: "FOCUS1" }, { history: true });

    const btn = view.contentEl.querySelector(
      '[data-pf-testid="pdf-focus-mode-toggle"]'
    ) as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute("aria-pressed")).toBe("false");
    expect(btn?.getAttribute("aria-label")).toBe("专注阅读模式");
    expect(view.contentEl.classList.contains("pf-pdf-focus-mode")).toBe(false);

    // Click toggle button
    btn?.click();
    expect(view.contentEl.classList.contains("pf-pdf-focus-mode")).toBe(true);
    expect(btn?.getAttribute("aria-pressed")).toBe("true");

    // IME composing events must be ignored
    const imeEv = new KeyboardEvent("keydown", {
      key: "f",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imeEv, "isComposing", { value: true });
    view.contentEl.dispatchEvent(imeEv);
    expect(view.contentEl.classList.contains("pf-pdf-focus-mode")).toBe(true);

    // keyCode 229 IME event must be ignored
    const kc229Ev = new KeyboardEvent("keydown", {
      key: "f",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(kc229Ev, "keyCode", { value: 229 });
    view.contentEl.dispatchEvent(kc229Ev);
    expect(view.contentEl.classList.contains("pf-pdf-focus-mode")).toBe(true);

    // Modifier combo (Ctrl+F) must not toggle Focus Mode
    view.contentEl.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "f",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
    expect(view.contentEl.classList.contains("pf-pdf-focus-mode")).toBe(true);

    // Typing inside an input must not toggle Focus Mode
    const inp = document.createElement("input");
    view.contentEl.appendChild(inp);
    inp.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "f",
        bubbles: true,
        cancelable: true,
      })
    );
    expect(view.contentEl.classList.contains("pf-pdf-focus-mode")).toBe(true);

    // Plain 'f' key outside inputs toggles Focus Mode back off
    view.contentEl.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "f",
        bubbles: true,
        cancelable: true,
      })
    );
    expect(view.contentEl.classList.contains("pf-pdf-focus-mode")).toBe(false);
    expect(btn?.getAttribute("aria-pressed")).toBe("false");
  });

  it("renders 1-step Save to Memory & Copy Quote buttons inside selection bar and handles clipboard errors", async () => {
    const refineMemoryCard = vi.fn(async () => ({}));
    const getMemoryCard = vi.fn(async () => ({
      paper_id: "SEL1",
      updated_at: "2027-01-01",
      facet_count: 1,
      facets: [
        {
          facet: "my_connection",
          label: "My Connection",
          content: "Existing note",
          revision: 1,
          updated_at: "2027-01-01",
        },
      ],
    }));
    const { view } = makePdfView({
      client: {
        getPdfContext: vi.fn(async (key: string) => ({
          paper_id: key,
          title: "Selection Paper",
          pdf_rel_path: "papers/TEST.pdf",
          pdf_abs_path: "/mock/TEST.pdf",
          page_count: 12,
          annotations: [],
        })),
        reconstructStatus: vi.fn(async () => ({ available: false })),
        nativeTransPaperStatus: vi.fn(async () => ({ status: "none" })),
        getMemoryCard,
        refineMemoryCard,
      },
    });
    await view.setState({ paperKey: "SEL1" }, { history: true });

    const pageEl =
      (view.contentEl.querySelector(
        '[data-page-number="3"]'
      ) as HTMLElement | null) ?? document.createElement("div");

    // 1. Save to memory
    (view as any)._showSelectionMiniBar(pageEl, {
      pageNumber: 3,
      rects: [[0.1, 0.3, 0.6, 0.34]],
      exactText: "Clinical efficacy improved significantly.",
    });
    const saveBtn = pageEl.querySelector(
      '[data-pf-testid="pdf-sel-save-memory"]'
    ) as HTMLButtonElement | null;
    expect(saveBtn).not.toBeNull();
    expect(saveBtn?.textContent).toContain("收入记忆");
    saveBtn?.click();
    await vi.waitFor(() => {
      expect(refineMemoryCard).toHaveBeenCalledWith(
        "SEL1",
        "my_connection",
        'Existing note\n\n> "Clinical efficacy improved significantly." (p. 3)'
      );
    });
    expect(
      toastPushes.some((t) => String(t.message).includes("已收入记忆 (p. 3)"))
    ).toBe(true);

    // 2. Copy quote — success path
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    (view as any)._showSelectionMiniBar(pageEl, {
      pageNumber: 3,
      rects: [[0.1, 0.3, 0.6, 0.34]],
      exactText: "Clinical efficacy improved significantly.",
    });
    const copyBtn = pageEl.querySelector(
      '[data-pf-testid="pdf-sel-copy-quote"]'
    ) as HTMLButtonElement | null;
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.textContent).toContain("复制引文");
    copyBtn?.click();
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        '"Clinical efficacy improved significantly." (p. 3)'
      );
    });
    expect(
      toastPushes.some((t) => String(t.message).includes("已复制引文 (p. 3)"))
    ).toBe(true);

    // 3. Copy quote — rejected clipboard surfaces danger toast
    writeText.mockRejectedValueOnce(new Error("Clipboard denied"));
    (view as any)._showSelectionMiniBar(pageEl, {
      pageNumber: 3,
      rects: [[0.1, 0.3, 0.6, 0.34]],
      exactText: "Denied quote",
    });
    (
      pageEl.querySelector(
        '[data-pf-testid="pdf-sel-copy-quote"]'
      ) as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(
        toastPushes.some(
          (t) =>
            t.tone === "danger" && String(t.message).includes("复制引文失败")
        )
      ).toBe(true);
    });
  });
});

describe("Companion Sidebar reading progress & source hygiene", () => {
  beforeEach(() => {
    clearReadingProgress();
    setLanguagePreference("zh");
  });

  afterEach(() => {
    clearReadingProgress();
  });

  it("shows reading progress pill in Recent Reads rows and single-paper header", () => {
    saveReadingProgress({
      key: "COMP1",
      page: 4,
      totalPages: 16,
      scrollRatio: 0.25,
      updatedAt: Date.now(),
    });

    const view = new PaperForgeStatusView({} as any);
    (view as any).app = {
      plugins: { plugins: { paperforge: { settings: { language: "zh" } } } },
      workspace: { trigger: vi.fn(), getLeavesOfType: vi.fn(() => []) },
      vault: { getAbstractFileByPath: vi.fn(() => null) },
    };
    (view as any)._cachedStats = { total: 1 };
    (view as any)._baseSnapshot = {
      rows: {
        COMP1: {
          zotero_key: "COMP1",
          title: "Companion Progress Paper",
          authors: ["Alice"],
          year: 2026,
          has_pdf: true,
          pdf_path: "papers/COMP1.pdf",
          index_status: "indexed",
        },
      },
      collections: [],
    };
    (view as any)._currentPaperKey = "COMP1";

    const libHost = document.createElement("div");
    (view as any)._renderLibraryCompanion(libHost);
    const recentPill = libHost.querySelector(
      '[data-pf-testid="library-recent-progress-pill"]'
    );
    expect(recentPill?.classList.contains("pf-read-progress-pill")).toBe(true);
    expect(recentPill?.classList.contains("pf-tnum")).toBe(true);
    expect(recentPill?.textContent).toBe("第 4/16 页 · 25%");

    const paperHost = document.createElement("div");
    (view as any)._contentEl = paperHost;
    (view as any)._currentPaperKey = "COMP1";
    (view as any)._currentPaperEntry = (view as any)._baseSnapshot.rows.COMP1;
    (view as any)._renderPaperMode();
    const headerPill = paperHost.querySelector(
      '[data-pf-testid="companion-reading-progress-pill"]'
    );
    expect(headerPill?.classList.contains("pf-read-progress-pill")).toBe(true);
    expect(headerPill?.classList.contains("pf-tnum")).toBe(true);
    expect(headerPill?.textContent).toBe("第 4/16 页 · 25%");
  });

  it("enforces zero raw new Notice( in pdf-annotator.ts/dashboard.ts and canonical 无 PDF copy", () => {
    const pdfSrc = fs.readFileSync(
      path.resolve(__dirname, "../src/views/pdf-annotator.ts"),
      "utf-8"
    );
    const dashSrc = fs.readFileSync(
      path.resolve(__dirname, "../src/views/dashboard.ts"),
      "utf-8"
    );
    expect(pdfSrc).not.toMatch(/\bnew Notice\(/);
    expect(dashSrc).not.toMatch(/\bnew Notice\(/);
    expect(dashSrc).not.toMatch(/缺 PDF|缺少 PDF|缺少 PDF 全文/);
  });
});
