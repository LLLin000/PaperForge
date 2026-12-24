// @vitest-environment jsdom
/**
 * Permanent Cross-Layer Release-Invariant Tests
 *
 * Guards against regression of entire bug classes discovered in production:
 * 1. Archetype 1 — Upgraded legacy user (stale runtime.json v2.0.38 + live native Rust daemon v2.1.x)
 * 2. Archetype 2 — Ollama / local keyless end-to-end UI flow (trans + embed settings, FloatingOrb, confirm bar)
 * 3. Archetype 3 — Floating Orb progress-tick DOM-identity stability (zero teardown / zero flicker)
 * 4. Archetype 4 — Settings 2-row topbar layout, persistent quick filter, school duplicate disambiguation, CSS invariants
 */
import * as fs from "fs";
import * as path from "path";
import { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  createUnknownEnvelope,
  type PaperForgeSettings,
} from "../src/constants";
import { setLanguage } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";
import * as managedRuntime from "../src/services/managed-runtime";
import { resolveSetupDecision } from "../src/services/setup-decision-tree";
import {
  renderV21FetchTab,
  renderV21OcrEmbedTab,
  renderV21ReadingTransTab,
  renderV21TopBar,
  type V21SettingsHost,
  type V21SettingsTabId,
} from "../src/settings-v21-layout";
import { PaperForgeFloatingOrb } from "../src/views/floating-orb";
import { renderActivityPopover } from "../src/views/activity-popover";
import { renderTransConfirmBar } from "../src/views/pdf-live-translation";
import PaperForgePlugin from "../src/main";
import { VIEW_TYPE_PAPERFORGE_PDF } from "../src/constants";
import type {
  NativeFetchSchoolDto,
  PaperForgeClient,
} from "../src/client/paperforge-client";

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
      const d = document.createElement("div");
      if (opts?.cls) d.className = opts.cls;
      if (opts?.text !== undefined) d.textContent = opts.text;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) d.setAttribute(k, v);
      }
      this.appendChild(d);
      return d;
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
        href?: string;
        attr?: Record<string, string>;
      }
    ) {
      const el = document.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.type && "type" in el) {
        (el as HTMLButtonElement).type = opts.type;
      }
      if (opts?.href && "href" in el) {
        (el as HTMLAnchorElement).href = opts.href;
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
    };
  }
  const g = globalThis as Record<string, unknown>;
  if (!g.createDiv) {
    g.createDiv = (opts?: {
      cls?: string;
      text?: string;
      attr?: Record<string, string>;
    }) =>
      (
        document.body as unknown as {
          createDiv: (o?: unknown) => HTMLElement;
        }
      ).createDiv(opts);
  }
  if (!g.createEl) {
    g.createEl = (
      tag: string,
      opts?: {
        cls?: string;
        text?: string;
        attr?: Record<string, string>;
      }
    ) =>
      (
        document.body as unknown as {
          createEl: (t: string, o?: unknown) => HTMLElement;
        }
      ).createEl(tag, opts);
  }
}

function makeSettingsTabHarness(overrides?: {
  settings?: Record<string, unknown>;
  client?: Record<string, unknown>;
  manifestVersion?: string;
}) {
  const app = new App();
  const configSet = vi.fn(async () => ({}));
  const authSetSecret = vi.fn(async () => true);
  const storageCompact = vi.fn(async () => ({ reclaimed_bytes: 0 }));
  const mcpInstall = vi.fn(async () => ({ installed: true }));
  const nativeZoteroCollections = vi.fn(async () => ({ collections: [] }));
  const nativeEmbedStatus = vi.fn(async () => ({
    available: true,
    latency_ms: 1.5,
  }));
  const embedStatus = vi.fn(async () => ({ vector_count: 29968 }));
  const nativeTransStatus = vi.fn(async () => ({ available: true }));
  const nativeFetchStatus = vi.fn(async () => ({
    available: true,
    chrome_session_ready: true,
  }));
  const nativeFetchSchools = vi.fn(async () => ({ schools: [] }));
  const nativeFetchDiagnostics = vi.fn(async () => ({ available: true }));
  const kernelState = vi.fn(async () => ({
    config_state: { status: "ok" },
    recommended_action: "none",
    engine_capabilities: {
      daemon: { available: true, version: "2.1.3" },
      python_optional: { available: false, required: false },
      zotero: { available: true },
      ocr_rs: { available: true },
      embed: { available: true, running: true },
      trans: { available: true },
      fetch: { available: true },
    },
  }));

  const client = {
    configSet,
    authSetSecret,
    storageCompact,
    mcpInstall,
    nativeZoteroCollections,
    nativeEmbedStatus,
    embedStatus,
    nativeTransStatus,
    nativeFetchStatus,
    nativeFetchSchools,
    nativeFetchDiagnostics,
    kernelState,
    hasDaemonRpc: vi.fn(() => true),
    probe: vi.fn(async () => createUnknownEnvelope("installation")),
    isOperationActive: () => false,
    ...(overrides?.client ?? {}),
  };

  const plugin = {
    app,
    manifest: { version: overrides?.manifestVersion ?? "2.1.3" },
    settings: {
      ...DEFAULT_SETTINGS,
      language: "zh",
      _setup_complete: true,
      ...(overrides?.settings ?? {}),
    },
    saveSettings: vi.fn(async () => undefined),
    getClient: () => client,
    needsConfigMigration: () => false,
    getAgentPresence: () => ({
      state: "connected",
      has_connected_before: true,
      active_sessions: [],
    }),
    getActiveBackgroundTasks: () => [],
  };

  const tab = new PaperForgeSettingTab(app, plugin as never);
  const root = document.createElement("div");
  document.body.appendChild(root);
  tab.containerEl = root;
  return { tab, root, plugin, client };
}

function makeV21Host(opts?: {
  settings?: Partial<PaperForgeSettings>;
  client?: Partial<PaperForgeClient> | null;
  onRefresh?: () => void;
  setActiveTab?: (tab: V21SettingsTabId) => void;
}) {
  const settings: PaperForgeSettings = {
    ...DEFAULT_SETTINGS,
    language: "zh",
    ...(opts?.settings ?? {}),
  };
  const saveSettings = vi.fn(async () => undefined);
  const authSetSecret = vi.fn(async () => ({ ok: true }));
  const configSet = vi.fn(async () => ({}));
  const defaultClient = {
    configSet,
    nativeTransStatus: vi.fn(async () => ({
      available: true,
      keyless: true,
      has_api_key: true,
    })),
    nativeEmbedStatus: vi.fn(async () => ({
      available: true,
      latency_ms: 1.2,
    })),
    embedStatus: vi.fn(async () => ({ vector_count: 100 })),
    nativeFetchStatus: vi.fn(async () => ({
      available: true,
      chrome_session_ready: true,
    })),
    nativeFetchSchools: vi.fn(async () => ({ schools: [] })),
    nativeFetchDiagnostics: vi.fn(async () => ({ available: true })),
    nativeProviderTest: vi.fn(async () => ({
      reachable: true,
      latency_ms: 12,
      message: "ok",
    })),
  } as unknown as PaperForgeClient;

  const client =
    opts?.client === null
      ? null
      : ({ ...defaultClient, ...(opts?.client ?? {}) } as PaperForgeClient);

  const host: V21SettingsHost = {
    isZh: true,
    version: "2.1.3",
    settings,
    getClient: () => client,
    saveSettings,
    refresh: () => opts?.onRefresh?.(),
    setActiveTab: (tab) => opts?.setActiveTab?.(tab),
    getCachedCollections: () => [],
    rescanZotero: vi.fn(),
    pickFolder: vi.fn(async () => null),
    applyLibraryAndSync: vi.fn(),
    runManualSync: vi.fn(),
    authSetSecret,
    renderOverviewBody: vi.fn(),
    renderAppearanceBody: vi.fn(),
    renderStorageBody: vi.fn(),
    renderHelpBody: vi.fn(),
    copyDiagnostic: vi.fn(),
    getAgentPlatformChoices: () => [],
    getAgentPresenceLabel: () => ({ label: "Connected", tone: "ok" }),
    getKernelState: () => null,
    setKernelState: vi.fn(),
    formatConnectionError: (raw) => raw,
    isConfigMigrationRequired: () => false,
  };

  return { host, settings, saveSettings, authSetSecret, configSet };
}

describe("PaperForge permanent cross-layer release invariants", () => {
  beforeEach(() => {
    ensureDomHelpers();
    setLanguage({} as never, "zh");
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  describe("Archetype 1 — Upgraded legacy user (runtime.json v2.0.38 + native Rust daemon v2.1.x)", () => {
    it("shows Rust 内核 v2.1.3 in Settings Overview and never leaks legacy 2.0.38", async () => {
      const ptrSpy = vi
        .spyOn(managedRuntime, "readRuntimePointer")
        .mockReturnValue({
          paperforgeVersion: "2.0.38",
          pythonPath: "C:/old/python.exe",
          environmentRoot: "C:/old",
        });

      try {
        const { tab, root } = makeSettingsTabHarness({
          manifestVersion: "2.1.3",
          client: {
            hasDaemonRpc: vi.fn(() => true),
            kernelState: vi.fn(async () => ({
              config_state: { status: "ok" },
              recommended_action: "none",
              engine_capabilities: {
                daemon: { available: true, version: "2.1.3" },
                python_optional: { available: false, required: false },
                zotero: { available: true },
                ocr_rs: { available: true },
                embed: { available: true, running: true },
                trans: { available: true },
                fetch: { available: true },
              },
            })),
          },
        });
        tab.activeTab = "overview";
        tab.display();

        await vi.waitFor(() => {
          expect(root.textContent).toContain("Rust 内核 v2.1.3");
        });
        expect(root.textContent).not.toContain("2.0.38");
      } finally {
        ptrSpy.mockRestore();
      }
    });

    it("produces no engine-outdated or 2.0.38 decision banner when nativeEngineReady is true", () => {
      const legacyPointer: managedRuntime.PointerInfo = {
        paperforgeVersion: "2.0.38",
        pythonPath: "C:/old/python.exe",
        environmentRoot: "C:/old",
      };
      const baseInput = {
        daemonUpdating: false,
        runtimeUpdating: false,
        canCancelInstall: false,
        quarantinedBinDir: null,
        upgradePlan: null,
        upgradeBannerDismissed: false,
        runtimePointer: legacyPointer,
        expectedVersion: "2.1.3",
        minEngineVersion: "2.1.0",
        installationEnv: {
          ...createUnknownEnvelope("installation"),
          capability_state: "available" as const,
          user_state: "ready" as const,
        },
        libraryEnv: {
          ...createUnknownEnvelope("library"),
          capability_state: "available" as const,
          user_state: "ready" as const,
        },
        isProbing: false,
        zoteroDataDir: "C:/Zotero",
        zoteroDetectedPapers: 972,
        lastAutoSyncError: null,
        paperCount: 972,
      };

      const nativeDecision = resolveSetupDecision({
        ...baseInput,
        nativeEngineReady: true,
      });
      expect(nativeDecision.id).toBe("ready");
      expect(nativeDecision.id).not.toBe("engine_version_mismatch");
      expect(JSON.stringify(nativeDecision)).not.toContain("2.0.38");

      // Negative control: without nativeEngineReady, the same stale pointer must still flag mismatch.
      const legacyDecision = resolveSetupDecision({
        ...baseInput,
        nativeEngineReady: false,
      });
      expect(legacyDecision.id).toBe("engine_version_mismatch");
    });
  });

  describe("Archetype 2 — Ollama keyless end-to-end UI flow", () => {
    it("allows saving custom / Ollama with empty API key in Reading & Trans tab without error", async () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const rerender = () => {
        root.innerHTML = "";
        renderV21ReadingTransTab(root, harness.host);
      };
      const harness = makeV21Host({
        settings: {
          trans_provider: "deepseek",
          trans_base_url: "https://api.deepseek.com/v1",
          trans_model: "deepseek-chat",
          _trans_configured: true,
        },
        onRefresh: rerender,
      });
      rerender();

      const customBtn = root.querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-trans-provider-custom"]'
      )!;
      expect(customBtn).not.toBeNull();
      customBtn.click();

      await vi.waitFor(() => {
        expect(harness.settings.trans_provider).toBe("custom");
        expect(
          root.querySelector('[data-pf-testid="v21-trans-key-save"]')
        ).not.toBeNull();
      });
      rerender();

      const keyInput = root.querySelector<HTMLInputElement>(
        '[data-pf-testid="v21-trans-key-input"]'
      );
      if (keyInput) keyInput.value = "";
      harness.saveSettings.mockClear();

      const saveBtn = root.querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-trans-key-save"]'
      )!;
      const statusSlot = root.querySelector<HTMLElement>(
        '[data-pf-testid="v21-trans-key-status"]'
      )!;
      saveBtn.click();

      await vi.waitFor(() => {
        expect(statusSlot.textContent).toContain("免密钥模式 · 已保存");
        expect(harness.saveSettings).toHaveBeenCalledTimes(1);
      });
      expect(statusSlot.textContent).not.toContain("请输入 API Key");
      expect(harness.authSetSecret).not.toHaveBeenCalled();
    });

    it("allows saving custom / Ollama with empty API key in OCR & Embed tab without error", async () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const rerender = () => {
        root.innerHTML = "";
        renderV21OcrEmbedTab(root, harness.host);
      };
      const harness = makeV21Host({
        settings: {
          local_embedding_enabled: true,
          vector_db_provider_type: "onnx_local",
          vector_db_api_base: "",
          vector_db_api_model: "",
          _vector_db_configured: false,
        },
        onRefresh: rerender,
      });
      rerender();

      const customBtn = root.querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-embed-preset-custom"]'
      )!;
      expect(customBtn).not.toBeNull();
      customBtn.click();

      await vi.waitFor(() => {
        expect(harness.settings.vector_db_provider_type).toBe("openai_sdk");
        expect(harness.settings.local_embedding_enabled).toBe(false);
        expect(
          root.querySelector('[data-pf-testid="v21-embed-key-save"]')
        ).not.toBeNull();
      });

      const keyInput = root.querySelector<HTMLInputElement>(
        '[data-pf-testid="v21-embed-key-input"]'
      );
      if (keyInput) keyInput.value = "";
      harness.saveSettings.mockClear();

      const saveBtn = root.querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-embed-key-save"]'
      )!;
      const statusSlot = root.querySelector<HTMLElement>(
        '[data-pf-testid="v21-embed-key-status"]'
      )!;
      saveBtn.click();

      await vi.waitFor(() => {
        expect(statusSlot.textContent).toContain("免密钥模式 · 已保存");
        expect(harness.saveSettings).toHaveBeenCalledTimes(1);
      });
      expect(statusSlot.textContent).not.toContain("请输入 API Key");
      expect(harness.authSetSecret).not.toHaveBeenCalled();
    });

    it("shows 开始翻译 (not 去设置 / missing key) in FloatingOrb translate popover and confirm bar when keyless ready", () => {
      const orb = new PaperForgeFloatingOrb({
        container: document.body,
        isZh: () => true,
        getContextMode: () => "pdf",
        getTranslationBridge: () => ({
          mode: "original",
          status: "none",
          pageCount: 11,
          hasApiKey: true,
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
        const primaryBtn = popover.querySelector<HTMLButtonElement>(
          '[data-pf-testid="orb-trans-start-btn"]'
        )!;
        expect(primaryBtn).not.toBeNull();
        expect(primaryBtn.textContent).toContain("开始翻译");
        expect(popover.textContent).not.toContain("去设置");
        expect(popover.textContent).not.toContain("尚未配置翻译服务密钥");
        expect(
          popover.querySelector('[data-pf-testid="orb-trans-settings-btn"]')
        ).toBeNull();
      } finally {
        orb.destroy();
      }

      const bar = document.createElement("div");
      document.body.appendChild(bar);
      renderTransConfirmBar(
        bar,
        {
          has_trans_bin: true,
          has_api_key: true,
          status: "none",
          page_count: 11,
        },
        { isZh: true, pageCount: 11 },
        vi.fn()
      );
      const confirmPrimary = bar.querySelector<HTMLButtonElement>(
        '[data-pf-testid="pdf-trans-confirm-start"]'
      )!;
      expect(confirmPrimary).not.toBeNull();
      expect(confirmPrimary.textContent).toContain("开始翻译");
      expect(bar.textContent).not.toContain("去设置");
      expect(bar.textContent).not.toContain("尚未配置翻译服务密钥");
      expect(
        bar.querySelector('[data-pf-testid="pdf-trans-confirm-settings"]')
      ).toBeNull();
    });
  });

  describe("Archetype 3 — Floating Orb progress-tick DOM-identity stability (zero flicker)", () => {
    it.each(["translate", "reader_appearance", "paper_ai"] as const)(
      "keeps %s popover DOM and fanout tool buttons identical across 20 background embed ticks",
      (popoverId) => {
        const orb = new PaperForgeFloatingOrb({
          container: document.body,
          isZh: () => true,
          getContextMode: () => "pdf",
          getTranslationBridge: () => ({
            mode: "original",
            status: "none",
            pageCount: 11,
            hasApiKey: true,
            hasTransBin: true,
            targetLang: "zh",
            setMode: vi.fn(),
            startTranslate: vi.fn(),
            cancelTranslate: vi.fn(),
            setTargetLang: vi.fn(),
            openSettings: vi.fn(),
          }),
          getToolboxBridge: () => ({
            getReaderAppearance: () => ({
              theme: "paper",
              scale: 1,
              setTheme: vi.fn(),
              setFitWidth: vi.fn(),
              resetZoom: vi.fn(),
              openCompanionNote: vi.fn(),
            }),
            getActivePaper: () => ({
              key: "P2026ABC",
              title: "Release Invariants Study",
              citekey: "Lin2026",
            }),
          }),
        });

        try {
          orb.openPopover(popoverId);
          const root = document.body.querySelector<HTMLElement>(
            '[data-pf-testid="floating-orb-root"]'
          )!;
          const popoverEl = root.querySelector<HTMLElement>(
            `[data-pf-testid="floating-orb-${popoverId}-popover"]`
          )!;
          const peekTextEl =
            root.querySelector<HTMLElement>(".pf-orb-peek-text")!;
          const haloArcEl = root.querySelector<SVGElement>(
            '[data-pf-testid="floating-orb-halo-arc"]'
          )!;
          expect(popoverEl).not.toBeNull();

          const firstChild = popoverEl.firstElementChild;
          const fanoutBtns = Array.from(
            root.querySelectorAll<HTMLElement>(".pf-orb-tool-btn")
          );
          expect(firstChild).not.toBeNull();
          expect(fanoutBtns.length).toBeGreaterThan(0);

          let prevDashOffset = haloArcEl.getAttribute("stroke-dashoffset");
          for (let i = 1; i <= 20; i += 1) {
            orb.update({
              tasks: [
                {
                  kind: "embed",
                  key: "embed-1",
                  label: "正在构建语义向量",
                  current: i * 1000,
                  total: 29968,
                },
              ],
            });

            expect(popoverEl.firstElementChild).toBe(firstChild);
            const currentFanoutBtns = Array.from(
              root.querySelectorAll<HTMLElement>(".pf-orb-tool-btn")
            );
            expect(currentFanoutBtns).toHaveLength(fanoutBtns.length);
            currentFanoutBtns.forEach((btn, idx) => {
              expect(btn).toBe(fanoutBtns[idx]);
            });

            const expectedPct = Math.round(((i * 1000) / 29968) * 100);
            expect(peekTextEl.textContent).toContain(`${i * 1000}/29968`);
            expect(peekTextEl.textContent).toContain(`${expectedPct}%`);
            const nextDashOffset = haloArcEl.getAttribute("stroke-dashoffset");
            expect(nextDashOffset).not.toBe(prevDashOffset);
            prevDashOffset = nextDashOffset;
          }
        } finally {
          orb.destroy();
        }
      }
    );

    it("does update the translate popover when translation state itself transitions", () => {
      let transStatus: "none" | "translating" = "none";
      let progressPct = 0;
      const orb = new PaperForgeFloatingOrb({
        container: document.body,
        isZh: () => true,
        getContextMode: () => "pdf",
        getTranslationBridge: () => ({
          mode: "original",
          status: transStatus,
          progressPct,
          pageCount: 11,
          hasApiKey: true,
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
        const popoverEl = document.body.querySelector<HTMLElement>(
          '[data-pf-testid="floating-orb-translate-popover"]'
        )!;
        const initialChild = popoverEl.firstElementChild;
        expect(popoverEl.textContent).toContain("未翻译");

        transStatus = "translating";
        progressPct = 45;
        orb.update();

        expect(popoverEl.firstElementChild).not.toBe(initialChild);
        const badge = popoverEl.querySelector(
          '[data-pf-testid="orb-trans-status-badge"]'
        );
        expect(badge?.textContent).toContain("翻译中 45%");
      } finally {
        orb.destroy();
      }
    });
  });

  describe("Archetype 4 — Settings layout, school dropdown & CSS invariants", () => {
    it("renders .pf-set-topbar-row1 and .pf-set-tabs as separate rows and keeps quick filter mounted inside row1 across all 6 tabs", () => {
      const directRoot = document.createElement("div");
      const { host } = makeV21Host();
      const topbarDirect = renderV21TopBar(directRoot, host, "overview");
      const directRow1 = topbarDirect.querySelector(".pf-set-topbar-row1");
      const directTabs = topbarDirect.querySelector(".pf-set-tabs");
      expect(directRow1).not.toBeNull();
      expect(directTabs).not.toBeNull();
      expect(directRow1!.parentElement).toBe(topbarDirect);
      expect(directTabs!.parentElement).toBe(topbarDirect);
      expect(directRow1!.contains(directTabs!)).toBe(false);
      expect(directTabs!.contains(directRow1!)).toBe(false);

      const { tab, root } = makeSettingsTabHarness();
      const tabs: V21SettingsTabId[] = [
        "overview",
        "zotero",
        "ocr_embed",
        "reading_trans",
        "fetch",
        "kernel_storage",
      ];
      for (const tabId of tabs) {
        tab.activeTab = tabId;
        tab.display();
        const topbar = root.querySelector(
          '[data-pf-testid="v21-settings-topbar"]'
        )!;
        const row1 = topbar.querySelector(".pf-set-topbar-row1")!;
        const tabsRow = topbar.querySelector(".pf-set-tabs")!;
        const filterInput = row1.querySelector<HTMLInputElement>(
          '[data-pf-testid="cc-quick-filter"]'
        );
        expect(row1.parentElement).toBe(topbar);
        expect(tabsRow.parentElement).toBe(topbar);
        expect(filterInput).not.toBeNull();
        expect(tabsRow.contains(filterInput)).toBe(false);
      }
    });

    it("disambiguates duplicate-name multi-protocol schools in Fetch dropdown without altering single entries", async () => {
      const schools: NativeFetchSchoolDto[] = [
        {
          id: "zju-wrd",
          name: "Zhejiang University",
          chinese_name: "浙江大学",
          kind: "wrd",
        },
        {
          id: "zju-carsi",
          name: "Zhejiang University",
          chinese_name: "浙江大学",
          kind: "carsi",
        },
        {
          id: "thu-wrd",
          name: "Tsinghua University",
          chinese_name: "清华大学",
          kind: "wrd",
        },
        {
          id: "thu-carsi",
          name: "Tsinghua University",
          chinese_name: "清华大学",
          kind: "carsi",
        },
        {
          id: "pku-wrd",
          name: "Peking University",
          chinese_name: "北京大学",
          kind: "wrd",
        },
        {
          id: "pku-carsi",
          name: "Peking University",
          chinese_name: "北京大学",
          kind: "carsi",
        },
        {
          id: "pumc-wrd",
          name: "Peking Union Medical College",
          chinese_name: "北京协和医学院",
          kind: "wrd",
        },
      ];

      const root = document.createElement("div");
      document.body.appendChild(root);
      const { host } = makeV21Host({
        client: {
          nativeFetchSchools: vi.fn(async () => ({ schools })),
        },
      });
      renderV21FetchTab(root, host);

      await vi.waitFor(() => {
        const select = root.querySelector<HTMLSelectElement>(
          '[data-pf-testid="v21-fetch-school-select"]'
        )!;
        expect(select.options.length).toBe(5);
      });

      const select = root.querySelector<HTMLSelectElement>(
        '[data-pf-testid="v21-fetch-school-select"]'
      )!;
      const labels = Array.from(select.options).map((o) =>
        (o.textContent ?? "").trim()
      );
      expect(new Set(labels).size).toBe(labels.length);
      expect(labels).toEqual([
        "自定义",
        "浙江大学",
        "清华大学",
        "北京大学",
        "北京协和医学院",
      ]);
      expect(
        labels.some((l) => l.includes("WebVPN") || l.includes("CARSI"))
      ).toBe(false);
    });

    it("enforces zero !important and scoped margin-reset rules in styles.css", () => {
      const cssPath = path.join(__dirname, "..", "styles.css");
      const css = fs.readFileSync(cssPath, "utf-8");
      const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");

      expect(cssNoComments).not.toMatch(/!important/i);
      expect(cssNoComments).toMatch(
        /\.pf-settings-scope\s+\.pf-upgrade-maint-section\s+h3\.pf-upgrade-maint-heading[^{]*\{[^}]*margin:\s*0;/
      );
      expect(cssNoComments).toMatch(
        /\.pf-settings-scope\s+\.pf-upgrade-maint-section\s+p\.setting-item-description[^{]*\{[^}]*margin:\s*0;/
      );
    });

    it("dashboard.ts Companion Outline reads canonical tier1_inventory.structure_tree.nodes (never fictional tier2_structure)", () => {
      const dashPath = path.join(
        __dirname,
        "..",
        "src",
        "views",
        "dashboard.ts"
      );
      const src = fs.readFileSync(dashPath, "utf-8");
      expect(src).not.toContain("tier2_structure");
      expect(src).toContain("tier1_inventory?.structure_tree?.nodes");
    });
  });

  describe("Archetype 5 — v2.1.4 P0 PDF open focus & Floating Orb live queue popover", () => {
    it("orb toolbox openPaperPdf calls openPaperPdf (never openPaperSplitReading) and focuses VIEW_TYPE_PAPERFORGE_PDF", async () => {
      const pdfLeaf = {
        getViewState: () => ({
          type: VIEW_TYPE_PAPERFORGE_PDF,
          state: { paperKey: "KEY1" },
        }),
        setViewState: vi.fn(async () => undefined),
        view: {},
        parent: { id: "grp-a" },
      };
      const getLeaf = vi.fn(() => pdfLeaf);
      const revealLeaf = vi.fn(async () => undefined);
      const setActiveLeaf = vi.fn();

      const plugin = Object.create(PaperForgePlugin.prototype) as InstanceType<
        typeof PaperForgePlugin
      > & {
        _buildOrbToolboxBridge: () => {
          openPaperPdf?: (paper: { key: string; notePath?: string }) => unknown;
        };
      };
      plugin.app = {
        workspace: {
          getLeavesOfType: vi.fn(() => []),
          getLeaf,
          revealLeaf,
          setActiveLeaf,
          getActiveViewOfType: vi.fn(() => null),
        },
        vault: {
          getAbstractFileByPath: vi.fn(() => null),
          getMarkdownFiles: vi.fn(() => []),
        },
      } as never;
      (
        plugin as unknown as { _baseSnapshotCache: unknown }
      )._baseSnapshotCache = {
        rows: {
          KEY1: {
            zotero_key: "KEY1",
            title: "Test Paper",
            main_note_path: "Lit/KEY1.md",
            has_pdf: true,
          },
        },
      };

      const splitSpy = vi.spyOn(plugin, "openPaperSplitReading");
      const openPdfSpy = vi.spyOn(plugin, "openPaperPdf");

      const bridge = plugin._buildOrbToolboxBridge();
      await bridge.openPaperPdf?.({ key: "KEY1", notePath: "Lit/KEY1.md" });

      expect(splitSpy).not.toHaveBeenCalled();
      expect(openPdfSpy).toHaveBeenCalledWith("KEY1");
      expect(pdfLeaf.setViewState).toHaveBeenCalledWith(
        expect.objectContaining({
          type: VIEW_TYPE_PAPERFORGE_PDF,
          active: true,
        })
      );
      expect(revealLeaf).toHaveBeenCalledWith(pdfLeaf);
      expect(setActiveLeaf).toHaveBeenCalledWith(pdfLeaf, { focus: true });

      const orbSrc = fs.readFileSync(
        path.join(__dirname, "..", "src", "views", "floating-orb.ts"),
        "utf-8"
      );
      expect(orbSrc).toContain('testid: "orb-paper-open-pdf"');
      expect(orbSrc).toContain('tip: zh ? "打开原文 PDF" : "Open PDF"');
    });

    it("openPaperSplitReading from an already-open note opens PDF in a split pane and keeps PDF focused", async () => {
      const noteFile = { path: "Lit/P1.md", basename: "P1", extension: "md" };
      const groupA = { id: "group-a" };
      const groupB = { id: "group-b" };
      const existingNoteLeaf = {
        getViewState: () => ({ type: "markdown", state: {} }),
        setViewState: vi.fn(async () => undefined),
        openFile: vi.fn(async () => undefined),
        view: { file: noteFile },
        parent: groupA,
      };
      const splitPdfLeaf = {
        getViewState: () => ({
          type: VIEW_TYPE_PAPERFORGE_PDF,
          state: { paperKey: "P1" },
        }),
        setViewState: vi.fn(async () => undefined),
        view: {},
        parent: groupB,
      };
      const getLeaf = vi.fn((mode?: string) => {
        if (mode === "split") return splitPdfLeaf;
        throw new Error(`Unexpected getLeaf(${String(mode)})`);
      });
      const revealLeaf = vi.fn(async () => undefined);
      const setActiveLeaf = vi.fn();

      const plugin = Object.create(PaperForgePlugin.prototype) as InstanceType<
        typeof PaperForgePlugin
      >;
      plugin.app = {
        vault: {
          getAbstractFileByPath: (p: string) =>
            p === "Lit/P1.md" ? noteFile : null,
          getMarkdownFiles: () => [noteFile],
        },
        workspace: {
          getLeavesOfType: (t: string) =>
            t === "markdown" ? [existingNoteLeaf] : [],
          getLeaf,
          revealLeaf,
          setActiveLeaf,
        },
      } as never;

      await plugin.openPaperSplitReading("P1", "Lit/P1.md");

      expect(getLeaf).toHaveBeenCalledWith("split");
      expect(splitPdfLeaf.setViewState).toHaveBeenCalledWith(
        expect.objectContaining({
          type: VIEW_TYPE_PAPERFORGE_PDF,
          active: true,
        })
      );
      // Last focused leaf must be the PDF, never the note!
      const lastActive =
        setActiveLeaf.mock.calls[setActiveLeaf.mock.calls.length - 1];
      expect(lastActive?.[0]).toBe(splitPdfLeaf);
      expect(lastActive?.[1]).toEqual({ focus: true });
    });

    it("openPaperSplitReading never buries an existing same-group PDF behind the Markdown note", async () => {
      const noteFile = { path: "Lit/P1.md", basename: "P1", extension: "md" };
      const sharedGroup = { id: "shared-group" };
      const existingNoteLeaf = {
        getViewState: () => ({ type: "markdown", state: {} }),
        setViewState: vi.fn(async () => undefined),
        openFile: vi.fn(async () => undefined),
        view: { file: noteFile },
        parent: sharedGroup,
      };
      const existingPdfLeaf = {
        getViewState: () => ({
          type: VIEW_TYPE_PAPERFORGE_PDF,
          state: { paperKey: "P1" },
        }),
        setViewState: vi.fn(async () => undefined),
        view: {},
        parent: sharedGroup,
      };
      const revealLeaf = vi.fn(async () => undefined);
      const setActiveLeaf = vi.fn();

      const plugin = Object.create(PaperForgePlugin.prototype) as InstanceType<
        typeof PaperForgePlugin
      >;
      plugin.app = {
        vault: {
          getAbstractFileByPath: (p: string) =>
            p === "Lit/P1.md" ? noteFile : null,
          getMarkdownFiles: () => [noteFile],
        },
        workspace: {
          getLeavesOfType: (t: string) =>
            t === "markdown"
              ? [existingNoteLeaf]
              : t === VIEW_TYPE_PAPERFORGE_PDF
                ? [existingPdfLeaf]
                : [],
          getLeaf: vi.fn(() => {
            throw new Error("Should reuse existing PDF leaf");
          }),
          revealLeaf,
          setActiveLeaf,
        },
      } as never;

      await plugin.openPaperSplitReading("P1", "Lit/P1.md");

      expect(revealLeaf).not.toHaveBeenCalledWith(existingNoteLeaf);
      expect(setActiveLeaf).not.toHaveBeenCalledWith(
        existingNoteLeaf,
        expect.anything()
      );
      const lastActive =
        setActiveLeaf.mock.calls[setActiveLeaf.mock.calls.length - 1];
      expect(lastActive?.[0]).toBe(existingPdfLeaf);
    });

    it("_mountFloatingOrb wires live getActivityProps so queue popover displays real embedStatusText (e.g. 已索引 949 篇)", () => {
      const plugin = Object.create(PaperForgePlugin.prototype) as InstanceType<
        typeof PaperForgePlugin
      > & {
        _mountFloatingOrb: () => void;
        _floatingOrb: PaperForgeFloatingOrb | null;
        _lastLocalStatus: Record<string, unknown> | null;
        _baseSnapshotCache: { rows: Record<string, unknown> } | null;
        _recentDaemonNotices: unknown[];
        _daemonJobs: Map<string, unknown>;
        _lastAutoSyncError: { message: string } | null;
        _ocrUpgradesReport: unknown;
        _upgradePlanCache: unknown;
        _ocrAutoUpgradePausedByUser: boolean;
        _ocrAutoUpgradeInFlight: boolean;
        _statusPopoverFilter: "all" | "alerts";
        _settingTab: unknown;
      };
      plugin.settings = {
        ...DEFAULT_SETTINGS,
        language: "zh",
        local_embedding_enabled: true,
        vector_db_provider_type: "onnx_local",
      } as PaperForgeSettings;
      plugin._floatingOrb = null;
      plugin._lastLocalStatus = {
        model_ready: true,
        ocr_done: 949,
        embedded_papers: 949,
        pending_papers: 0,
      };
      plugin._baseSnapshotCache = {
        rows: { A: { zotero_key: "A" }, B: { zotero_key: "B" } },
      };
      plugin._recentDaemonNotices = [];
      plugin._daemonJobs = new Map();
      plugin._lastAutoSyncError = null;
      plugin._ocrUpgradesReport = null;
      plugin._upgradePlanCache = null;
      plugin._ocrAutoUpgradePausedByUser = false;
      plugin._ocrAutoUpgradeInFlight = false;
      plugin._statusPopoverFilter = "all";
      plugin._settingTab = null;
      plugin.app = {
        workspace: {
          getActiveViewOfType: () => null,
          getActiveFile: () => null,
        },
        keymap: null,
      } as never;
      (plugin as unknown as { getClient: () => unknown }).getClient = () => ({
        getLocalEmbedStatus: vi.fn(async () => plugin._lastLocalStatus),
      });
      (
        plugin as unknown as { getActiveBackgroundTasks: () => unknown[] }
      ).getActiveBackgroundTasks = () => [];

      plugin._mountFloatingOrb();
      const orb = plugin._floatingOrb!;
      expect(orb).not.toBeNull();
      try {
        orb.openPopover("queue");
        const pop = document.querySelector<HTMLElement>(
          '[data-pf-testid="floating-orb-queue-popover"]'
        )!;
        expect(pop).not.toBeNull();
        expect(pop.textContent).toContain("已索引 949 篇");
        expect(pop.textContent).not.toContain("就绪 · 等待已解析文献");
        expect(pop.textContent).toContain("后台任务");
        expect(pop.textContent).toContain("全部就绪");
        expect(pop.textContent).not.toContain("后台活动中心");
        expect(pop.querySelector(".pf-status-popover-actions")).toBeNull();

        // Signature must include embedStatusText so live status updates re-render open drawer
        plugin._lastLocalStatus = {
          model_ready: true,
          ocr_done: 955,
          embedded_papers: 952,
          pending_papers: 3,
        };
        orb.update();
        expect(pop.textContent).toContain("3 篇待索引");
      } finally {
        orb.destroy();
      }
    });

    it("compact orb queue popover omits 2x2 footer and styles.css defines .pf-orb-queue-drawer padding & button resets with 0 !important", () => {
      const host = document.createElement("div");
      renderActivityPopover(host, {
        isZh: true,
        compact: true,
        paperCount: 949,
        tasks: [],
        syncErrorMessage: null,
        ocrIncompleteCount: 0,
        ocrStatusText: "已解析 949/950 篇",
        embedPaused: false,
        embedStatusText: "已索引 949 篇",
        feed: [],
        onPauseAll: vi.fn(),
        onPauseEmbed: vi.fn(),
        onResumeEmbed: vi.fn(),
        onPauseOcr: vi.fn(),
        onRepairOcr: vi.fn(),
        onSyncNow: vi.fn(),
        onClearFeed: vi.fn(),
        onOpenCompanion: vi.fn(),
        onOpenHub: vi.fn(),
        onOpenSettings: vi.fn(),
      });

      expect(host.classList.contains("is-compact")).toBe(true);
      expect(host.classList.contains("pf-elev-floating")).toBe(false);
      expect(host.textContent).toContain("后台任务");
      expect(host.textContent).toContain("全部就绪");
      expect(host.textContent).toContain("已索引 949 篇");
      expect(host.textContent).not.toContain("运行正常");
      expect(host.textContent).not.toContain("后台活动中心");
      expect(host.querySelector(".pf-status-popover-actions")).toBeNull();
      expect(
        host.querySelector('[data-pf-testid="pf-status-companion"]')
      ).toBeNull();
      expect(host.querySelector('[data-pf-testid="pf-status-hub"]')).toBeNull();
      expect(
        host.querySelector('[data-pf-testid="pf-status-settings"]')
      ).toBeNull();

      const cssPath = path.join(__dirname, "..", "styles.css");
      const cssNoComments = fs
        .readFileSync(cssPath, "utf-8")
        .replace(/\/\*[\s\S]*?\*\//g, "");
      expect(cssNoComments).not.toMatch(/!important/i);
      expect(cssNoComments).toMatch(
        /\.pf-orb-drawer\.pf-orb-queue-drawer\s*\{[^}]*width:\s*304px;[^}]*padding:\s*12px\s+14px;/
      );
      expect(cssNoComments).toMatch(
        /\.pf-orb-drawer\.pf-orb-queue-drawer\s+button\.pf-act-row-btn[^{]*\{[^}]*height:\s*24px;[^}]*padding:\s*0\s+10px;[^}]*box-shadow:\s*none;/
      );
    });

    it("floating orb follows the visible main panel (rootSplit) instead of lagging focus or sidebar clicks", () => {
      const rootSplit = { id: "root" };
      const rightSplit = { id: "right" };
      const tabGroup: { children: unknown[]; currentTab: number } = {
        children: [],
        currentTab: 0,
      };
      const baseFile = { path: "Literature Hub.base", extension: "base" };
      const baseLeaf = {
        parent: tabGroup,
        getRoot: () => rootSplit,
        view: {
          getViewType: () => "bases",
          file: baseFile,
        },
      };
      const fakePdfView = {
        getViewType: () => "paperforge-pdf-view",
        getState: () => ({ paperKey: "P_PDF_1" }),
        getPaperInfo: () => ({ key: "P_PDF_1", title: "Radiology MRI" }),
        getReadingTheme: () => "paper" as const,
        getFitWidth: () => true,
        getScale: () => 1.2,
        setReadingTheme: vi.fn(),
        setFitWidth: vi.fn(),
        resetZoom: vi.fn(),
        openCompanionNote: vi.fn(),
        getTranslationSnapshot: () => ({
          mode: "original" as const,
          status: "done" as const,
          pageCount: 6,
          hasApiKey: true,
          hasTransBin: true,
          targetLang: "zh",
          setMode: vi.fn(),
          startTranslate: vi.fn(),
          cancelTranslate: vi.fn(),
          setTargetLang: vi.fn(),
          openSettings: vi.fn(),
        }),
      };
      const pdfLeaf: {
        parent: { children: unknown[]; currentTab: number } | null;
        getRoot: () => unknown;
        view: typeof fakePdfView;
      } = {
        parent: tabGroup,
        getRoot: () => rootSplit,
        view: fakePdfView,
      };
      const emptyLeaf = {
        parent: tabGroup,
        getRoot: () => rootSplit,
        view: { getViewType: () => "empty" },
      };
      const sidebarLeaf = {
        parent: { children: [] as unknown[], currentTab: 0 },
        getRoot: () => rightSplit,
        view: { getViewType: () => "paperforge-status-view" },
      };
      sidebarLeaf.parent.children = [sidebarLeaf];
      tabGroup.children = [baseLeaf, pdfLeaf, emptyLeaf];

      const wsListeners = new Map<
        string,
        Array<(...args: unknown[]) => void>
      >();
      const ws = {
        rootSplit,
        rightSplit,
        leftSplit: { id: "left" },
        activeLeaf: baseLeaf as unknown,
        getActiveViewOfType: () => null, // focus hasn't entered PDF yet!
        getActiveFile: () => baseFile, // Obsidian keeps stale last FileView (.base)!
        getMostRecentLeaf: (root?: unknown) =>
          root === rootSplit
            ? (tabGroup.children[tabGroup.currentTab] ?? null)
            : ws.activeLeaf,
        iterateRootLeaves: (cb: (leaf: unknown) => void) => {
          for (const child of tabGroup.children) cb(child);
        },
        on: (name: string, cb: (...args: unknown[]) => void) => {
          const list = wsListeners.get(name) ?? [];
          list.push(cb);
          wsListeners.set(name, list);
          return { name, cb };
        },
      };
      const emit = (name: string, ...args: unknown[]) => {
        for (const cb of wsListeners.get(name) ?? []) cb(...args);
      };

      const plugin = Object.create(PaperForgePlugin.prototype) as InstanceType<
        typeof PaperForgePlugin
      > & {
        _mountFloatingOrb: () => void;
        _syncFloatingOrb: (t?: unknown, a?: unknown, leaf?: unknown) => void;
        _getOrbContextMode: (leaf?: unknown) => string;
        _buildOrbToolboxBridge: () => {
          getReaderAppearance: () => unknown;
          getActivePaper: () => { key: string } | null;
        };
        _floatingOrb: PaperForgeFloatingOrb | null;
        _lastOrbPanelLeaf: unknown;
        _baseSnapshotCache: { rows: Record<string, unknown> } | null;
        _recentDaemonNotices: unknown[];
        _daemonJobs: Map<string, unknown>;
      };
      plugin.settings = {
        ...DEFAULT_SETTINGS,
        language: "zh",
      } as PaperForgeSettings;
      plugin._floatingOrb = null;
      plugin._lastOrbPanelLeaf = null;
      plugin._baseSnapshotCache = { rows: {} };
      plugin._recentDaemonNotices = [];
      plugin._daemonJobs = new Map();
      plugin.app = {
        workspace: ws,
        vault: { getAbstractFileByPath: () => null },
        metadataCache: { getFileCache: () => undefined },
        keymap: null,
      } as never;
      (
        plugin as unknown as { registerEvent: (ref: unknown) => void }
      ).registerEvent = vi.fn();
      (plugin as unknown as { getClient: () => unknown }).getClient =
        () => ({});

      plugin._mountFloatingOrb();
      const orb = plugin._floatingOrb!;
      expect(orb).not.toBeNull();
      try {
        // 1. Starts on Library Base
        expect(orb.getContextMode()).toBe("library");

        // 2. User opens PDF from Library Base: PDF tab becomes active foreground tab,
        //    EVEN THOUGH ws.activeLeaf still lags on background baseLeaf,
        //    ws.getActiveFile() still returns Literature Hub.base,
        //    and ws.getActiveViewOfType(PaperForgePdfView) returns null!
        tabGroup.currentTab = 1;
        emit("layout-change");
        expect(orb.getContextMode()).toBe("pdf");
        const bridge = plugin._buildOrbToolboxBridge();
        expect(bridge.getReaderAppearance()).not.toBeNull();
        expect(bridge.getActivePaper()?.key).toBe("P_PDF_1");

        // 3. User clicks the Right Companion Sidebar while reading PDF -> stays "pdf"
        ws.activeLeaf = sidebarLeaf;
        emit("active-leaf-change", sidebarLeaf);
        expect(orb.getContextMode()).toBe("pdf");

        // 4. User switches to an empty tab while ws.getActiveFile() is still Literature Hub.base
        tabGroup.currentTab = 2;
        ws.activeLeaf = emptyLeaf;
        emit("active-leaf-change", emptyLeaf);
        expect(orb.getContextMode()).toBe("writing");

        // 5. User switches back to PDF, then closes the PDF tab exposing Library Base underneath
        tabGroup.currentTab = 1;
        ws.activeLeaf = pdfLeaf;
        emit("active-leaf-change", pdfLeaf);
        expect(orb.getContextMode()).toBe("pdf");

        pdfLeaf.parent = null;
        tabGroup.children = [baseLeaf, emptyLeaf];
        tabGroup.currentTab = 0;
        emit("layout-change");
        expect(orb.getContextMode()).toBe("library");
      } finally {
        orb.destroy();
      }
    });
  });
});
