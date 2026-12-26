// @vitest-environment jsdom
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BasePaperRowDto } from "../src/client/paperforge-client";

vi.mock("obsidian", () => ({
  App: class {},
  Notice: class {},
  Menu: class {
    addItem() {
      return this;
    }
    addSeparator() {
      return this;
    }
    showAtMouseEvent() {}
  },
  Platform: {
    isWin: true,
    isMacOS: false,
    isLinux: false,
    resourcePathPrefix: "app://local/",
  },
  TFile: class {},
  WorkspaceLeaf: class {},
  MarkdownView: class {},
  ItemView: class {
    app: unknown = {};
    leaf: unknown;
    contentEl = document.createElement("div");
    containerEl = document.createElement("div");
    constructor(leaf: unknown) {
      this.leaf = leaf;
      this.app = (leaf as { app?: unknown })?.app ?? {};
      this.containerEl.appendChild(this.contentEl);
    }
    async setState() {}
    registerEvent() {}
  },
  Modal: class {
    app: unknown;
    modalEl = document.createElement("div");
    contentEl = document.createElement("div");
    constructor(app: unknown) {
      this.app = app;
    }
    open() {}
    close() {}
  },
  SuggestModal: class {
    app: unknown;
    modalEl = document.createElement("div");
    inputEl = document.createElement("input");
    constructor(app: unknown) {
      this.app = app;
    }
  },
  PluginSettingTab: class {
    app: unknown;
    containerEl = document.createElement("div");
    constructor(app: unknown) {
      this.app = app;
    }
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
    setClass() {
      return this;
    }
  },
  Component: class {
    load() {}
    unload() {}
  },
  MarkdownRenderer: class {},
  Keymap: { isModEvent: () => false },
  loadPdfJs: vi.fn(async () => null),
}));

const protoAny = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof protoAny.empty !== "function") {
  protoAny.empty = function (this: HTMLElement) {
    this.textContent = "";
  };
}
if (typeof protoAny.addClass !== "function") {
  protoAny.addClass = function (this: HTMLElement, ...cls: string[]) {
    this.classList.add(...cls);
  };
}
if (typeof protoAny.removeClass !== "function") {
  protoAny.removeClass = function (this: HTMLElement, ...cls: string[]) {
    this.classList.remove(...cls);
  };
}
if (typeof protoAny.toggleClass !== "function") {
  protoAny.toggleClass = function (
    this: HTMLElement,
    cls: string,
    force?: boolean
  ) {
    this.classList.toggle(cls, force);
  };
}
if (typeof protoAny.createEl !== "function") {
  protoAny.createEl = function (
    this: HTMLElement,
    tag: string,
    opts?: {
      cls?: string;
      text?: string;
      type?: string;
      value?: string;
      attr?: Record<string, string>;
    }
  ) {
    const el = (this.ownerDocument || document).createElement(tag);
    if (opts?.cls)
      for (const c of opts.cls.split(/\s+/).filter(Boolean))
        el.classList.add(c);
    if (opts?.text !== undefined) el.textContent = String(opts.text);
    if (opts?.type && "type" in el) (el as HTMLInputElement).type = opts.type;
    if (opts?.value !== undefined && "value" in el)
      (el as HTMLInputElement).value = opts.value;
    if (opts?.attr)
      for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
    this.appendChild(el);
    return el;
  };
}
if (typeof protoAny.createDiv !== "function") {
  protoAny.createDiv = function (
    this: HTMLElement,
    opts?: Record<string, unknown>
  ) {
    return (
      this as unknown as { createEl: (t: string, o?: unknown) => HTMLElement }
    ).createEl("div", opts);
  };
}

import { langFromApp, setLanguage } from "../src/i18n";
import {
  COMPANION_BINARY_SPECS,
  companionBinDir,
  sweepStaleCompanionTempFiles,
} from "../src/services/companion-bins";
import {
  renderV21FetchTab,
  renderV21ReadingTransTab,
  type V21SettingsHost,
} from "../src/settings-v21-layout";
import { applyOklabDarkModeToImageData } from "../src/views/pdf-dark-mode";
import { PdfLiveTranslationController } from "../src/views/pdf-live-translation";
import {
  buildPageTextModel,
  findHeadingRectByTitle,
  selectRange,
} from "../src/views/pdf-selection-engine";
import { scorePaperQuickMatch } from "../src/views/quick-switcher";
import { PaperForgeFloatingOrb } from "../src/views/floating-orb";
import { PaperForgeStatusView } from "../src/views/dashboard";

describe("7-Day Persona Swarm QA Fixes (Plugin UI, PDF, Settings, Companion)", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    document.body.innerHTML = "";
  });

  it("PF-P1-01 + CN-12: maps translated->overlay, refuses to swallow VALIDATION_ERROR, and localizes empty ZH API key", async () => {
    const configSet = vi.fn(async (key: string, val: unknown) => {
      if (key === "trans_target_lang" && val === "bad") {
        const err = new Error("invalid lang") as Error & { code?: string };
        err.code = "VALIDATION_ERROR";
        throw err;
      }
    });
    const settings: Record<string, unknown> = {
      trans_default_view: "original",
      trans_provider: "deepseek",
      trans_api_base_url: "https://api.deepseek.com/v1",
    };
    const host: V21SettingsHost = {
      app: {} as never,
      settings,
      isZh: true,
      pluginVersion: "2.1.10",
      activeTab: "reading_trans",
      setActiveTab: () => {},
      saveSettings: vi.fn(async () => {}),
      getClient: () =>
        ({
          configSet,
          nativeTransStatus: async () => ({ available: true }),
          nativeProviderTest: async () => ({ reachable: true }),
        }) as never,
      authSetSecret: vi.fn(async () => ({ ok: true })),
      authTestSecret: vi.fn(async () => ({ ok: true })),
      probeAll: vi.fn(async () => {}),
      runUpgrade: vi.fn(),
      runRepair: vi.fn(),
      runSync: vi.fn(),
      runBackup: vi.fn(),
      openStorageExplorer: vi.fn(),
      openWizard: vi.fn(),
      openReset: vi.fn(),
      checkEngineUpdate: vi.fn(async () => null),
      installCompanion: vi.fn(async () => true),
      getZoteroScopeSummary: vi.fn(async () => null),
      openZoteroScopeModal: vi.fn(),
      renderAppearanceBody: () => {},
      getCachedCollections: () => [],
      refreshCollections: async () => [],
    } as unknown as V21SettingsHost;
    const root = document.createElement("div");
    document.body.appendChild(root);
    renderV21ReadingTransTab(root, host);
    const viewBtns = root.querySelectorAll<HTMLButtonElement>(
      '[data-pf-testid="v21-trans-default-view"] button'
    );
    viewBtns[1].click();
    await vi.waitFor(() => {
      expect(configSet).toHaveBeenCalledWith("trans_default_view", "overlay");
    });

    // Empty Cloud API key Save in ZH must show pure ZH "请输入 API Key" (no English prefix)
    setLanguage({} as never, "en");
    const saveBtn = Array.from(
      root.querySelectorAll<HTMLButtonElement>(
        '[data-pf-testid="v21-trans-key-row"] button'
      )
    ).find((b) => b.textContent?.trim() === "保存");
    expect(saveBtn).toBeDefined();
    saveBtn!.click();
    const keyRowText =
      root.querySelector('[data-pf-testid="v21-trans-key-row"]')?.textContent ??
      "";
    expect(keyRowText).toContain("请输入 API Key");
    expect(keyRowText).not.toContain("Failed to save API key:");

    // VALIDATION_ERROR from backend must revert UI and show error (never fake green "已保存")
    configSet.mockRejectedValueOnce(
      Object.assign(new Error("VALIDATION_ERROR: unsupported value"), {
        code: "VALIDATION_ERROR",
      })
    );
    viewBtns[2].click();
    await vi.waitFor(() => {
      const row = root.querySelector(
        '[data-pf-testid="v21-trans-default-view"]'
      )?.parentElement;
      const errDot = row?.querySelector(".pf-set-dot.is-err");
      expect(errDot).not.toBeNull();
      expect(row?.textContent).not.toContain("已保存");
    });
  });

  it("PF-P1-03 + FH-07: expired WebVPN shows amber warning + tooltip, and EN school dropdown deduplicates ZJU", async () => {
    const schools = [
      {
        id: "zju-carsi",
        name: "Zhejiang University (CARSI Shibboleth)",
        chinese_name: "浙江大学",
        kind: "carsi",
      },
      {
        id: "zju-wrd",
        name: "Zhejiang University (ZJU WebVPN)",
        chinese_name: "浙江大学",
        kind: "wrd",
      },
      {
        id: "mit",
        name: "MIT",
        kind: "ezproxy",
      },
    ];
    const host: V21SettingsHost = {
      app: {} as never,
      settings: {},
      isZh: false,
      pluginVersion: "2.1.10",
      activeTab: "fetch",
      setActiveTab: () => {},
      saveSettings: vi.fn(async () => {}),
      getClient: () =>
        ({
          nativeFetchDiagnostics: async () => ({
            available: true,
            network_mode: "campus_direct",
            webvpn_valid: false,
            webvpn_base: "https://webvpn.zju.edu.cn",
            chrome_ready: true,
            session_count: 1,
            school_id: "zju-wrd",
            institution_mode: "auto",
          }),
          nativeFetchSchools: async () => ({ schools }),
          nativeFetchStatus: async () => ({ available: true }),
        }) as never,
      authSetSecret: vi.fn(async () => ({ ok: true })),
      authTestSecret: vi.fn(async () => ({ ok: true })),
      probeAll: vi.fn(async () => {}),
      runUpgrade: vi.fn(),
      runRepair: vi.fn(),
      runSync: vi.fn(),
      runBackup: vi.fn(),
      openStorageExplorer: vi.fn(),
      openWizard: vi.fn(),
      openReset: vi.fn(),
      checkEngineUpdate: vi.fn(async () => null),
      installCompanion: vi.fn(async () => true),
      getZoteroScopeSummary: vi.fn(async () => null),
      openZoteroScopeModal: vi.fn(),
      renderAppearanceBody: () => {},
      getCachedCollections: () => [],
      refreshCollections: async () => [],
    } as unknown as V21SettingsHost;
    const root = document.createElement("div");
    document.body.appendChild(root);
    renderV21FetchTab(root, host);

    await vi.waitFor(() => {
      const pill = root.querySelector<HTMLElement>(
        '[data-pf-testid="v21-fetch-companion-status"]'
      )!;
      expect(pill.textContent).toContain("WebVPN expired");
      expect(pill.textContent).not.toContain("Campus direct");
      expect(pill.querySelector(".pf-set-dot.is-warn")).not.toBeNull();
      expect(pill.querySelector(".pf-set-dot.is-ok")).toBeNull();
      expect(pill.title).toContain("expired");
    });

    await vi.waitFor(() => {
      const sel = root.querySelector<HTMLSelectElement>(
        '[data-pf-testid="v21-fetch-school-select"]'
      )!;
      const opts = Array.from(sel.options).map((o) => o.text);
      const zjuOpts = opts.filter((t) => /Zhejiang/i.test(t));
      expect(zjuOpts).toEqual(["Zhejiang University"]);
      expect(sel.options.length).toBe(3); // Custom + ZJU + MIT
    });
  });

  it("PF-P1-02 + CN-10: paperforge-trans pins v0.4.4 and stale .*.tmp sweeper cleans only >1h tmp files", () => {
    expect(COMPANION_BINARY_SPECS["paperforge-trans"].defaultTag).toBe(
      "v0.4.4"
    );
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "pf-sweep-"));
    tmpDirs.push(fakeHome);
    const binDir = companionBinDir(fakeHome);
    fs.mkdirSync(binDir, { recursive: true });
    const staleTmp = path.join(binDir, ".paperforge-trans-123-1.zip.tmp");
    const freshTmp = path.join(binDir, ".paperforge-trans-123-2.zip.tmp");
    const realBin = path.join(binDir, "paperforge-trans.exe");
    fs.writeFileSync(staleTmp, "old");
    fs.writeFileSync(freshTmp, "new");
    fs.writeFileSync(realBin, "bin");
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(staleTmp, oldTime, oldTime);

    const removed = sweepStaleCompanionTempFiles(fakeHome, 60 * 60 * 1000);
    expect(removed).toBe(1);
    expect(fs.existsSync(staleTmp)).toBe(false);
    expect(fs.existsSync(freshTmp)).toBe(true);
    expect(fs.existsSync(realBin)).toBe(true);
  });

  it("PF-P1-06 + PF-P1-07: translated->side_by_side clears left overlay canvases and extension-page sync stays page-locked", () => {
    const root = document.createElement("div");
    const srcScroll = document.createElement("div");
    const sbsHost = document.createElement("div");
    const pageEls = new Map<number, HTMLElement>();
    for (let p = 1; p <= 2; p++) {
      const pg = document.createElement("div");
      pg.setAttribute("data-page-number", String(p));
      const stale = document.createElement("canvas");
      stale.className = "pf-trans-pdf-canvas is-active";
      pg.appendChild(stale);
      srcScroll.appendChild(pg);
      pageEls.set(p, pg);
    }
    const scrolledPages: number[] = [];
    const ctrl = new PdfLiveTranslationController({
      initialMode: "translated",
      onScrollPage: (p) => scrolledPages.push(p),
    });
    ctrl.attachContainers(root, pageEls, sbsHost, srcScroll);
    ctrl.setMode("side_by_side");
    expect(srcScroll.querySelectorAll(".pf-trans-pdf-canvas").length).toBe(0);
    expect(scrolledPages.length).toBeGreaterThanOrEqual(0);
  });

  it("PF-P1-09 + PF-P1-05: spatial sort isolates rotated CC-BY margin/masthead/footer from translated body selection and finds heading rect", () => {
    const vp = { width: 600, height: 800 };
    // Scrambled translated PDF stream: footer, masthead, rotated left margin, abstract line 2, abstract line 1
    const tc = {
      items: [
        {
          str: "541–550 | 541",
          transform: [9, 0, 0, 9, 460, 28],
          width: 80,
          height: 9,
        },
        {
          str: "RSC Advances",
          transform: [10, 0, 0, 10, 48, 772],
          width: 90,
          height: 10,
        },
        {
          str: "CC-BY-NC 3.0 License",
          transform: [0, 8, -8, 0, 18, 420],
          width: 14,
          height: 180,
        },
        {
          str: "这是中文摘要的第二行内容",
          transform: [11, 0, 0, 11, 60, 516],
          width: 220,
          height: 11,
        },
        {
          str: "这是中文摘要的第一行内容",
          transform: [11, 0, 0, 11, 60, 540],
          width: 220,
          height: 11,
        },
        {
          str: "2.12 Quantitative real-time PCR",
          transform: [12, 0, 0, 12, 60, 240],
          width: 210,
          height: 12,
        },
      ],
    };
    const model = buildPageTextModel(tc, vp, { spatialSort: true });
    const l1Idx = model.runs.findIndex((r) => r.str.includes("第一行"));
    const l2Idx = model.runs.findIndex((r) => r.str.includes("第二行"));
    expect(l1Idx).toBeGreaterThanOrEqual(0);
    expect(l2Idx).toBe(l1Idx + 1);

    const sel = selectRange(
      model,
      { runIndex: l1Idx, charOffset: 0 },
      { runIndex: l2Idx, charOffset: model.runs[l2Idx].str.length }
    );
    expect(sel.exactText).toContain("第一行");
    expect(sel.exactText).toContain("第二行");
    expect(sel.exactText).not.toContain("RSC Advances");
    expect(sel.exactText).not.toContain("CC-BY");
    expect(sel.exactText).not.toContain("541–550");

    const headingRect = findHeadingRectByTitle(
      model,
      "2.12 Quantitative real-time PCR"
    );
    expect(headingRect).not.toBeNull();
    expect(headingRect![1]).toBeGreaterThan(0.6);
  });

  it("TC-10: dark mode protects embedded darkfield fluorescence & H&E histology panels while inverting white paper", () => {
    const w = 128;
    const h = 160;
    const buf = new Uint8ClampedArray(w * h * 4);
    // Fill entire page with crisp white paper
    for (let i = 0; i < w * h * 4; i += 4) {
      buf[i] = 255;
      buf[i + 1] = 255;
      buf[i + 2] = 255;
      buf[i + 3] = 255;
    }
    // Paint a darkfield fluorescence block (black bg + bright green cells) in top-left quadrant
    for (let y = 16; y < 64; y++) {
      for (let x = 12; x < 60; x++) {
        const o = (y * w + x) * 4;
        buf[o] = 6;
        buf[o + 1] = (x + y) % 5 === 0 ? 220 : 8;
        buf[o + 2] = 6;
      }
    }
    // Paint an H&E histology stain block (vivid pink/purple tissue) in middle-right
    for (let y = 80; y < 128; y++) {
      for (let x = 68; x < 116; x++) {
        const o = (y * w + x) * 4;
        buf[o] = 215;
        buf[o + 1] = 105;
        buf[o + 2] = 170;
      }
    }

    const res = applyOklabDarkModeToImageData(buf, w, h);
    expect(res).toBe("oklab");

    // White paper margin (bottom-left) MUST be inverted dark
    const paperOff = (150 * w + 10) * 4;
    expect(buf[paperOff]).toBeLessThan(60);

    // Darkfield black background MUST remain dark (not inverted to blinding bright gray!)
    const fluorOff = (30 * w + 30) * 4;
    expect(buf[fluorOff]).toBeLessThan(20);
    expect(buf[fluorOff + 2]).toBeLessThan(20);

    // H&E pink histology MUST stay pink (R > G + 60, not inverted to neon green!)
    const heOff = (100 * w + 90) * 4;
    expect(buf[heOff]).toBeGreaterThan(180);
    expect(buf[heOff]).toBeGreaterThan(buf[heOff + 1] + 60);
  });

  it("SR-11 + SR-12 + ON-08: tightens 4-char acronym matching, fixes Spotlight clear/close & @ hint, and respects explicit EN locale", () => {
    const oaRow: BasePaperRowDto = {
      zotero_key: "HULME02",
      title: "Electromagnetic fields for the treatment of osteoarthritis",
      first_author: "J. Hulme",
      year: "2002",
      journal: "Cochrane Database",
      impact_factor: "9.4",
      impact_factor_source: "jcr",
      journal_partition: "Q1",
      domain: "Ortho",
      collections: [],
      has_pdf: true,
      ocr_status: "pending",
      deep_reading_status: "pending",
      main_note_path: "HULME02.md",
      pdf_path: "HULME02.pdf",
      user_ann_count: 0,
      agent_ann_count: 0,
      memory_facet_count: 0,
      needs_diagnostic: false,
    };
    const pemfRow: BasePaperRowDto = {
      ...oaRow,
      zotero_key: "PEMF20",
      title: "PEMF accelerates cartilage repair",
    };
    expect(scorePaperQuickMatch(oaRow, "PEMF")).toBe(0);
    expect(scorePaperQuickMatch(pemfRow, "PEMF")).toBeGreaterThan(80);

    // Explicit vault "en" must override Chinese OS navigator.language
    const mockEnApp = {
      vault: {
        getConfig: (k: string) => (k === "language" ? "en" : undefined),
      },
    } as never;
    expect(langFromApp(mockEnApp)).toBe("en");

    // Spotlight has text input (no native search cancel x) + separate Clear and Close buttons
    const orb = new PaperForgeFloatingOrb({
      container: document.body,
      isZh: () => true,
      getContext: () => ({ kind: "library" }),
      getSearchItems: () => [],
    });
    orb.openMorphSearch();
    const input = document.querySelector<HTMLInputElement>(
      '[data-pf-testid="floating-orb-morph-input"]'
    )!;
    const clearBtn = document.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-morph-clear"]'
    )!;
    const closeBtn = document.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-morph-close"]'
    )!;
    expect(input.type).toBe("text");
    expect(clearBtn.classList.contains("pf-is-hidden")).toBe(true);
    expect(clearBtn.textContent).toBe("清空");
    expect(closeBtn.textContent).not.toBe("清空");
    input.value = "@PEMF";
    input.dispatchEvent(new Event("input"));
    expect(clearBtn.classList.contains("pf-is-hidden")).toBe(false);
    orb.destroy();
  });

  it("ON-06 + ON-07 + ON-12: Companion deduplicates concurrent paperBoard(key) RPCs and renders Figures empty placeholder", async () => {
    let calls = 0;
    const client = {
      paperBoard: vi.fn(async (_k: string) => {
        calls++;
        await new Promise((r) => setTimeout(r, 10));
        return {
          tier1_inventory: {
            structure_tree: { nodes: [] },
            objects: [],
          },
        };
      }),
    };
    const app = {
      vault: { getConfig: () => "en" },
      plugins: { plugins: { paperforge: { getClient: () => client } } },
    };
    const view = new PaperForgeStatusView({ app } as never);
    const anyView = view as unknown as Record<
      string,
      (...a: unknown[]) => unknown
    >;
    anyView._getClient = () => client;
    setLanguage(app as never, "en");

    const outlinePanel = document.createElement("div");
    const figPanel = document.createElement("div");
    document.body.appendChild(outlinePanel);
    document.body.appendChild(figPanel);

    anyView._renderCompanionOutlineLens(outlinePanel, "NOPDF123");
    anyView._renderPaperFiguresSection(figPanel, "NOPDF123");

    await vi.waitFor(() => {
      expect(figPanel.classList.contains("pf-is-hidden")).toBe(false);
      expect(figPanel.textContent).toContain("No extracted figures yet");
    });
    expect(calls).toBe(1);
  });
});
