import "obsidian-test-mocks/jest-setup";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { I18N_DICTIONARIES, getActiveLang, setLanguage, t } from "../src/i18n";
import {
  EMBED_PROVIDER_PRESETS,
  renderKernelDegradedBanner,
  renderV21FetchTab,
  renderV21KernelStorageTab,
  renderV21OcrEmbedTab,
  renderV21TopBar,
  type V21SettingsHost,
} from "../src/settings-v21-layout";
import { EMBEDDING_PRESETS } from "../src/views/domain-preview";
import { mountStorageExplorer } from "../src/views/storage-explorer";
import {
  renderAssetUpgradeCard,
  updateAssetUpgradeProgress,
} from "../src/views/asset-upgrade-card";
import { DEFAULT_SETTINGS, type PaperForgeSettings } from "../src/constants";
import { PaperForgeSettingTab } from "../src/settings";

beforeAll(() => {
  const win = globalThis.document?.defaultView;
  const proto = win?.HTMLElement?.prototype as unknown as Record<
    string,
    unknown
  >;
  if (!proto) return;
  const polyfill = (key: string, fn: unknown) => {
    if (!(key in proto)) proto[key] = fn;
  };
  polyfill("empty", function (this: HTMLElement) {
    this.innerHTML = "";
  });
  polyfill(
    "createDiv",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("div", opts);
    }
  );
  polyfill(
    "createSpan",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("span", opts);
    }
  );
});

function makeV21Host(
  overrides: Partial<V21SettingsHost> = {},
  settingsOverrides: Partial<PaperForgeSettings> = {}
): V21SettingsHost {
  const settings: PaperForgeSettings = {
    ...DEFAULT_SETTINGS,
    ...settingsOverrides,
  };
  return {
    isZh: true,
    version: "2.1.14",
    settings,
    getClient: () => null,
    saveSettings: vi.fn(async () => undefined),
    refresh: vi.fn(),
    setActiveTab: vi.fn(),
    getCachedCollections: () => [],
    rescanZotero: vi.fn(),
    pickFolder: vi.fn(async () => null),
    applyLibraryAndSync: vi.fn(),
    runManualSync: vi.fn(),
    authSetSecret: vi.fn(async () => ({ ok: true })),
    authDeleteSecret: vi.fn(async () => ({ ok: true })),
    registerCleanup: vi.fn(),
    renderOverviewBody: vi.fn(),
    renderAppearanceBody: vi.fn(),
    renderStorageBody: vi.fn(),
    renderHelpBody: vi.fn(),
    copyDiagnostic: vi.fn(),
    getAgentPlatformChoices: () => [],
    getAgentPresenceLabel: () => ({ label: "Idle", tone: "idle" }),
    getKernelState: () => null,
    setKernelState: vi.fn(),
    formatConnectionError: (raw) => raw,
    isConfigMigrationRequired: () => false,
    ...overrides,
  };
}

describe("Wave 1/2/3 UX: i18n L3 copy governance & key completeness", () => {
  it("separates empty-library base_empty_hint from filter zero-hit keys and exposes all peer keys", () => {
    setLanguage({} as never, "zh");
    expect(getActiveLang()).toBe("zh");
    expect(t("base_empty_hint")).toContain("同步 Zotero");
    expect(t("base_empty_hint")).not.toContain("筛选");
    expect(t("base_empty_filter_hint")).toContain("筛选");
    expect(t("orb_tool_translate")).toBe("翻译");
    expect(t("orb_fetch_project_label")).toBe("归入项目");
    expect(t("ctx_fetch_pdf")).toBe("抓取原文 PDF");
    expect(t("ctx_diag_repair_ocr")).toBe("诊断与修复 OCR");
    expect(t("ctx_copy_key_failed")).toBe("无法复制到剪贴板");
    expect(t("setup_data_title")).toBe("数据已可读");

    setLanguage({} as never, "en");
    expect(getActiveLang()).toBe("en");
    expect(t("base_empty_hint")).toContain("Sync from Zotero");
    expect(t("base_empty_filter_hint")).toContain("filter");
    expect(t("orb_tool_translate")).toBe("Translate");
    expect(t("orb_fetch_project_label")).toBe("Project");
    expect(t("ctx_fetch_pdf")).toBe("Fetch PDF");
  });

  it("clears L3 banned jargon and punctuation across i18n dictionaries", () => {
    const banned =
      /SQLite|zotero\.sqlite|\bMCP\b|Frontmatter|一键|[!！]|\[!!\]|\[OK\]|\[i\]/;
    for (const locale of ["en", "zh"] as const) {
      const violations: string[] = [];
      for (const [k, v] of Object.entries(I18N_DICTIONARIES[locale])) {
        if (banned.test(v)) {
          violations.push(`${locale}.${k}: ${v}`);
        }
      }
      expect(violations).toEqual([]);
    }
  });
});

describe("Wave 2/3 UX: Settings V2.1 (Tabs, OCR cold-start, Keyring, Fetch cleanup, Tab 6)", () => {
  beforeEach(() => {
    setLanguage({} as never, "zh");
  });

  it("shares single-source Embedding presets between domain-preview.ts and settings-v21-layout.ts (DashScope v4 & URLs)", () => {
    for (const preset of EMBED_PROVIDER_PRESETS) {
      if (preset.id === "custom") continue;
      const ssot = EMBEDDING_PRESETS.find((p) => p.id === preset.id);
      expect(ssot).toBeDefined();
      expect(preset.baseUrl).toBe(ssot!.baseUrl);
      expect(preset.model).toBe(ssot!.model);
      expect(preset.keyUrl).toBe(ssot!.signupUrl ?? "");
    }
    const ds = EMBED_PROVIDER_PRESETS.find((p) => p.id === "dashscope");
    expect(ds?.model).toBe("text-embedding-v4");
  });

  it("Tab 3 cold-start native_pdf injection keeps strictly one active button (zero double-active)", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    let resolveKernel!: (v: unknown) => void;
    const kernelPromise = new Promise((r) => {
      resolveKernel = r;
    });
    const host = makeV21Host(
      {
        getKernelState: () => null,
        getClient: () =>
          ({
            kernelState: vi.fn(() => kernelPromise),
          }) as never,
      },
      { ocr_provider: "native_pdf" as never }
    );

    renderV21OcrEmbedTab(root, host);
    expect(root.querySelector(".pf-v21-ocr-seg-slot")).not.toBeNull();
    // Before async kernelState resolves, exactly 1 button is active (fallback paddleocr)
    expect(
      root.querySelectorAll(
        '[data-pf-testid="v21-ocr-provider-seg"] button.is-active'
      )
    ).toHaveLength(1);

    resolveKernel({
      engine_capabilities: {
        daemon: { available: true },
        ocr_rs: { available: true },
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    const activeBtns = Array.from(
      root.querySelectorAll<HTMLButtonElement>(
        '[data-pf-testid="v21-ocr-provider-seg"] button.is-active'
      )
    );
    expect(activeBtns).toHaveLength(1);
    expect(activeBtns[0].getAttribute("data-pf-testid")).toBe(
      "v21-ocr-provider-native_pdf"
    );
    expect(
      root
        .querySelector('[data-pf-testid="v21-ocr-provider-paddleocr"]')
        ?.getAttribute("aria-pressed")
    ).toBe("false");
    root.remove();
  });

  it("Tab 6 removes top-level duplicate database compact button and clean L3 copy", () => {
    const root = document.createElement("div");
    const host = makeV21Host();
    renderV21KernelStorageTab(root, host);
    expect(
      root.querySelector('[data-pf-testid="v21-storage-compact-btn"]')
    ).toBeNull();
    expect(root.textContent).not.toContain("一键优化");
    expect(root.textContent).not.toContain("一键配置");
  });

  it("Keyring row supports two-step Clear Key and passes unsaved input value to Test Connection", async () => {
    const root = document.createElement("div");
    const authDeleteSecret = vi.fn(async () => ({ ok: true }));
    const nativeProviderTest = vi.fn(async () => ({
      reachable: true,
      latency_ms: 42,
    }));
    const host = makeV21Host(
      {
        authDeleteSecret,
        getClient: () => ({ nativeProviderTest }) as never,
      },
      { ocr_provider: "paddleocr", _paddleocr_configured: true }
    );

    renderV21OcrEmbedTab(root, host);
    const input = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="v21-ocr-key-input"]'
    )!;
    const testBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-ocr-key-test"]'
    )!;
    const clearBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-ocr-key-clear"]'
    )!;

    // 1. Test connection forwards unsaved input value
    input.value = "unsaved-live-token-123";
    testBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(nativeProviderTest).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "unsaved-live-token-123" })
    );

    // 2. First click arms confirmation; second click executes authDeleteSecret
    expect(clearBtn.hidden).toBe(false);
    clearBtn.click();
    expect(authDeleteSecret).not.toHaveBeenCalled();
    expect(clearBtn.getAttribute("data-pf-confirming")).toBe("1");
    clearBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(authDeleteSecret).toHaveBeenCalledWith("ocr");
    expect(host.settings._paddleocr_configured).toBe(false);
    expect(clearBtn.hidden).toBe(true);
  });

  it("Tab 5 registers window event listener cleanups and unbinds cleanly on dispose", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const cleanups: Array<() => void> = [];
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const host = makeV21Host({
      registerCleanup: (fn) => cleanups.push(fn),
    });

    renderV21FetchTab(root, host);
    expect(cleanups.length).toBeGreaterThanOrEqual(2);
    for (const fn of cleanups) fn();
    expect(removeSpy).toHaveBeenCalledWith(
      "paperforge:fetch-status-changed",
      expect.any(Function)
    );
    removeSpy.mockRestore();
    root.remove();
  });

  it("Top 6-tab bar supports WAI-ARIA Tabs ArrowRight/ArrowLeft/Home/End keyboard navigation", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const setActiveTab = vi.fn();
    const host = makeV21Host({ setActiveTab });

    renderV21TopBar(root, host, "overview");
    const tablist = root.querySelector<HTMLElement>('[role="tablist"]')!;
    const overviewTab = root.querySelector<HTMLButtonElement>(
      '[data-pf-v21-tab="overview"]'
    )!;
    const zoteroTab = root.querySelector<HTMLButtonElement>(
      '[data-pf-v21-tab="zotero"]'
    )!;
    expect(overviewTab.getAttribute("tabindex")).toBe("0");
    expect(zoteroTab.getAttribute("tabindex")).toBe("-1");

    overviewTab.focus();
    tablist.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
    );
    expect(setActiveTab).toHaveBeenLastCalledWith("zotero");

    tablist.dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true })
    );
    expect(setActiveTab).toHaveBeenLastCalledWith("kernel_storage");

    tablist.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true })
    );
    expect(setActiveTab).toHaveBeenLastCalledWith("overview");
    root.remove();
  });

  it("Kernel degraded banner renders Retry and Open Maintenance CTAs", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const setActiveTab = vi.fn();
    const kernelState = vi.fn(async () => ({
      engine_capabilities: { daemon: { available: true } },
    }));
    const host = makeV21Host({
      setActiveTab,
      getKernelState: () =>
        ({
          engine_capabilities: { daemon: { available: false } },
        }) as never,
      getClient: () => ({ kernelState }) as never,
    });

    const banner = renderKernelDegradedBanner(root, host);
    expect(banner.hidden).toBe(false);
    const openBtn = banner.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-kernel-banner-open-maint"]'
    )!;
    const retryBtn = banner.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-kernel-banner-retry"]'
    )!;
    expect(openBtn).not.toBeNull();
    expect(retryBtn).not.toBeNull();

    openBtn.click();
    expect(setActiveTab).toHaveBeenCalledWith("kernel_storage");

    retryBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(kernelState).toHaveBeenCalled();
    root.remove();
  });
});

describe("Wave 2 UX: Express Setup Card 2 neutral state, in-place updates & post-sync landing card", () => {
  it("uses neutral is-optional pill on Card 2 and expands/switches sub-tabs in-place without calling display()", () => {
    setLanguage({} as never, "zh");
    const plugin = {
      app: { vault: { adapter: { getBasePath: () => "/tmp/pf-test-vault" } } },
      manifest: { version: "2.1.14" },
      settings: {
        ...DEFAULT_SETTINGS,
        _setup_complete: false,
      },
      saveSettings: vi.fn(async () => undefined),
      getClient: () => null,
    };
    const tab = new PaperForgeSettingTab(plugin.app as never, plugin as never);
    tab.containerEl = document.createElement("div");
    tab.display();

    const toggle = tab.containerEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="express-ai-toggle"]'
    )!;
    expect(toggle).not.toBeNull();
    const pill = toggle.querySelector(".pf-express-pill")!;
    expect(pill.classList.contains("is-optional")).toBe(true);
    expect(pill.classList.contains("is-warn")).toBe(false);

    const displaySpy = vi.spyOn(tab, "display");
    toggle.click();
    expect(displaySpy).not.toHaveBeenCalled();

    const ocrIn = tab.containerEl.querySelector<HTMLInputElement>(
      '[data-pf-testid="express-ocr-input"]'
    )!;
    ocrIn.value = "draft-secret-ocr";
    ocrIn.dispatchEvent(new Event("input"));

    const embedTabBtn = tab.containerEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="express-ai-tab-embed"]'
    )!;
    embedTabBtn.click();
    expect(displaySpy).not.toHaveBeenCalled();

    // Switch back to OCR tab -> unsaved draft is preserved
    const ocrTabBtn = tab.containerEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="express-ai-tab-ocr"]'
    )!;
    ocrTabBtn.click();
    expect(displaySpy).not.toHaveBeenCalled();
    expect(
      tab.containerEl.querySelector<HTMLInputElement>(
        '[data-pf-testid="express-ocr-input"]'
      )?.value
    ).toBe("draft-secret-ocr");
  });

  it("surfaces post-sync setup-data-card on Overview after Express Setup completes and allows dismissing in-place", () => {
    setLanguage({} as never, "zh");
    const plugin = {
      app: { vault: { adapter: { getBasePath: () => "/tmp/pf-test-vault" } } },
      manifest: { version: "2.1.14" },
      settings: {
        ...DEFAULT_SETTINGS,
        _setup_complete: true,
      },
      saveSettings: vi.fn(async () => undefined),
      getClient: () => null,
    };
    const tab = new PaperForgeSettingTab(plugin.app as never, plugin as never);
    (
      tab as unknown as { _showPostSetupLanding: boolean }
    )._showPostSetupLanding = true;
    const host = document.createElement("div");
    tab._renderOverviewTab(host);

    const card = host.querySelector('[data-pf-testid="setup-data-card"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain(t("setup_data_title"));

    const dismiss = card!.querySelector<HTMLButtonElement>(
      '[data-pf-testid="setup-data-card-dismiss"]'
    )!;
    dismiss.click();
    expect(host.querySelector('[data-pf-testid="setup-data-card"]')).toBeNull();
  });
});

describe("Wave 2 UX: Storage Explorer error/retry, Trash empty filter, WAI-ARIA tabs & L3 copy", () => {
  beforeEach(() => {
    setLanguage({} as never, "zh");
  });

  it("renders inline error & retry for overall load failure, loadBrowse failure, and Trash drilldown failure", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    let snapFail = true;
    let browseFail = true;
    let drillFail = true;

    const api = {
      storageSnapshot: vi.fn(async () => {
        if (snapFail) {
          snapFail = false;
          throw new Error("daemon offline");
        }
        return {
          engine: "rust_native",
          total_bytes: 1024,
          components: [],
          papers: {
            total: 10,
            states: {
              searchable: { count: 5, keys: [] },
              never_ocr: { count: 5, keys: ["K1"] },
            },
          },
          trash: {
            total_items: 2,
            total_bytes: 512,
            groups: [
              {
                group_id: "grp-1",
                display_name: "页面缓存清理",
                category: "page_cache",
                item_count: 2,
                total_bytes: 512,
                sample_keys: ["K1"],
              },
              {
                group_id: "grp-2",
                display_name: "历史数据库备份",
                category: "backups",
                item_count: 1,
                total_bytes: 256,
                sample_keys: ["K2"],
              },
            ],
          },
        };
      }),
      storageBrowse: vi.fn(async () => {
        if (browseFail) {
          browseFail = false;
          throw new Error("browse io error");
        }
        return {
          breadcrumbs: [{ name: ".paperforge", path: "" }],
          entries: [
            { name: "paperforge.db", rel_path: "paperforge.db", bytes: 512 },
          ],
          total_entries: 1,
          total_bytes: 512,
        };
      }),
      storageTrashItems: vi.fn(async () => {
        if (drillFail) {
          drillFail = false;
          throw new Error("trash read error");
        }
        return {
          total: 1,
          items: [{ display_name: "p1.png", paper_key: "K1", bytes: 128 }],
        };
      }),
      storageOpStart: vi.fn(async () => ({})),
    };

    const handle = mountStorageExplorer(host, {
      app: {} as never,
      api,
      onRunOcrForKeys: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 15));

    // 1. Overall load failure shows retry button and recovers on click
    const loadRetry = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="storage-load-retry"]'
    )!;
    expect(loadRetry).not.toBeNull();
    loadRetry.click();
    await new Promise((r) => setTimeout(r, 15));

    // 2. L3 copy check: no 未 OCR or 一键解析全部
    expect(host.textContent).not.toContain("未 OCR");
    expect(host.textContent).toContain("待解析");
    host
      .querySelector<HTMLButtonElement>('[data-pf-paper-state="never_ocr"]')
      ?.click();
    expect(host.textContent).not.toContain("一键解析全部");
    expect(host.textContent).toContain("解析全部");

    // 3. Trash drilldown failure shows error + retry and recovers
    host
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="trash-group-expand-btn"]'
      )!
      .click();
    await new Promise((r) => setTimeout(r, 15));
    expect(
      host.querySelector('[data-pf-testid="trash-drill-error"]')
    ).not.toBeNull();
    host
      .querySelector<HTMLButtonElement>('[data-pf-testid="trash-drill-retry"]')!
      .click();
    await new Promise((r) => setTimeout(r, 15));
    expect(host.textContent).toContain("p1.png");

    // 4. Trash filter 0-hit renders empty state + Clear Filter restores list
    const searchInput = host.querySelector<HTMLInputElement>(
      '[data-pf-testid="trash-search-input"]'
    )!;
    searchInput.value = "NONEXISTENT_XYZ_999";
    searchInput.dispatchEvent(new Event("input"));
    expect(
      host.querySelector('[data-pf-testid="trash-filter-empty"]')
    ).not.toBeNull();
    host
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="trash-filter-clear"]'
      )!
      .click();
    expect(
      host.querySelector('[data-pf-testid="trash-filter-empty"]')
    ).toBeNull();
    expect(host.textContent).toContain("页面缓存清理");

    // 5. WAI-ARIA Tabs + ArrowRight switches to File Browser & loadBrowse shows error + retry
    const tablist = host.querySelector<HTMLElement>('[role="tablist"]')!;
    const ovTab = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="storage-tab-overview"]'
    )!;
    const brTab = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="storage-tab-browser"]'
    )!;
    expect(ovTab.getAttribute("role")).toBe("tab");
    expect(ovTab.getAttribute("aria-selected")).toBe("true");
    tablist.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
    );
    expect(brTab.getAttribute("aria-selected")).toBe("true");
    await new Promise((r) => setTimeout(r, 15));
    expect(
      host.querySelector('[data-pf-testid="storage-browse-error"]')
    ).not.toBeNull();
    host
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="storage-browse-retry"]'
      )!
      .click();
    await new Promise((r) => setTimeout(r, 15));
    expect(host.textContent).toContain("paperforge.db");

    handle.destroy();
    host.remove();
  });
});

describe("Wave 2 UX: Asset Upgrade Card (>20 +N more, humanized errors, indeterminate bar, unified buttons)", () => {
  it("shows +N more with Show All expansion, humanizes error badges with collapsed tech details, keeps indeterminate bar visible, and unifies .pf-kit-btn", () => {
    setLanguage({} as never, "zh");
    const root = document.createElement("div");

    // 1. Indeterminate progress bar stays visible with is-indeterminate
    const runCard = renderAssetUpgradeCard(root, {
      isRunning: true,
      localRebuildable: 0,
      totalPapers: 10,
      progress: { current: 0, total: 0, key: "P1" },
      canStop: true,
      onStop: vi.fn(),
    })!;
    const bar = runCard.querySelector<HTMLElement>(".pf-asset-upgrade-bar")!;
    const fill = runCard.querySelector<HTMLElement>(
      ".pf-asset-upgrade-bar-fill"
    )!;
    expect(bar.hidden).toBe(false);
    expect(fill.classList.contains("is-indeterminate")).toBe(true);
    updateAssetUpgradeProgress(runCard, { current: 3, total: 10, key: "P3" });
    expect(fill.classList.contains("is-indeterminate")).toBe(false);
    expect(fill.style.width).toBe("30%");

    // 2. >20 quarantined items render +5 more and expand all on click, with humanized badges
    const qRoot = document.createElement("div");
    const items = Array.from({ length: 25 }, (_, i) => ({
      zotero_key: `KEY_${i + 1}`,
      error_class: "permanent",
      error_code: "layout_err",
      error_msg: `ValueError: bad bbox #${i + 1}`,
      retry_count: 1,
      remediation_zh: "版式异常，已隔离",
      remediation_en: "Layout error",
    }));
    renderAssetUpgradeCard(qRoot, {
      isRunning: false,
      localRebuildable: 0,
      totalPapers: 50,
      quarantinedItems: items,
      quarantineOpen: true,
      onRetryQuarantined: vi.fn(),
    });

    // Initially 20 rows + "+5 更多" footer
    expect(
      qRoot.querySelectorAll(".pf-asset-upgrade-quarantine-row")
    ).toHaveLength(20);
    const moreRow = qRoot.querySelector(
      '[data-pf-testid="quarantine-more-row"]'
    );
    expect(moreRow?.textContent).toContain("+5 更多");

    // Badge shows humanized label, raw technical error lives inside collapsed <details>
    const firstBadge = qRoot.querySelector(".pf-quarantine-badge")!;
    expect(firstBadge.textContent).toBe("版式解析受阻");
    const techDetails = qRoot.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="quarantine-tech-details"]'
    )!;
    expect(techDetails).not.toBeNull();
    expect(techDetails.open).toBe(false);
    expect(techDetails.textContent).toContain("layout_err");

    // Expand all -> renders all 25 rows
    qRoot
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="quarantine-show-all"]'
      )!
      .click();
    expect(
      qRoot.querySelectorAll(".pf-asset-upgrade-quarantine-row")
    ).toHaveLength(25);

    // Unified button classes: every action button uses .pf-kit-btn
    const actionBtns = Array.from(qRoot.querySelectorAll("button")).filter(
      (b) => !b.classList.contains("pf-recovery-title-btn")
    );
    expect(actionBtns.length).toBeGreaterThan(0);
    for (const btn of actionBtns) {
      expect(btn.classList.contains("pf-kit-btn")).toBe(true);
    }
  });
});
