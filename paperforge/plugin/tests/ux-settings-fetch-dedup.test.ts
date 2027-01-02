// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { setLanguage } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";
import {
  renderV21FetchTab,
  type V21SettingsHost,
} from "../src/settings-v21-layout";
import { renderStorageMigrationMaintenanceSection } from "../src/views/upgrade-modal";
import { DEFAULT_SETTINGS, type PaperForgeSettings } from "../src/constants";
import type { PaperForgeClient } from "../src/client/paperforge-client";

function makeFullTabHarness(clientOverrides: Record<string, unknown> = {}) {
  const settings: PaperForgeSettings = {
    ...DEFAULT_SETTINGS,
    language: "zh",
    _setup_complete: true,
  };
  let configuredSchoolId = "";
  let configuredMode = "auto";
  let configuredWebvpnBase = "";
  const client = {
    nativeFetchDiagnostics: vi.fn(async () => ({
      available: true,
      network_mode: configuredMode === "webvpn" ? "webvpn" : "direct",
      institution_mode: configuredMode,
      chrome_ready: true,
      school_id: configuredSchoolId,
      webvpn_base: configuredWebvpnBase,
      configured_keys: {},
    })),
    nativeFetchSchools: vi.fn(async () => ({
      schools: [
        {
          id: "zju-wrd",
          name: "Zhejiang University",
          chinese_name: "浙江大学",
          kind: "wrd",
        },
      ],
    })),
    nativeFetchConfigure: vi.fn(async (patch: Record<string, unknown>) => {
      if (typeof patch.school_id === "string") {
        configuredSchoolId = patch.school_id;
      }
      if (typeof patch.institution_mode === "string") {
        configuredMode = patch.institution_mode;
      }
      if (typeof patch.webvpn_base === "string") {
        configuredWebvpnBase = patch.webvpn_base;
      }
      return { ok: true };
    }),
    nativeZoteroCollections: vi.fn(async () => ({ collections: [] })),
    fetchDetectUrl: vi.fn(async () => ({
      detected_mode: "webvpn",
      matched_school: { id: "zju-wrd", name: "浙江大学" },
      explanation_zh: "识别为 WebVPN 网关",
      suggested_config: {
        institution_mode: "webvpn",
        school_id: "zju-wrd",
        webvpn_base: "https://webvpn.zju.edu.cn",
      },
    })),
    fetchDiagnostics: vi.fn(async () => ({
      verification_proof: {
        honest_verdict: { level: "verified", headline_zh: "已生效" },
      },
    })),
    kernelState: vi.fn(async () => null),
    ...clientOverrides,
  };
  const plugin = {
    app: {
      vault: {
        configDir: ".obsidian",
        getName: () => "test-vault",
        adapter: { exists: vi.fn(async () => false) },
      },
      workspace: { onLayoutReady: (cb: () => void) => cb() },
    },
    settings,
    manifest: { version: "2.1.15" },
    saveSettings: vi.fn(async () => undefined),
    loadSettings: vi.fn(async () => undefined),
    getClient: () => client as unknown as PaperForgeClient,
    needsConfigMigration: () => false,
    getAgentPresence: () => ({
      state: "connected",
      has_connected_before: true,
      active_sessions: [],
    }),
    getActiveBackgroundTasks: () => [],
  };
  const app = plugin.app as unknown as App;
  const tab = new PaperForgeSettingTab(app, plugin as never);
  tab.containerEl = document.createElement("div");
  document.body.appendChild(tab.containerEl);
  return { tab, root: tab.containerEl, client, settings, plugin };
}

function ensureDomHelpers(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const makeEl = (
    tag: string,
    opts?: {
      cls?: string;
      text?: string;
      type?: string;
      placeholder?: string;
      attr?: Record<string, string>;
    }
  ) => {
    const node = document.createElement(tag);
    if (opts?.cls) node.className = opts.cls;
    if (opts?.text !== undefined) node.textContent = opts.text;
    if (opts?.type && "type" in node) {
      (node as HTMLInputElement).type = opts.type;
    }
    if (opts?.placeholder && "placeholder" in node) {
      (node as HTMLInputElement).placeholder = opts.placeholder;
    }
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) node.setAttribute(k, v);
    }
    return node;
  };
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
      const node = makeEl("div", opts);
      this.appendChild(node);
      return node;
    };
  }
  if (!proto.createSpan) {
    proto.createSpan = function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const node = makeEl("span", opts);
      this.appendChild(node);
      return node;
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
        placeholder?: string;
        attr?: Record<string, string>;
      }
    ) {
      const node = makeEl(tag, opts);
      this.appendChild(node);
      return node;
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
    }) => makeEl("div", opts);
  }
}

describe("Settings UX fixes — Fetch deduplication, cold-open timeout, rollback downgrade", () => {
  beforeEach(() => {
    ensureDomHelpers();
    setLanguage({} as never, "zh");
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("renders ONE unified card-wrapped Fetch flow with inline detect & verify, collapsed manual picker, valid configure modes, and plain inbox copy", async () => {
    const { tab, root, client, settings } = makeFullTabHarness();
    tab.activeTab = "fetch";
    tab.display();

    // Quiet 1-line intro (no duplicate Download Help card), single flat selection grid, single manual disclosure
    expect(
      root.querySelectorAll('[data-pf-testid="fetch-quiet-intro"]')
    ).toHaveLength(1);
    expect(
      root.querySelector('[data-pf-testid="fetch-honest-note"]')
    ).toBeNull();
    expect(
      root.querySelectorAll('[data-pf-testid="fetch-identity-grid"]')
    ).toHaveLength(1);

    const manualDisc = root.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="v21-fetch-manual-disclosure"]'
    )!;
    expect(manualDisc).not.toBeNull();
    expect(manualDisc.open).toBe(false);
    expect(manualDisc.querySelector("summary")?.textContent).toContain(
      "手动选择高校或自定义地址"
    );
    expect(
      manualDisc.querySelector('[data-pf-testid="v21-fetch-school-select"]')
    ).not.toBeNull();
    expect(
      manualDisc.querySelector('[data-pf-testid="v21-fetch-inst-mode-seg"]')
    ).not.toBeNull();
    expect(
      manualDisc.querySelector('[data-pf-testid="v21-fetch-custom-webvpn-row"]')
    ).not.toBeNull();

    // Smart paste button sits inline right beside its input (NOT in floating .pf-feedback-actions)
    const detectBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="webvpn-detect-btn"]'
    )!;
    expect(detectBtn.closest(".pf-fetch-detect-inline")).not.toBeNull();
    expect(detectBtn.closest(".pf-feedback-actions")).toBeNull();

    // Live verify button sits inside status card actions row (NOT floating outside cards)
    const verifyBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="webvpn-live-verify-btn"]'
    )!;
    const statusActions = verifyBtn.closest(".pf-fetch-status-actions");
    expect(statusActions).not.toBeNull();
    expect(
      statusActions?.querySelector(
        '[data-pf-testid="v21-fetch-companion-status"]'
      )
    ).not.toBeNull();
    expect(
      statusActions?.querySelector(
        '[data-pf-testid="v21-fetch-diagnostics-btn"]'
      )
    ).not.toBeNull();

    // Plain Chinese copy — no residual jargon
    expect(root.textContent).not.toContain("两边解耦互不影响");
    expect(root.textContent).toContain("在文献中心再自由归入项目");

    // Clicking identity cards sends VALID daemon institution_mode values (direct/webvpn/auto)
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-fetch-identity="campus_direct"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(client.nativeFetchConfigure).toHaveBeenCalledWith({
        institution_mode: "direct",
        institution_enabled: true,
      });
    });

    root
      .querySelector<HTMLButtonElement>('[data-pf-fetch-identity="oa_only"]')!
      .click();
    await vi.waitFor(() => {
      expect(client.nativeFetchConfigure).toHaveBeenCalledWith({
        institution_mode: "auto",
        institution_enabled: false,
      });
    });

    // Smart paste detect + apply syncs manual school picker & identity state
    const detectInput = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="webvpn-detect-input"]'
    )!;
    detectInput.value = "https://webvpn.zju.edu.cn";
    detectBtn.click();
    await vi.waitFor(() => {
      expect(
        root.querySelector('[data-pf-testid="webvpn-detect-apply"]')
      ).not.toBeNull();
    });
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="webvpn-detect-apply"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(
        (settings as unknown as Record<string, unknown>).fetch_identity
      ).toBe("webvpn");
      expect(
        root.querySelector<HTMLSelectElement>(
          '[data-pf-testid="v21-fetch-school-select"]'
        )?.value
      ).toBe("zju-wrd");
    });
  });

  it("never gets stuck on 检测中… when daemon is offline, returns null, or times out", async () => {
    // Case 1: client is null -> honest offline status immediately
    const offlineRoot = document.createElement("div");
    document.body.appendChild(offlineRoot);
    renderV21FetchTab(offlineRoot, {
      isZh: true,
      version: "2.1.15",
      settings: { ...DEFAULT_SETTINGS },
      getClient: () => null,
      saveSettings: async () => undefined,
      getCachedCollections: () => [],
    } as unknown as V21SettingsHost);
    expect(
      offlineRoot.querySelector('[data-pf-testid="v21-fetch-companion-status"]')
        ?.textContent
    ).toBe("本地引擎未连接");
    expect(
      offlineRoot.querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-fetch-install-btn"]'
      )?.hidden
    ).toBe(true);

    // Case 2: both diagnostics and fallback return null -> honest unavailable (not 未安装)
    const nullRoot = document.createElement("div");
    document.body.appendChild(nullRoot);
    renderV21FetchTab(nullRoot, {
      isZh: true,
      version: "2.1.15",
      settings: { ...DEFAULT_SETTINGS },
      getClient: () =>
        ({
          nativeFetchDiagnostics: vi.fn(async () => null),
          nativeFetchSchools: vi.fn(async () => ({ schools: [] })),
        }) as unknown as PaperForgeClient,
      saveSettings: async () => undefined,
      getCachedCollections: () => [],
    } as unknown as V21SettingsHost);
    await vi.waitFor(() => {
      expect(
        nullRoot.querySelector('[data-pf-testid="v21-fetch-companion-status"]')
          ?.textContent
      ).toContain("暂未获取状态");
    });
    expect(
      nullRoot.querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-fetch-install-btn"]'
      )?.hidden
    ).toBe(true);

    // Case 3: hanging diagnostic RPC times out gracefully after 8s
    vi.useFakeTimers();
    const hangRoot = document.createElement("div");
    document.body.appendChild(hangRoot);
    renderV21FetchTab(hangRoot, {
      isZh: true,
      version: "2.1.15",
      settings: { ...DEFAULT_SETTINGS },
      getClient: () =>
        ({
          nativeFetchDiagnostics: vi.fn(() => new Promise(() => {})),
          nativeFetchSchools: vi.fn(async () => ({ schools: [] })),
        }) as unknown as PaperForgeClient,
      saveSettings: async () => undefined,
      getCachedCollections: () => [],
    } as unknown as V21SettingsHost);
    expect(
      hangRoot.querySelector('[data-pf-testid="v21-fetch-companion-status"]')
        ?.textContent
    ).toContain("检测中");
    await vi.advanceTimersByTimeAsync(8100);
    expect(
      hangRoot.querySelector('[data-pf-testid="v21-fetch-companion-status"]')
        ?.textContent
    ).toContain("检测超时");
  });

  it("downgrades Tab 6 rollback button away from primary mod-cta to subdued warning class", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const mockApp = {
      vault: { configDir: ".obsidian", getName: () => "test-vault" },
      workspace: {},
    } as unknown as App;
    renderStorageMigrationMaintenanceSection(
      host,
      mockApp,
      {
        vaultUpgradeRollback: vi.fn(async () => ({ rolled_back: true })),
      } as unknown as PaperForgeClient,
      {
        needs_upgrade: false,
        rollback_available: true,
        cleanup_candidates: [],
      } as never,
      () => undefined
    );
    const rbBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="vault-upgrade-rollback-btn"]'
    )!;
    expect(rbBtn).not.toBeNull();
    expect(rbBtn.classList.contains("mod-cta")).toBe(false);
    expect(rbBtn.classList.contains("pf-action-btn--secondary")).toBe(true);
    expect(rbBtn.classList.contains("pf-btn-warn-subtle")).toBe(true);
  });

  it("Wave 3: embedded Overview Help flattens nested <details>, normalizes legacy targetTab, copies diagnostics cleanly, and shortens Overview Agent pill", async () => {
    const { tab, root } = makeFullTabHarness();
    tab.activeTab = "overview";
    tab.display();

    // Open Overview help disclosure -> embedded Help omits eyebrow/heading/nested <details>
    const disc = root.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="v21-overview-help-disclosure"]'
    )!;
    expect(disc).not.toBeNull();
    disc.open = true;
    disc.dispatchEvent(new Event("toggle"));
    const body = disc.querySelector(".pf-set-disclosure-body")!;
    expect(body.querySelector(".pf-cc-eyebrow")).toBeNull();
    expect(body.querySelector("details.pf-help-support-card")).toBeNull();
    expect(
      body.querySelector("div.pf-help-support-card.is-embedded")
    ).not.toBeNull();

    // Legacy targetTab "ocr" normalizes to "ocr_embed", unknown falls back to "overview"
    const handle = (
      tab as unknown as {
        _handleActionableErrorAction: (kind: string, tab?: string) => void;
      }
    )._handleActionableErrorAction.bind(tab);
    handle("open_settings_tab", "ocr");
    expect(tab.activeTab).toBe("ocr_embed");
    handle("open_settings_tab", "nonexistent_tab_xyz");
    expect(tab.activeTab).toBe("overview");

    // Compact Overview Agent badge pill shortens configured_idle text
    const hostEl = document.createElement("div");
    (
      tab as unknown as {
        _renderAgentPresenceBadge: (
          el: HTMLElement,
          p: Record<string, unknown>,
          includeTool: boolean,
          opts?: { compactOverview?: boolean }
        ) => void;
      }
    )._renderAgentPresenceBadge(
      hostEl,
      {
        state: "configured_idle",
        has_connected_before: false,
        active_sessions: [],
        configured_platforms: ["claude"],
      },
      false,
      { compactOverview: true }
    );
    expect(hostEl.textContent?.trim()).toBe("已配置");
  });
});
