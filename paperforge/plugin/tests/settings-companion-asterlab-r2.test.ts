// @vitest-environment jsdom
import * as fs from "fs";
import * as path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../src/i18n";
import { formatHumanError } from "../src/services/feedback";
import { resolveUiReaction } from "../src/services/ui-reaction-registry";
import {
  V21_SETTINGS_TABS,
  renderV21FetchTab,
  renderV21KernelStorageTab,
  renderV21OcrEmbedTab,
  renderV21ReadingTransTab,
  renderV21ZoteroTab,
  type V21SettingsHost,
} from "../src/settings-v21-layout";
import { DEFAULT_SETTINGS, type PaperForgeSettings } from "../src/constants";
import { PaperForgeSettingTab } from "../src/settings";
import { PaperForgeStatusView } from "../src/views/dashboard";

function patchDomHelpers() {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (!proto.empty) {
    proto.empty = function (this: HTMLElement) {
      this.innerHTML = "";
    };
  }
  if (!proto.setText) {
    proto.setText = function (this: HTMLElement, text: string) {
      this.textContent = text;
    };
  }
  if (!proto.addClass) {
    proto.addClass = function (this: HTMLElement, cls: string) {
      this.classList.add(cls);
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
        (el as HTMLInputElement).type = opts.type;
      }
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) {
          el.setAttribute(k, v);
        }
      }
      this.appendChild(el);
      return el;
    };
  }
  if (!proto.createDiv) {
    proto.createDiv = function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (
        this as unknown as {
          createEl: (t: string, o?: unknown) => HTMLElement;
        }
      ).createEl("div", opts);
    };
  }
  if (!proto.createSpan) {
    proto.createSpan = function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (
        this as unknown as {
          createEl: (t: string, o?: unknown) => HTMLElement;
        }
      ).createEl("span", opts);
    };
  }
  const g = globalThis as unknown as Record<string, unknown>;
  if (!g.createDiv) {
    g.createDiv = (opts?: { cls?: string; text?: string }) => {
      const d = document.createElement("div");
      if (opts?.cls) d.className = opts.cls;
      if (opts?.text) d.textContent = opts.text;
      return d;
    };
  }
}

function makeV21Host(
  overrides: {
    settings?: Partial<PaperForgeSettings>;
    client?: Record<string, unknown>;
    installCompanionBinary?: (
      id: "embed" | "ocr" | "fetch" | "trans"
    ) => Promise<string | null>;
  } = {}
): V21SettingsHost {
  const settings: PaperForgeSettings = {
    ...DEFAULT_SETTINGS,
    ...(overrides.settings ?? {}),
  };
  return {
    isZh: true,
    version: "2.1.10",
    settings,
    getClient: () => (overrides.client ?? null) as any,
    saveSettings: vi.fn(async () => undefined),
    refresh: vi.fn(),
    setActiveTab: vi.fn(),
    getCachedCollections: () => [],
    rescanZotero: vi.fn(),
    pickFolder: vi.fn(async () => null),
    applyLibraryAndSync: vi.fn(),
    runManualSync: vi.fn(),
    authSetSecret: vi.fn(async () => ({ ok: true })),
    renderOverviewBody: vi.fn(),
    renderAppearanceBody: vi.fn((el) => {
      const head = document.createElement("div");
      head.className = "pf-settings-page-head";
      el.appendChild(head);
    }),
    renderStorageBody: vi.fn(),
    renderHelpBody: vi.fn(),
    copyDiagnostic: vi.fn(),
    getAgentPlatformChoices: () => [],
    getAgentPresenceLabel: () => ({ label: "", tone: "idle" }),
    installCompanionBinary: overrides.installCompanionBinary,
    getKernelState: () => null,
    setKernelState: vi.fn(),
    formatConnectionError: (raw) => raw,
    isConfigMigrationRequired: () => false,
  };
}

describe("Round-2 Settings V2.1, Feedback, Companion & AsterLab C1 CSS", () => {
  beforeEach(() => {
    patchDomHelpers();
    document.body.innerHTML = "";
    setLanguage({} as any, "zh");
  });

  it("localizes WinSock 10061, named missing model, and missing API key cleanly in zh", () => {
    expect(
      formatHumanError(
        "tcp connect error: No connection could be made (os error 10061)"
      )
    ).toContain("本地服务端口未启动");
    expect(formatHumanError("Model 'deepseek-foo' not found")).toContain(
      "deepseek-foo"
    );
    expect(formatHumanError("Model 'deepseek-foo' not found")).toContain(
      "拉取模型"
    );
    expect(formatHumanError("API key not configured")).toContain(
      "尚未配置 API 密钥"
    );
  });

  it("separates config save failures from secret save failures in resolveUiReaction", () => {
    const cfgErr = resolveUiReaction({
      code: "config.invalid",
      stage: "save",
      hasInlineSlot: true,
      rawMessage: "请输入有效的邮箱地址",
    });
    expect(cfgErr.humanMessage).toContain("保存配置失败");
    expect(cfgErr.humanMessage).not.toContain("保存密钥失败");

    const secErr = resolveUiReaction({
      code: "keyring.locked",
      stage: "save",
      hasInlineSlot: true,
      rawMessage: "keychain locked",
    });
    expect(secErr.humanMessage).toContain("保存密钥失败");
  });

  it("blank vault (no_vault, 0 papers, empty zotero_data_dir) never shows fake-green library ready", () => {
    const plugin = {
      settings: { ...DEFAULT_SETTINGS, zotero_data_dir: "" },
      manifest: { version: "2.1.10" },
      saveSettings: vi.fn(async () => undefined),
      _baseSnapshotCache: { rows: {} },
    };
    const tab = new PaperForgeSettingTab({} as any, plugin as any);
    const synced = (tab as any)._syncEnvelopesFromKernelState({
      config_state: { status: "no_vault" },
      engine_capabilities: {
        daemon: { available: true, version: "2.1.10" },
        zotero: { available: true },
        ocr_rs: { available: true },
        embed: { available: false },
      },
    });
    expect(synced).toBe(true);
    const libEnv = (tab as any)._capabilityState.library;
    expect(libEnv.capability_state).toBe("missing_input");
    expect(libEnv.user_state).toBe("setup_required");
    expect(libEnv.reason.code).toBe("library.zotero_missing");
  });

  it("Fetch tab fixes PaperForge-fetch casing and never shows WebVPN expired when unconfigured", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const host = makeV21Host({
      client: {
        nativeFetchDiagnostics: vi.fn(async () => ({
          available: true,
          network_mode: "webvpn_expired",
          webvpn_state: "unconfigured",
          webvpn_valid: false,
          school_id: "",
          institution_enabled: false,
        })),
        nativeFetchSchools: vi.fn(async () => ({ schools: [] })),
      },
    });
    renderV21FetchTab(root, host);
    expect(root.textContent).toContain("文献抓取");
    expect(root.textContent).not.toContain("PaperForge-fetch");
    expect(root.textContent).not.toContain("Paperforge-fetch");
    await vi.waitFor(() => {
      const pill = root.querySelector(
        '[data-pf-testid="v21-fetch-companion-status"]'
      );
      expect(pill?.textContent).toBeTruthy();
      expect(pill?.textContent).not.toContain("WebVPN 已过期");
    });
  });

  it("Zotero tab reads item_count & path with hierarchy indent and quick filter for large lists", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const collections = Array.from({ length: 12 }, (_, idx) => ({
      key: `C${idx}`,
      name: idx === 1 ? "电刺激软骨" : `Col ${idx}`,
      path: idx === 1 ? "骨科 / 电刺激软骨" : `Root ${idx}`,
      item_count: idx + 3,
    }));
    const host = makeV21Host({
      client: {
        nativeZoteroCollections: vi.fn(async () => ({ collections })),
      },
    });
    renderV21ZoteroTab(root, host);
    await vi.waitFor(() => {
      expect(root.querySelectorAll(".pf-set-col-item")).toHaveLength(12);
    });
    const filter = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="v21-zotero-collections-filter"]'
    );
    expect(filter?.hidden).toBe(false);
    const nested = root.querySelector<HTMLElement>(
      ".pf-set-col-item.is-nested"
    );
    expect(nested).not.toBeNull();
    expect(nested?.textContent).toContain("电刺激软骨");
    expect(nested?.textContent).toContain("4");
  });

  it("OCR & Search tab shows one-click install for missing local embed model and hides row on Cloud", async () => {
    const installFn = vi.fn(async () => "/bin/paperforge-embed");
    const localRoot = document.createElement("div");
    document.body.appendChild(localRoot);
    renderV21OcrEmbedTab(
      localRoot,
      makeV21Host({
        settings: { vector_db_provider_type: "onnx_local" },
        client: {
          nativeEmbedStatus: vi.fn(async () => ({ available: false })),
          embedStatus: vi.fn(async () => ({})),
        },
        installCompanionBinary: installFn,
      })
    );
    await vi.waitFor(() => {
      const btn = localRoot.querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-embed-install-btn"]'
      );
      expect(btn).not.toBeNull();
      expect(btn?.hidden).toBe(false);
    });
    localRoot
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-embed-install-btn"]'
      )!
      .click();
    await vi.waitFor(() => expect(installFn).toHaveBeenCalledWith("embed"));

    const cloudRoot = document.createElement("div");
    renderV21OcrEmbedTab(
      cloudRoot,
      makeV21Host({
        settings: {
          vector_db_provider_type: "openai_sdk",
          local_embedding_enabled: false,
          vector_db_api_base: "https://api.siliconflow.cn/v1",
        },
        client: {
          nativeEmbedStatus: vi.fn(async () => ({ available: false })),
          embedStatus: vi.fn(async () => ({})),
        },
      })
    );
    expect(
      cloudRoot.querySelector('[data-pf-testid="v21-local-embed-row"]')
    ).toBeNull();
    expect(
      cloudRoot.querySelector('[data-pf-testid="v21-local-embed-status"]')
    ).toBeNull();
  });

  it("Reading & Trans routes missing-model errors to the model row and collapses Appearance by default", async () => {
    const root = document.createElement("div");
    renderV21ReadingTransTab(
      root,
      makeV21Host({
        settings: { trans_provider: "deepseek", trans_model: "bad-model" },
        client: {
          nativeProviderTest: vi.fn(async () => ({
            reachable: false,
            latency_ms: 80,
            message: "Model 'bad-model' not found",
          })),
        },
      })
    );
    const appDisc = root.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="v21-appearance-disclosure"]'
    );
    expect(appDisc?.open).toBe(false);

    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-trans-key-test"]'
      )!
      .click();
    await vi.waitFor(() => {
      const modelStatus = root.querySelector(
        '[data-pf-testid="v21-trans-models-status"]'
      );
      expect(modelStatus?.textContent).toContain("bad-model");
    });
  });

  it("Tab 6 is renamed 存储与维护 and collapses dirs/MCP/kernel telemetry under Advanced", () => {
    const tab6 = V21_SETTINGS_TABS.find((t) => t.id === "kernel_storage");
    expect(tab6?.labelZh).toBe("存储与维护");
    const root = document.createElement("div");
    renderV21KernelStorageTab(root, makeV21Host());
    const advDisc = root.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="v21-advanced-dev-disclosure"]'
    );
    expect(advDisc).not.toBeNull();
    expect(advDisc?.open).toBe(false);
    expect(
      advDisc?.querySelector('[data-pf-testid="v21-dir-system_dir"]')
    ).not.toBeNull();
    expect(
      advDisc?.querySelector('[data-pf-testid="v21-agent-section"]')
    ).not.toBeNull();
    expect(
      advDisc?.querySelector('[data-pf-testid="v21-kernel-state-strip"]')
    ).not.toBeNull();
  });

  it("Companion Sidebar renders HoverEndSlot icons, clickable [[Key|Alias]] pills, Fetch PDF for missing PDF, and hides empty annotation filter", async () => {
    const nativeFetchRun = vi.fn(async () => ({
      fetch: { status: "downloaded", pdf_downloaded: true },
    }));
    const openLinkText = vi.fn();
    const view = Object.create(PaperForgeStatusView.prototype);
    view.app = {
      workspace: { openLinkText },
      plugins: {
        plugins: { paperforge: { _baseSnapshotCache: { rows: {} } } },
      },
    };
    view._getClient = () => ({
      nativeFetchRun,
      listAnnotations: async () => [],
      refineMemoryCard: async () => ({ facets: [] }),
      getMemoryCardHistory: async () => [],
      clearMemoryFacet: async () => ({}),
    });
    view._paperBoardObjectsCache = new Map();
    view._memoryCardCache = new Map();
    view._companionLensCountEls = new Map();
    view._companionAnnFilter = "all";
    view._loadDashboardData = vi.fn(async () => undefined);

    // 1. Wikilink pills in Memory prose
    const memEl = document.createElement("div");
    view._renderLivingMemoryTextWithDeepLinks(
      memEl,
      "对比 [[Smith2024|Smith 综述]] 与 [[Jones2023]] 的结论 (p.3)",
      "P1"
    );
    const pills = memEl.querySelectorAll<HTMLButtonElement>(
      '[data-pf-testid="wikilink-pill"]'
    );
    expect(pills).toHaveLength(2);
    expect(pills[0].textContent).toBe("Smith 综述");
    expect(pills[1].textContent).toBe("Jones2023");
    pills[0].click();
    expect(openLinkText).toHaveBeenCalledWith("Smith2024", "", false);

    // 2. HoverEndSlot icon buttons on Memory facet headers (no text wrap)
    const bodyEl = document.createElement("div");
    view._renderLivingMemoryBody(
      bodyEl,
      {
        paper_id: "P1",
        facets: [
          {
            facet: "method",
            label: "实验方法",
            content: "见 [[Smith2024]]",
            updated_at: "2026-04-12",
          },
        ],
      },
      "P1"
    );
    expect(bodyEl.querySelector(".pf-hover-end-slot")).not.toBeNull();
    const editBtn = bodyEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="memory-facet-edit-method"]'
    );
    expect(editBtn?.classList.contains("is-icon")).toBe(true);
    expect(editBtn?.querySelector("svg")).not.toBeNull();

    // 3. Missing PDF next-step card offers Fetch PDF instead of Zotero sync loop
    const nextEl = document.createElement("div");
    view._renderNextStepCard(
      nextEl,
      { has_pdf: false, next_step: "sync", doi: "10.1000/test", title: "Demo" },
      "P1"
    );
    const fetchBtn = nextEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="companion-fetch-pdf"]'
    );
    expect(fetchBtn).not.toBeNull();
    expect(fetchBtn?.textContent).toContain("抓取 PDF");
    fetchBtn!.click();
    await vi.waitFor(() =>
      expect(nativeFetchRun).toHaveBeenCalledWith("10.1000/test", {
        autoSync: true,
        targetZoteroKey: "P1",
      })
    );

    // 4. Empty annotations hides filter bar
    const annPanel = document.createElement("div");
    document.body.appendChild(annPanel);
    view._renderCompanionAnnotationsLens(annPanel, "P1");
    await vi.waitFor(() => {
      expect(annPanel.textContent).toContain("暂无批注");
    });
    expect(annPanel.querySelector(".pf-companion-ann-filter")).toBeNull();
  });

  it("styles.css enforces AsterLab C1 Monochrome, 0 bare *, 0 transition:all, 0 !important, and darkroom dimming", () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, "../styles.css"),
      "utf-8"
    );
    expect(css).not.toMatch(/!important/i);
    expect(css).not.toMatch(/transition\s*:\s*all\b/i);
    expect(css).not.toMatch(/^\s*\*\s*[,{]/m);
    expect(css).toContain("--pf-accent: #18181b;");
    expect(css).toContain("--pf-accent: #f4f4f5;");
    expect(css).toContain("--pf-warning: #c87010;");
    expect(css).toContain("--pf-warning: #f0a52b;");
    expect(css).toContain(".pf-reduce-motion .pf-orb-morph-wrap");
    expect(css).not.toContain(".pf-reduce-motion .pf-orb-morph-bar");
    expect(css).toContain("body.theme-dark .pf-companion-fig-img");
  });
});
