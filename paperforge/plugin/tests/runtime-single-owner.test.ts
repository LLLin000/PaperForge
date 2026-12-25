// @vitest-environment jsdom
/**
 * Express setup CTA & external OS pdf_path wikilink interception tests
 * (Zero-Python native Rust daemon).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";

const { noticeCalls, clearNoticeCalls } = vi.hoisted(() => {
  const calls: Array<{ msg: string; timeout?: number }> = [];
  return {
    noticeCalls: calls,
    clearNoticeCalls: () => {
      calls.length = 0;
    },
  };
});

function ensureDomHelpers(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (!proto.empty) {
    proto.empty = function (this: HTMLElement) {
      this.innerHTML = "";
    };
  }
  if (!proto.createDiv) {
    proto.createDiv = function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = document.createElement("div");
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      }
      this.appendChild(el);
      return el;
    };
  }
  if (!proto.createEl) {
    proto.createEl = function (
      this: HTMLElement,
      tag: string,
      opts?: {
        cls?: string;
        text?: string;
        type?: string;
        attr?: Record<string, string>;
      }
    ) {
      const el = document.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.type && "type" in el) {
        (el as HTMLButtonElement).type = opts.type;
      }
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      }
      this.appendChild(el);
      return el;
    };
  }
  if (!proto.createSpan) {
    proto.createSpan = function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = document.createElement("span");
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      }
      this.appendChild(el);
      return el;
    };
  }
  if (!proto.setText) {
    proto.setText = function (this: HTMLElement, text: string) {
      this.textContent = text;
    };
  }
  if (!proto.setAttr) {
    proto.setAttr = function (this: HTMLElement, k: string, v: string) {
      this.setAttribute(k, v);
      return this;
    };
  }
}

ensureDomHelpers();

vi.mock("obsidian", () => ({
  Notice: class {
    constructor(msg: string, timeout?: number) {
      noticeCalls.push({ msg, timeout });
    }
  },
  Plugin: class {},
  PluginSettingTab: class {
    app: unknown;
    plugin: unknown;
    containerEl: HTMLElement;
    constructor(app: unknown, plugin: unknown) {
      this.app = app;
      this.plugin = plugin;
      this.containerEl = document.createElement("div");
    }
    hide() {}
  },
  Setting: class {
    settingEl = document.createElement("div");
    setName() {
      return this;
    }
    setDesc() {
      return this;
    }
    setHeading() {
      return this;
    }
    addButton() {
      return this;
    }
    addText() {
      return this;
    }
    addDropdown() {
      return this;
    }
    addToggle() {
      return this;
    }
  },
  Modal: class {
    contentEl = document.createElement("div");
    open() {}
    close() {}
  },
  ItemView: class {},
  MarkdownView: class {},
  TFile: class {},
  TFolder: class {},
  FuzzySuggestModal: class {},
  Scope: class {},
  Keymap: class {},
  setIcon: () => {},
  debounce: (fn: (...args: unknown[]) => void) => fn,
  prepareSimpleSearch: () => () => null,
  setTooltip: () => {},
  Platform: {},
}));

import { tryHandleExternalPdfLinkClick } from "../src/main";
import { setLanguage } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";

describe("Zero-Python Express CTA & external OS pdf_path click interception", () => {
  afterEach(() => {
    clearNoticeCalls();
    vi.restoreAllMocks();
  });

  function makeTab(opts: {
    hasDaemonRpc?: boolean;
    daemonUpdating?: boolean;
    liveSync?: {
      phaseText: string;
      current: number;
      total: number;
      startedAt: number | null;
    } | null;
  }) {
    const plugin = {
      settings: {
        _setup_complete: true,
        language: "en",
        system_dir: ".paperforge",
        zotero_data_dir: "/Zotero",
        proxy_url: "",
      },
      manifest: { version: "2.1.10" },
      saveSettings: vi.fn(async () => undefined),
      readPaperforgeJson: () => ({}),
      isDaemonUpdating: () => Boolean(opts.daemonUpdating),
      isRuntimeUpdating: () => false,
      getActiveBackgroundTasks: () => [],
      getLiveTaskSummary: (kind: "runtime" | "sync") =>
        kind === "sync" ? (opts.liveSync ?? null) : null,
      getClient: () => ({
        hasDaemonRpc: () => Boolean(opts.hasDaemonRpc),
        zoteroDetect: vi.fn(async () => ({ found: false })),
        probeAll: vi.fn(),
        probe: vi.fn(),
        invalidateCache: vi.fn(),
        isOperationActive: () => false,
      }),
    };
    const app = {
      vault: {
        adapter: { basePath: "/vault" },
        getConfig: () => "en",
      },
    } as unknown as App;
    const tab = new PaperForgeSettingTab(app, plugin as never);
    setLanguage(app, "en");
    (tab as unknown as { display: unknown }).display = vi.fn();
    return { tab };
  }

  it("renders accurate Express CTA button labels & disabled state across engine missing, ready, and syncing stages", () => {
    const getPrimaryFooterBtn = (root: HTMLElement): HTMLButtonElement => {
      const btns = Array.from(
        root.querySelectorAll<HTMLButtonElement>(
          ".pf-express-footer-actions button.pf-action-btn"
        )
      );
      expect(btns.length).toBeGreaterThanOrEqual(2);
      return btns[btns.length - 1];
    };

    // Stage 1: native daemon absent -> Install Engine & Import label
    const t1 = makeTab({ hasDaemonRpc: false });
    (t1.tab as any)._zoteroDetectData = {
      found: true,
      total_papers: 12,
      collections: [],
    };
    (t1.tab as any).plugin.settings.zotero_selected_collections = ["*"];
    (t1.tab as any)._zoteroDetectRan = true;
    const w1 = document.createElement("div");
    (t1.tab as any)._renderExpressSetup(w1, false);
    const btn1 = getPrimaryFooterBtn(w1);
    expect(btn1.disabled).toBe(false);
    expect(btn1.textContent).toContain("Install Engine & Import 12 Papers");

    // Stage 2: native daemon ready & syncing library (step 2/5) -> disabled with Importing library (2/5)
    const t3 = makeTab({
      hasDaemonRpc: true,
      liveSync: {
        phaseText: "Step 2/5: Generating notes",
        current: 2,
        total: 5,
        startedAt: Date.now() - 2000,
      },
    });
    (t3.tab as any)._setupOperation = "running";
    (t3.tab as any)._setupPhase = "syncing";
    const w3 = document.createElement("div");
    (t3.tab as any)._renderExpressSetup(w3, false);
    const btn3 = getPrimaryFooterBtn(w3);
    expect(btn3.disabled).toBe(true);
    expect(btn3.textContent).toContain("Importing library (2/5)");
  });

  it("intercepts clicks on external OS pdf_path wikilinks in Obsidian Properties", () => {
    const prop = document.createElement("div");
    prop.className = "metadata-property";
    prop.setAttribute("data-property-key", "pdf_path");
    const link = document.createElement("div");
    link.className = "internal-link metadata-link-inner";
    link.textContent = "C:/Users/Researcher/Zotero/storage/Q2245LXK/paper.pdf";
    prop.appendChild(link);
    document.body.appendChild(prop);

    const openPaperPdf = vi.fn();
    const clickEvt = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(clickEvt, "target", { value: link });

    const handled = tryHandleExternalPdfLinkClick(clickEvt, {
      app: {
        vault: { getAbstractFileByPath: () => null },
        workspace: {
          getActiveFile: () => ({
            path: "Resources/Literature/Ortho/4M3K4W7C/4M3K4W7C.md",
            basename: "4M3K4W7C",
          }),
        },
        metadataCache: {
          getFileCache: () => ({ frontmatter: { zotero_key: "4M3K4W7C" } }),
        },
      } as unknown as App,
      baseSnapshot: null,
      openPaperPdf,
    });

    prop.remove();
    expect(handled).toBe(true);
    expect(clickEvt.defaultPrevented).toBe(true);
    expect(openPaperPdf).toHaveBeenCalledWith("4M3K4W7C");
  });

  it("intercepts truncated pdf_path Property pills via frontmatter and Live Preview .cm-hmd-internal-link clicks", () => {
    const prop = document.createElement("div");
    prop.className = "metadata-property";
    prop.setAttribute("data-property-key", "pdf_path");
    const pill = document.createElement("div");
    pill.className = "metadata-link-inner";
    pill.textContent = "truncated-display...";
    prop.appendChild(pill);
    document.body.appendChild(prop);

    const openPaperPdf = vi.fn();
    const ev1 = new MouseEvent("click", { bubbles: true, cancelable: true });
    Object.defineProperty(ev1, "target", { value: pill });
    const handled1 = tryHandleExternalPdfLinkClick(ev1, {
      app: {
        vault: { getAbstractFileByPath: () => null },
        workspace: {
          getActiveFile: () => ({
            path: "Resources/Literature/Ortho/2AGGSMVQ/2AGGSMVQ.md",
            basename: "2AGGSMVQ",
          }),
        },
        metadataCache: {
          getFileCache: () => ({
            frontmatter: {
              zotero_key: "2AGGSMVQ",
              pdf_path:
                "[[C:/Users/Researcher/Zotero/storage/QU6JYQHK/paper.pdf]]",
            },
          }),
        },
      } as unknown as App,
      baseSnapshot: null,
      openPaperPdf,
    });
    prop.remove();
    expect(handled1).toBe(true);
    expect(openPaperPdf).toHaveBeenCalledWith("2AGGSMVQ");

    openPaperPdf.mockClear();
    const cmLink = document.createElement("span");
    cmLink.className = "cm-hmd-internal-link";
    cmLink.setAttribute(
      "data-href",
      "C:/Users/Researcher/Zotero/storage/QU6JYQHK/paper.pdf"
    );
    document.body.appendChild(cmLink);
    const ev2 = new MouseEvent("click", { bubbles: true, cancelable: true });
    Object.defineProperty(ev2, "target", { value: cmLink });
    const handled2 = tryHandleExternalPdfLinkClick(ev2, {
      app: {
        vault: { getAbstractFileByPath: () => null },
        workspace: {
          getActiveFile: () => ({
            path: "Resources/Literature/Ortho/2AGGSMVQ/2AGGSMVQ.md",
            basename: "2AGGSMVQ",
          }),
        },
        metadataCache: {
          getFileCache: () => ({ frontmatter: { zotero_key: "2AGGSMVQ" } }),
        },
      } as unknown as App,
      baseSnapshot: null,
      openPaperPdf,
    });
    cmLink.remove();
    expect(handled2).toBe(true);
    expect(openPaperPdf).toHaveBeenCalledWith("2AGGSMVQ");
  });
});
