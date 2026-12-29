// @vitest-environment jsdom
/**
 * PaperForge 2.1.0 Settings UI & SDK Canonical Alignment Tests
 *
 * Verifies:
 * - All 6 flat segmented tabs render cleanly without redundant .pf-cc-topbar-activity
 * - 1-line kernel.state health strip displays live capabilities
 * - Zotero tab binds strictly to canonical fields and hides EasyScholar key on local_only
 * - OCR tab shows ONLY real fields, conditional paddleocr/mineru/native_pdf rows, hides API key on native_pdf, zero fake toggles
 * - Embed tab hides remote base/model/key when onnx_local is active, shows them on openai_sdk/requests
 * - Save-stage errors never emit test-connection prefixes (routed through resolveUiReaction)
 * - Reading & Trans tab binds strictly to trans_default_view, trans_target_lang, trans keyring key
 * - Fetch tab binds strictly to fetch_default_collection, fetch_unpaywall_email, Chrome readiness (NO Web Viewer!)
 * - Kernel & Storage tab calls storageCompact(true) and mcpInstall
 * - 1.5.11 legacy migration banner works cleanly on the v2.1.0 shell
 * - v21-settings.css.fragment has ZERO !important
 */
import * as fs from "fs";
import * as path from "path";
import { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, createUnknownEnvelope } from "../src/constants";
import { setLanguage } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";
import { V21_SETTINGS_TABS } from "../src/settings-v21-layout";
import { PaperForgeClient } from "../src/client/paperforge-client";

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

function makeHarness(overrides?: {
  settings?: Record<string, unknown>;
  client?: Record<string, unknown>;
  needsConfigMigration?: () => boolean;
}) {
  const app = new App();
  const configSet = vi.fn(async () => ({}));
  const authSetSecret = vi.fn(async () => true);
  const storageCompact = vi.fn(async () => ({
    reclaimed_bytes: 2 * 1024 * 1024,
  }));
  const mcpInstall = vi.fn(async () => ({ installed: true }));
  const nativeZoteroCollections = vi.fn(async () => ({
    collections: [
      { key: "CERV1234", name: "宫颈癌", paper_count: 42, top_level: true },
      { key: "OVAR5678", name: "卵巢癌", paper_count: 28, top_level: true },
    ],
  }));
  const nativeEmbedStatus = vi.fn(async () => ({
    available: true,
    latency_ms: 1.8,
  }));
  const embedStatus = vi.fn(async () => ({
    vector_count: 186,
  }));
  const kernelState = vi.fn(async () => ({
    config_state: { status: "ok" },
    recommended_action: "none",
    engine_capabilities: {
      daemon: { available: true, version: "2.1.0" },
      python_optional: { available: false, required: false },
      ocr_rs: { available: true },
      embed: { available: true, running: true },
      trans: { available: true },
      fetch: { available: true },
    },
  }));
  const nativeTransStatus = vi.fn(async () => ({ available: true }));
  const nativeFetchStatus = vi.fn(async () => ({
    available: true,
    chrome_session_ready: true,
  }));
  const nativeProviderModels = vi.fn(async () => ({
    models: ["deepseek-chat", "deepseek-reasoner"],
    total: 2,
    elapsed_ms: 145,
  }));
  const nativeProviderTest = vi.fn(async () => ({
    reachable: true,
    latency_ms: 210,
    message: "ok",
    model_count: 2,
  }));
  const nativeFetchSchools = vi.fn(async () => ({
    schools: [
      {
        id: "zju",
        name: "Zhejiang University",
        chinese_name: "浙江大学",
        kind: "wrdvpn",
        webvpn_base: "https://webvpn.zju.edu.cn",
      },
    ],
  }));
  const nativeFetchDiagnostics = vi.fn(async () => ({
    available: true,
    network_mode: "webvpn",
    school_id: "zju",
    school_name: "浙江大学",
    institution_mode: "webvpn",
    webvpn_base: "https://webvpn.zju.edu.cn",
    webvpn_valid: true,
    chrome_ready: true,
    chrome_path: "C:/Chrome/chrome.exe",
    session_count: 2,
    proxy_url: "http://127.0.0.1:7890",
    unpaywall_email: "lin@zju.edu.cn",
    configured_keys: {
      openalex: true,
      elsevier: false,
      wiley: false,
      springer: false,
    },
  }));
  const nativeFetchConfigure = vi.fn(async () => ({ ok: true }));
  const nativeFetchLogin = vi.fn(async () => ({
    launched: true,
    kind: "webvpn",
  }));

  const client = {
    configSet,
    authSetSecret,
    storageCompact,
    mcpInstall,
    nativeZoteroCollections,
    nativeEmbedStatus,
    embedStatus,
    kernelState,
    nativeTransStatus,
    nativeFetchStatus,
    nativeProviderModels,
    nativeProviderTest,
    nativeFetchSchools,
    nativeFetchDiagnostics,
    nativeFetchConfigure,
    nativeFetchLogin,
    probe: vi.fn(async () => createUnknownEnvelope("installation")),
    isOperationActive: () => false,
    ...(overrides?.client ?? {}),
  };

  const plugin = {
    app,
    manifest: { version: "2.1.0" },
    settings: {
      ...DEFAULT_SETTINGS,
      language: "zh",
      _setup_complete: true,
      ...(overrides?.settings ?? {}),
    },
    saveSettings: vi.fn(async () => undefined),
    getClient: () => client,
    needsConfigMigration: overrides?.needsConfigMigration ?? (() => false),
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

describe("PaperForge 2.1.0 Settings UI & SDK Canonical Alignment", () => {
  beforeEach(() => {
    ensureDomHelpers();
    setLanguage({} as never, "zh");
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders exactly 6 flat top tabs, hides healthy kernel telemetry from top bar, and places kernel.state strip in Tab 6 diagnostics", async () => {
    const { tab, root } = makeHarness();
    tab.display();

    const tabs = Array.from(
      root.querySelectorAll<HTMLElement>("[data-pf-v21-tab]")
    );
    expect(tabs).toHaveLength(6);
    expect(tabs.map((el) => el.getAttribute("data-pf-v21-tab"))).toEqual(
      V21_SETTINGS_TABS.map((t) => t.id)
    );
    expect(root.querySelector(".pf-cc-topbar-activity")).toBeNull();
    // Healthy kernel telemetry strip is moved out of top of all 6 tabs
    expect(
      root.querySelector('[data-pf-testid="v21-kernel-state-strip"]')
    ).toBeNull();
    const alertBanner = root.querySelector<HTMLElement>(
      '[data-pf-testid="v21-kernel-degraded-banner"]'
    );
    expect(alertBanner?.hidden).toBe(true);

    // Tab 6 ("存储与维护") houses the full kernel.state strip inside collapsed Advanced diagnostics
    tab.activeTab = "kernel_storage";
    tab.display();
    const advDisc = root.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="v21-advanced-dev-disclosure"]'
    );
    expect(advDisc).not.toBeNull();
    expect(advDisc?.open).toBe(false);
    expect(
      root.querySelector('[data-pf-testid="v21-kernel-state-strip"]')
    ).not.toBeNull();

    await vi.waitFor(() => {
      const text =
        root.querySelector('[data-pf-testid="v21-kernel-state-strip"]')
          ?.textContent ?? "";
      expect(text).toContain("本地引擎 2.1.0 已就绪");
      expect(text).toContain("原生模式");
      expect(text).toContain("OCR");
      expect(text).toContain("Embed");
      expect(text).toContain("Trans");
      expect(text).toContain("Fetch");
    });
  });

  it("Zotero tab binds canonical fields and hides EasyScholar key when local_only is selected", async () => {
    const { tab, root, client } = makeHarness({
      settings: { journal_metrics_mode: "auto" },
    });
    tab.activeTab = "zotero";
    tab.display();

    expect(
      root.querySelector('[data-pf-testid="v21-easyscholar-key-row"]')
    ).not.toBeNull();
    await vi.waitFor(() => {
      expect(client.nativeZoteroCollections).toHaveBeenCalled();
      expect(root.textContent).toContain("宫颈癌");
    });

    const localOnlyBtn = Array.from(
      root.querySelectorAll<HTMLButtonElement>(
        '[data-pf-testid="v21-journal-metrics-mode"] button'
      )
    ).find((b) => b.textContent?.includes("仅本地"));
    expect(localOnlyBtn).toBeTruthy();
    localOnlyBtn!.click();

    await vi.waitFor(() => {
      expect(client.configSet).toHaveBeenCalledWith(
        "journal_metrics_mode",
        "local_only"
      );
      expect(
        root.querySelector('[data-pf-testid="v21-easyscholar-key-row"]')
      ).toBeNull();
    });
  });

  it("OCR tab shows ONLY PaddleOCR | MinerU (no 离线 PDFium) with unified key link and test", async () => {
    // 1. PaddleOCR
    const p1 = makeHarness({ settings: { ocr_provider: "paddleocr" } });
    p1.tab.activeTab = "ocr_embed";
    p1.tab.display();
    const ocrBtns = Array.from(
      p1.root.querySelectorAll('[data-pf-testid="v21-ocr-provider-seg"] button')
    );
    expect(ocrBtns.map((b) => b.textContent)).toEqual(["PaddleOCR", "MinerU"]);
    expect(p1.root.textContent).not.toContain("离线 PDFium");
    expect(
      p1.root
        .querySelector('[data-pf-testid="v21-ocr-key-link"]')
        ?.getAttribute("href")
    ).toContain("aistudio.baidu.com");
    expect(
      p1.root.querySelector('[data-pf-testid="v21-paddleocr-model-row"]')
    ).not.toBeNull();
    expect(
      p1.root.querySelector('[data-pf-testid="v21-paddleocr-url-disclosure"]')
    ).not.toBeNull();
    expect(
      p1.root.querySelector('[data-pf-testid="v21-mineru-mode-row"]')
    ).toBeNull();
    expect(p1.root.textContent).not.toContain("图表原位保真");

    // Test button calls native.provider.test and displays real latency
    p1.root
      .querySelector<HTMLButtonElement>('[data-pf-testid="v21-ocr-key-test"]')!
      .click();
    await vi.waitFor(() => {
      expect(p1.client.nativeProviderTest).toHaveBeenCalledWith(
        expect.objectContaining({ service: "ocr", provider: "paddleocr" })
      );
      expect(
        p1.root.querySelector('[data-pf-testid="v21-ocr-key-status"]')
          ?.textContent
      ).toContain("210 ms");
    });

    // 2. MinerU
    const p2 = makeHarness({ settings: { ocr_provider: "mineru" } });
    p2.tab.activeTab = "ocr_embed";
    p2.tab.display();
    expect(
      p2.root
        .querySelector('[data-pf-testid="v21-ocr-key-link"]')
        ?.getAttribute("href")
    ).toContain("mineru.net");
    expect(
      p2.root.querySelector('[data-pf-testid="v21-mineru-mode-row"]')
    ).not.toBeNull();
    expect(
      p2.root.querySelector('[data-pf-testid="v21-paddleocr-model-row"]')
    ).toBeNull();

    // 3. Legacy stored native_pdf silently falls back without rendering PDFium option
    const p3 = makeHarness({ settings: { ocr_provider: "native_pdf" } });
    p3.tab.activeTab = "ocr_embed";
    p3.tab.display();
    expect(
      p3.root.querySelector('[data-pf-testid="v21-ocr-provider-native_pdf"]')
    ).toBeNull();
    expect(p3.root.textContent).not.toContain("PDFium");
  });

  it("Embed tab merges Custom / Ollama, hides remote rows on onnx_local, and fetches live models", async () => {
    const local = makeHarness({
      settings: {
        local_embedding_enabled: true,
        vector_db_provider_type: "onnx_local",
      },
    });
    local.tab.activeTab = "ocr_embed";
    local.tab.display();

    expect(
      local.root.querySelector('[data-pf-testid="v21-embed-remote-base-row"]')
    ).toBeNull();
    expect(
      local.root.querySelector('[data-pf-testid="v21-embed-remote-model-row"]')
    ).toBeNull();
    expect(
      local.root.querySelector('[data-pf-testid="v21-embed-key-row"]')
    ).toBeNull();
    expect(
      local.root.querySelector('[data-pf-testid="v21-embed-preset-custom"]')
        ?.textContent
    ).toBe("自定义 / Ollama");
    expect(local.root.textContent).not.toContain("本地 Ollama");

    await vi.waitFor(() => {
      expect(
        local.root.querySelector('[data-pf-testid="v21-local-embed-status"]')
          ?.textContent
      ).toContain("1.8 ms");
      expect(
        local.root.querySelector('[data-pf-testid="v21-embed-index-count"]')
          ?.textContent
      ).toContain("186");
    });

    const remote = makeHarness({
      settings: {
        local_embedding_enabled: false,
        vector_db_provider_type: "openai_sdk",
        vector_db_api_base: "https://api.siliconflow.cn/v1",
      },
    });
    remote.tab.activeTab = "ocr_embed";
    remote.tab.display();

    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-remote-model-row"]')
    ).not.toBeNull();
    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-key-row"]')
    ).not.toBeNull();
    expect(
      remote.root
        .querySelector('[data-pf-testid="v21-embed-key-link"]')
        ?.getAttribute("href")
    ).toContain("siliconflow.cn");
    expect(
      remote.root.querySelector(
        '[data-pf-testid="v21-embed-preset-siliconflow"]'
      )
    ).not.toBeNull();
    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-preset-dashscope"]')
    ).not.toBeNull();
    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-preset-zhipu"]')
    ).not.toBeNull();
    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-preset-openai"]')
    ).not.toBeNull();
    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-preset-custom"]')
    ).not.toBeNull();

    const inputBefore = remote.root.querySelector<HTMLInputElement>(
      '[data-pf-testid="v21-embed-api-model-input"]'
    )!;
    const selBefore = remote.root.querySelector<HTMLSelectElement>(
      '[data-pf-testid="v21-embed-model-select"]'
    )!;
    expect(inputBefore.hidden).toBe(false);
    expect(selBefore.hidden).toBe(true);

    remote.root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-embed-fetch-models"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(remote.client.nativeProviderModels).toHaveBeenCalledWith(
        expect.objectContaining({ service: "embed" })
      );
      expect(selBefore.hidden).toBe(false);
      expect(selBefore.classList.contains("pf-is-hidden")).toBe(false);
      // True single-box combo: <input> hides once <select> is populated!
      expect(inputBefore.hidden).toBe(true);
      expect(inputBefore.classList.contains("pf-is-hidden")).toBe(true);
    });
    const options = Array.from(selBefore.options).map((o) => o.value);
    expect(options[options.length - 1]).toBe("__custom__");
    expect(selBefore.options[selBefore.options.length - 1].textContent).toBe(
      "自定义输入…"
    );
    // Picking __custom__ swaps back to <input> cleanly
    selBefore.value = "__custom__";
    selBefore.dispatchEvent(new Event("change", { bubbles: true }));
    expect(selBefore.hidden).toBe(true);
    expect(selBefore.classList.contains("pf-is-hidden")).toBe(true);
    expect(inputBefore.hidden).toBe(false);
    expect(inputBefore.classList.contains("pf-is-hidden")).toBe(false);
  });

  it("routes OCR keyring save errors through resolveUiReaction without test-connection prefix", async () => {
    const authSetSecret = vi.fn(async () => {
      throw new Error("OCR 连通测试失败：keyring locked");
    });
    const { tab, root } = makeHarness({
      settings: { ocr_provider: "paddleocr" },
      client: { authSetSecret },
    });
    tab.activeTab = "ocr_embed";
    tab.display();

    const input = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="v21-ocr-key-input"]'
    )!;
    const saveBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-ocr-key-save"]'
    )!;
    input.value = "sk-test-secret";
    saveBtn.click();

    await vi.waitFor(() => {
      const statusText =
        root.querySelector('[data-pf-testid="v21-ocr-key-status"]')
          ?.textContent ?? "";
      expect(statusText.length).toBeGreaterThan(0);
      expect(statusText).not.toContain("OCR 连通测试失败");
    });
  });

  it("Reading & Trans tab binds 3-mode trans_default_view, normalizes legacy values, and binds trans prefs", async () => {
    const { tab, root, client } = makeHarness({
      settings: {
        trans_default_view: "overlay",
        trans_target_lang: "zh",
      },
    });
    tab.activeTab = "reading_trans";
    tab.display();

    expect(
      root.querySelector('[data-pf-testid="v21-pdf-dark-default"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="v21-highlight-swatch-yellow"]')
    ).not.toBeNull();
    const viewSeg = root.querySelector(
      '[data-pf-testid="v21-trans-default-view"]'
    )!;
    const viewBtns = Array.from(viewSeg.querySelectorAll("button"));
    expect(viewBtns.map((b) => b.textContent)).toEqual([
      "原文",
      "原位译文",
      "对照并排",
    ]);
    expect(viewBtns[1].getAttribute("aria-pressed")).toBe("true");
    expect(root.textContent).not.toContain("沉浸双语");
    expect(root.textContent).toContain("原位排版双语对照");
    expect(root.textContent).not.toContain("PaperForge-trans");
    expect(
      root.querySelector('[data-pf-testid="v21-trans-target-lang-select"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="v21-trans-key-row"]')
    ).not.toBeNull();

    // Legacy "bilingual" also normalizes cleanly to "translated"
    const leg = makeHarness({ settings: { trans_default_view: "bilingual" } });
    leg.tab.activeTab = "reading_trans";
    leg.tab.display();
    const legBtns = Array.from(
      leg.root.querySelectorAll(
        '[data-pf-testid="v21-trans-default-view"] button'
      )
    );
    expect(legBtns[1].getAttribute("aria-pressed")).toBe("true");

    // Clicking "对照并排" persists "side_by_side"
    viewBtns[2].click();
    await vi.waitFor(() => {
      expect(client.configSet).toHaveBeenCalledWith(
        "trans_default_view",
        "side_by_side"
      );
    });

    await vi.waitFor(() => {
      expect(
        root.querySelector('[data-pf-testid="v21-trans-companion-status"]')
          ?.textContent
      ).toContain("已就绪");
    });

    const langSelect = root.querySelector<HTMLSelectElement>(
      '[data-pf-testid="v21-trans-target-lang-select"]'
    )!;
    langSelect.value = "en";
    langSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      expect(client.configSet).toHaveBeenCalledWith("trans_target_lang", "en");
    });

    // Unified provider presets + merged 自定义 / Ollama + 4-option font preset
    expect(
      root.querySelector('[data-pf-testid="v21-trans-provider-custom"]')
        ?.textContent
    ).toBe("自定义 / Ollama");
    expect(
      root
        .querySelector('[data-pf-testid="v21-trans-key-link"]')
        ?.getAttribute("href")
    ).toContain("deepseek.com");
    const fontBtns = Array.from(
      root.querySelectorAll<HTMLButtonElement>(
        '[data-pf-testid="v21-trans-font-preset-seg"] button'
      )
    );
    expect(fontBtns.map((b) => b.textContent)).toEqual([
      "书刊中宋",
      "思源宋体",
      "传统宋体",
      "现代等线",
    ]);
    fontBtns[3].click();
    await vi.waitFor(() => {
      expect(client.configSet).toHaveBeenCalledWith(
        "trans_font_preset",
        "modern_sans"
      );
    });
  });

  it("Fetch tab stays ultra-minimal with collapsed disclosure, schools, diagnostics, login, and publisher keys", async () => {
    const { tab, root, client } = makeHarness();
    tab.activeTab = "fetch";
    tab.display();

    // Collapsed by default so first glance stays super clean
    const disc = root.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="v21-fetch-advanced-disclosure"]'
    )!;
    expect(disc).not.toBeNull();
    expect(disc.open).toBe(false);

    await vi.waitFor(() => {
      expect(
        root.querySelector('[data-pf-testid="v21-fetch-companion-status"]')
          ?.textContent
      ).toContain("WebVPN");
      expect(
        root.querySelector('[data-pf-testid="v21-fetch-school-select"]')
          ?.textContent
      ).toContain("浙江大学");
      const sel = root.querySelector<HTMLSelectElement>(
        '[data-pf-testid="v21-fetch-default-collection-select"]'
      );
      expect(sel?.textContent).toContain("宫颈癌");
    });

    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-fetch-chrome-login-btn"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(client.nativeFetchLogin).toHaveBeenCalledWith("webvpn");
    });

    const email = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="v21-fetch-unpaywall-email-input"]'
    )!;
    email.value = "lin@med.edu";
    email.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      expect(client.configSet).toHaveBeenCalledWith(
        "fetch_unpaywall_email",
        "lin@med.edu"
      );
      expect(client.nativeFetchConfigure).toHaveBeenCalledWith({
        unpaywall_email: "lin@med.edu",
      });
    });
    expect(root.textContent).not.toContain("启用 Web Viewer");
    expect(
      root.querySelector('[data-pf-testid="v21-fetch-key-openalex-link"]')
    ).not.toBeNull();
    const springerLink = root.querySelector<HTMLAnchorElement>(
      '[data-pf-testid="v21-fetch-key-springer-link"]'
    )!;
    expect(springerLink).not.toBeNull();
    expect(springerLink.title).toContain("Open Access API");
    expect(springerLink.title).toContain("Full Text API");
  });

  it("Kernel & Storage tab exposes Obsidian startup boost, vault dirs, MCP install, and calls storageCompact(true)", async () => {
    const appFiles = new Map<string, string>();
    const { tab, root, client, plugin } = makeHarness();
    (plugin.app as unknown as { vault: unknown }).vault = {
      configDir: ".obsidian",
      adapter: {
        exists: vi.fn(async (p: string) => appFiles.has(p)),
        read: vi.fn(async (p: string) => appFiles.get(p) ?? "{}"),
        write: vi.fn(async (p: string, d: string) => {
          appFiles.set(p, d);
        }),
      },
    };
    appFiles.set(
      ".obsidian/app.json",
      JSON.stringify({ userIgnoreFilters: ["Archive/"] })
    );
    tab.activeTab = "kernel_storage";
    tab.display();

    expect(
      root.querySelector('[data-pf-testid="v21-dir-system_dir"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="v21-dir-resources_dir"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="v21-dir-literature_dir"]')
    ).not.toBeNull();
    expect(
      root.querySelector('[data-pf-testid="v21-dir-base_dir"]')
    ).not.toBeNull();

    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-obsidian-ignore-btn"]'
      )!
      .click();
    await vi.waitFor(() => {
      const saved = JSON.parse(appFiles.get(".obsidian/app.json") || "{}");
      expect(saved.userIgnoreFilters).toContain("Archive/");
      expect(saved.userIgnoreFilters).toContain("Resources/.*/fulltext\\.md$");
      expect(
        root.querySelector('[data-pf-testid="v21-obsidian-ignore-status"]')
          ?.textContent
      ).toContain("已优化 · 跳过 4 类机器文件");
    });

    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-mcp-install-btn"]'
      )!
      .click();
    // W2-04: duplicate top-level compact button removed; DB optimization lives solely in Storage Explorer
    expect(
      root.querySelector('[data-pf-testid="v21-storage-compact-btn"]')
    ).toBeNull();

    await vi.waitFor(() => {
      expect(client.mcpInstall).toHaveBeenCalled();
    });
  });

  it("preserves 1.5.11 legacy migration banner inside the v2.1.0 6-tab shell", () => {
    const { tab, root } = makeHarness({
      needsConfigMigration: () => true,
    });
    tab.display();

    expect(
      root.querySelector('[data-pf-testid="config-migration-banner"]')
    ).not.toBeNull();
    expect(root.querySelectorAll("[data-pf-v21-tab]")).toHaveLength(6);
  });

  it("merged styles.css includes v2.1.0 settings rules and ZERO !important declarations", () => {
    const cssPath = path.resolve(__dirname, "../styles.css");
    const css = fs.readFileSync(cssPath, "utf-8");
    expect(css).toContain(".pf-set-kernel-strip");
    expect(css).toContain(".pf-set-row");
    expect(css).toContain(".pf-orb-root.has-popover .pf-orb-tool-tip");
    expect(css).toContain("right: 54px;");
    expect(css).not.toMatch(/!important/i);
  });

  it("QA S1/S2/S4/S5/S6: key head stays above desc, base URL stacks above presets, Zotero path is stacked, Agent hint sits in copy", () => {
    // S1 + S2 (OCR & remote Embed)
    const ocr = makeHarness({
      settings: {
        ocr_provider: "paddleocr",
        local_embedding_enabled: false,
        vector_db_provider_type: "openai_sdk",
      },
    });
    ocr.tab.activeTab = "ocr_embed";
    ocr.tab.display();
    for (const prefix of ["v21-ocr-key-row", "v21-embed-key-row"]) {
      const copy = ocr.root.querySelector(
        `[data-pf-testid="${prefix}"] .pf-set-row-copy`
      )!;
      expect(
        copy.firstElementChild?.classList.contains("pf-set-key-head")
      ).toBe(true);
      expect(
        copy.querySelector(".pf-set-key-head .pf-set-row-label")
      ).not.toBeNull();
    }
    const modelRow = ocr.root.querySelector(
      '[data-pf-testid="v21-embed-remote-model-row"]'
    )!;
    expect(modelRow.classList.contains("is-wide-input-row")).toBe(true);
    const modelCtrl = modelRow.querySelector(".pf-set-row-ctrl")!;
    expect(
      modelCtrl.firstElementChild?.classList.contains("pf-set-input-wrap")
    ).toBe(true);

    // S1 (Zotero EasyScholar) + S5 (Zotero data dir stacked full-width)
    const zot = makeHarness({ settings: { journal_metrics_mode: "auto" } });
    zot.tab.activeTab = "zotero";
    zot.tab.display();
    const easyCopy = zot.root.querySelector(
      '[data-pf-testid="v21-easyscholar-key-row"] .pf-set-row-copy'
    )!;
    expect(
      easyCopy.firstElementChild?.classList.contains("pf-set-key-head")
    ).toBe(true);
    const dirRow = zot.root.querySelector('[data-pf-field="zotero_data_dir"]')!;
    expect(dirRow.classList.contains("is-stacked")).toBe(true);
    expect(dirRow.classList.contains("is-path-row")).toBe(true);

    // S1 (Reading & Trans key)
    const tr = makeHarness();
    tr.tab.activeTab = "reading_trans";
    tr.tab.display();
    const trCopy = tr.root.querySelector(
      '[data-pf-testid="v21-trans-key-row"] .pf-set-row-copy'
    )!;
    expect(
      trCopy.firstElementChild?.classList.contains("pf-set-key-head")
    ).toBe(true);

    // S4 (v2.1.2: redundant agent_platform row removed; consolidated into single MCP row)
    const ks = makeHarness();
    ks.tab.activeTab = "kernel_storage";
    ks.tab.display();
    expect(
      ks.root.querySelector('[data-pf-field="agent_platform"]')
    ).toBeNull();
    expect(
      ks.root.querySelector(
        '[data-pf-testid="v21-agent-mcp-row"] .pf-set-row-desc'
      )
    ).not.toBeNull();
  });

  it("R4 cold relaunch: display() renders topbar even when presence throws, settings are pending, or activeTab is unknown", () => {
    const h1 = makeHarness();
    (h1.plugin as { refreshAgentPresence?: () => void }).refreshAgentPresence =
      () => {
        throw new Error("cold boot race");
      };
    h1.tab.activeTab = "legacy-unknown-tab";
    h1.tab.display();
    expect(
      h1.root.querySelector('[data-pf-testid="v21-settings-topbar"]')
    ).not.toBeNull();
    expect(
      h1.root.querySelector('[data-pf-testid="v21-panel-overview"]')
    ).not.toBeNull();
    expect(
      (h1.tab as unknown as { _displayInProgress: boolean })._displayInProgress
    ).toBe(false);

    const h2 = makeHarness();
    (h2.plugin as { settings: unknown }).settings = undefined;
    h2.tab.display();
    expect(
      h2.root.querySelector('[data-pf-testid="v21-settings-topbar"]')
    ).not.toBeNull();
  });

  it("Express Setup shows Rust-native zero-Python copy when native kernel is ready", async () => {
    const { tab, root } = makeHarness({
      settings: {
        _setup_complete: false,
        zotero_data_dir: "D:/zotero",
        zotero_selected_collections: ["CERV1234"],
      },
      client: {
        zoteroDetect: vi.fn(async () => ({
          found: true,
          zotero_dir: "D:/zotero",
          total_papers: 42,
          collections: [
            {
              key: "CERV1234",
              name: "宫颈癌",
              item_count: 42,
              top_level: true,
            },
          ],
        })),
      },
    });
    (tab as unknown as { _kernelStateCache: unknown })._kernelStateCache = {
      engine_capabilities: {
        daemon: { available: true, version: "2.1.0" },
        python_optional: { available: false, required: false },
      },
    };
    (tab as unknown as { _zoteroDetectRan: boolean })._zoteroDetectRan = true;
    (tab as unknown as { _zoteroDetectData: unknown })._zoteroDetectData = {
      found: true,
      zotero_dir: "D:/zotero",
      total_papers: 42,
      collections: [
        { key: "CERV1234", name: "宫颈癌", item_count: 42, top_level: true },
      ],
    };
    tab.display();
    const text = root.textContent ?? "";
    expect(text).toContain("本地引擎已就绪");
    expect(text).toContain("立即导入已选 1 个集合");
    expect(text).not.toContain("无需手动装 Python");
    expect(text).not.toContain("安装引擎并导入");
  });

  it("Express Setup & dual-PDF translation CSS use scoped selectors and 0 !important", () => {
    const cssPath = path.resolve(__dirname, "../styles.css");
    const css = fs.readFileSync(cssPath, "utf-8");
    for (const sel of [
      ".pf-setup-journey button.pf-express-ai-head-btn",
      ".pf-setup-journey button.pf-express-ai-tab",
      ".pf-setup-journey button.pf-express-preset-chip",
      ".pf-setup-journey button.pf-secret-eye-btn",
      ".pf-trans-pdf-canvas",
      ".pf-trans-sbs-pane",
      ".pf-trans-sbs-scroll",
      ".pf-trans-sbs-page-wrap",
      ".pf-trans-sbs-canvas",
      ".pf-trans-status-pill",
    ]) {
      expect(css).toContain(sel);
    }
    expect(css).not.toMatch(/!important/i);
  });

  it("QA S3: zero-Python Rust mode Overview reflects live kernel.state without engine_not_installed or detection_failed", async () => {
    try {
      const { tab, root } = makeHarness({
        settings: { zotero_data_dir: "D:/zotero" },
        client: {
          hasDaemonRpc: () => true,
          kernelState: vi.fn(async () => ({
            config_state: { status: "ok" },
            recommended_action: "none",
            engine_capabilities: {
              daemon: { available: true, version: "2.0.44" },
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
        const hero = root.querySelector<HTMLElement>("[data-pf-decision]");
        expect(hero).not.toBeNull();
        expect(hero?.getAttribute("data-pf-decision")).not.toBe(
          "engine_not_installed"
        );
        expect(root.textContent).toContain("本地引擎 v2.0.44");
        expect(root.textContent).not.toContain("检测响应无效");
        expect(root.textContent).not.toContain("本地计算引擎尚未安装");
      });
    } finally {
      // Zero-Python: no managed-runtime spies
    }
  });

  it("v2.1.2: Kernel & Storage removes redundant Agent platform select and strips garbled 't' client name", async () => {
    const { tab, root } = makeHarness();
    (tab as unknown as { _agentPresenceCache: unknown })._agentPresenceCache = {
      state: "configured_idle",
      active_sessions: [],
      total_active: 0,
      has_connected_before: true,
      last_client_name: "t",
      historical_clients: ["t", "claude-code"],
      configured_platforms: ["claude-code", "cursor"],
    };
    tab.activeTab = "kernel_storage";
    tab.display();

    expect(
      root.querySelector('[data-pf-testid="v21-agent-platform-select"]')
    ).toBeNull();
    expect(root.textContent).not.toContain("默认 Agent 平台");
    const mcpRow = root.querySelector('[data-pf-testid="v21-agent-mcp-row"]')!;
    expect(mcpRow).not.toBeNull();
    expect(mcpRow.textContent).toContain("Claude Code · Cursor");
    expect(mcpRow.textContent).not.toContain("已接入 t");
    expect(
      root.querySelector('[data-pf-testid="v21-mcp-install-btn"]')?.textContent
    ).toBe("配置 AI 助手");
  });

  it("v2.1.2: shows one-click Install button for missing fetch & trans companions and refreshes state on success", async () => {
    const companionBins = await import("../src/services/companion-bins");
    const installSpy = vi
      .spyOn(companionBins, "ensureCompanionBinaryById")
      .mockImplementation(async (id) => `/tmp/bin/paperforge-${id}`);
    try {
      let fetchInstalled = false;
      const nativeFetchSchools = vi.fn(async () => ({
        schools: fetchInstalled
          ? [
              {
                id: "zju",
                name: "Zhejiang University",
                chinese_name: "浙江大学",
                webvpn_base: "https://webvpn.zju.edu.cn",
                kind: "webvpn",
              },
            ]
          : [],
      }));
      const nativeFetchDiagnostics = vi.fn(async () => ({
        available: fetchInstalled,
        network_mode: fetchInstalled ? "oa_only" : "uninstalled",
        chrome_ready: false,
      }));
      const fetchHarness = makeHarness({
        client: {
          nativeFetchDiagnostics,
          nativeFetchSchools,
        },
      });
      fetchHarness.tab.activeTab = "fetch";
      fetchHarness.tab.display();

      await vi.waitFor(() => {
        const btn = fetchHarness.root.querySelector<HTMLButtonElement>(
          '[data-pf-testid="v21-fetch-install-btn"]'
        )!;
        expect(btn.hidden).toBe(false);
        expect(btn.textContent).toBe("安装组件");
      });

      fetchInstalled = true;
      fetchHarness.root
        .querySelector<HTMLButtonElement>(
          '[data-pf-testid="v21-fetch-install-btn"]'
        )!
        .click();

      await vi.waitFor(() => {
        expect(installSpy).toHaveBeenCalledWith(
          "fetch",
          expect.objectContaining({ forceCheck: true })
        );
        expect(
          fetchHarness.root.querySelector<HTMLButtonElement>(
            '[data-pf-testid="v21-fetch-install-btn"]'
          )!.hidden
        ).toBe(true);
        expect(
          fetchHarness.root.querySelector(
            '[data-pf-testid="v21-fetch-school-select"]'
          )?.textContent
        ).toContain("浙江大学");
      });

      let transInstalled = false;
      const transHarness = makeHarness({
        client: {
          nativeTransStatus: vi.fn(async () => ({
            available: transInstalled,
          })),
        },
      });
      transHarness.tab.activeTab = "reading_trans";
      transHarness.tab.display();

      await vi.waitFor(() => {
        const btn = transHarness.root.querySelector<HTMLButtonElement>(
          '[data-pf-testid="v21-trans-install-btn"]'
        )!;
        expect(btn.hidden).toBe(false);
      });

      transInstalled = true;
      transHarness.root
        .querySelector<HTMLButtonElement>(
          '[data-pf-testid="v21-trans-install-btn"]'
        )!
        .click();

      await vi.waitFor(() => {
        expect(installSpy).toHaveBeenCalledWith(
          "trans",
          expect.objectContaining({ forceCheck: true })
        );
        expect(
          transHarness.root.querySelector(
            '[data-pf-testid="v21-trans-companion-status"]'
          )?.textContent
        ).toContain("已就绪");
      });
    } finally {
      installSpy.mockRestore();
    }
  });

  it("v2.1.2: styles.css prevents Orb morph hit row squashing and expands model select full-width", () => {
    const css = fs.readFileSync(
      path.join(__dirname, "..", "styles.css"),
      "utf-8"
    );
    expect(css).toMatch(
      /\.pf-orb-root button\.pf-orb-morph-hit\s*\{[^}]*flex:\s*0\s+0\s+auto;/
    );
    expect(css).toMatch(/\.pf-orb-morph-list\s*\{[^}]*min-height:\s*0;/);
    expect(css).toMatch(/\.pf-orb-morph-meta\s*\{[^}]*flex-shrink:\s*0;/);
    expect(css).toMatch(
      /\.pf-settings-scope \.pf-set-model-select\s*\{[^}]*flex:\s*1\s+1\s+auto;/
    );
  });

  it("v2.1.3 fix 1: custom / Ollama keyless save succeeds with calm green status on both trans and embed cards", async () => {
    const transHarness = makeHarness({
      settings: {
        trans_provider: "custom",
        trans_base_url: "http://127.0.0.1:11434/v1",
        trans_model: "qwen2.5",
        _trans_configured: true,
      },
    });
    const authSetSpy = vi.spyOn(
      transHarness.tab as unknown as {
        _authSetSecret?: (...args: unknown[]) => Promise<unknown>;
      },
      "_authSetSecret" in transHarness.tab ? "_authSetSecret" : "display"
    );
    transHarness.tab.activeTab = "reading_trans";
    transHarness.tab.display();
    authSetSpy.mockRestore();

    const transSave = transHarness.root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-trans-key-save"]'
    )!;
    const transStatus = transHarness.root.querySelector<HTMLElement>(
      '[data-pf-testid="v21-trans-key-status"]'
    )!;
    expect(transSave).not.toBeNull();
    transSave.click();
    await vi.waitFor(() => {
      expect(transStatus.textContent).toContain("免密钥模式 · 已保存");
      expect(transStatus.textContent).not.toContain("请输入 API Key");
      expect(transHarness.plugin.settings._trans_configured).toBe(false);
    });

    const embedHarness = makeHarness({
      settings: {
        local_embedding_enabled: false,
        vector_db_provider_type: "openai_sdk",
        vector_db_api_base: "http://127.0.0.1:11434/v1",
        vector_db_api_model: "nomic-embed-text",
        _vector_db_configured: false,
      },
    });
    embedHarness.tab.activeTab = "ocr_embed";
    embedHarness.tab.display();

    const embedStatus = embedHarness.root.querySelector<HTMLElement>(
      '[data-pf-testid="v21-embed-key-status"]'
    )!;
    expect(embedStatus.textContent).toContain("免密钥可直接测试或使用");

    const embedSave = embedHarness.root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-embed-key-save"]'
    )!;
    embedSave.click();
    await vi.waitFor(() => {
      expect(embedStatus.textContent).toContain("免密钥模式 · 已保存");
      expect(embedStatus.textContent).not.toContain("请输入 API Key");
    });
  });

  it("v2.1.3 fix 2: native Rust daemon version takes priority cleanly in Zero-Python mode", async () => {
    try {
      const { tab, root } = makeHarness({
        client: {
          hasDaemonRpc: vi.fn(() => true),
          kernelState: vi.fn(async () => ({
            engine_capabilities: {
              daemon: { available: true, version: "2.1.2" },
              python_optional: { required: false },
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
        expect(root.textContent).toContain("本地引擎 v2.1.2");
        expect(root.textContent).not.toContain("本地服务 v2.0.38");
        expect(root.textContent).not.toContain(
          "计算引擎待同步（当前 v2.0.38）"
        );
      });
    } finally {
      // Zero-Python: no managed-runtime spy
    }
  });

  it("v2.1.3 fix 4: 2-row topbar keeps quick filter visible across all 6 tabs and filters non-overview tabs", () => {
    const { tab, root } = makeHarness();
    for (const tabId of [
      "overview",
      "zotero",
      "ocr_embed",
      "reading_trans",
      "fetch",
      "kernel_storage",
    ] as const) {
      tab.activeTab = tabId;
      tab.display();
      const topbar = root.querySelector(
        '[data-pf-testid="v21-settings-topbar"]'
      );
      expect(topbar).not.toBeNull();
      const row1 = topbar!.querySelector(".pf-set-topbar-row1");
      const tabsRow = topbar!.querySelector(".pf-set-tabs");
      const filterInput = row1?.querySelector<HTMLInputElement>(
        '[data-pf-testid="cc-quick-filter"]'
      );
      expect(row1).not.toBeNull();
      expect(tabsRow).not.toBeNull();
      expect(filterInput).not.toBeNull();
    }

    // Filter on a non-overview tab (reading_trans)
    tab.activeTab = "reading_trans";
    tab.display();
    const filterInput = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="cc-quick-filter"]'
    )!;
    filterInput.value = "排版字体";
    filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    const rows = Array.from(root.querySelectorAll<HTMLElement>(".pf-set-row"));
    expect(rows.length).toBeGreaterThan(0);
    const visible = rows.filter(
      (r) => !r.classList.contains("pf-filter-hidden")
    );
    const hidden = rows.filter((r) => r.classList.contains("pf-filter-hidden"));
    expect(visible.length).toBeGreaterThan(0);
    expect(hidden.length).toBeGreaterThan(0);

    // Clear restores all rows
    filterInput.value = "";
    filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows.every((r) => !r.classList.contains("pf-filter-hidden"))).toBe(
      true
    );
  });

  it("v2.1.3 fix 5: Fetch school dropdown deduplicates multi-protocol university entries cleanly", async () => {
    const { tab, root } = makeHarness({
      client: {
        nativeFetchSchools: vi.fn(async () => ({
          schools: [
            {
              id: "zju-carsi",
              name: "Zhejiang University",
              chinese_name: "浙江大学",
              kind: "carsi",
            },
            {
              id: "zju-wrd",
              name: "Zhejiang University",
              chinese_name: "浙江大学",
              kind: "wrdvpn",
            },
            {
              id: "ustc-wrd",
              name: "USTC",
              chinese_name: "中国科学技术大学",
              kind: "wrd",
            },
          ],
        })),
      },
    });
    tab.activeTab = "fetch";
    tab.display();

    await vi.waitFor(() => {
      const sel = root.querySelector<HTMLSelectElement>(
        '[data-pf-testid="v21-fetch-school-select"]'
      )!;
      const labels = Array.from(sel.options).map((o) => o.textContent);
      expect(labels).toEqual(["自定义", "浙江大学", "中国科学技术大学"]);
      expect(sel.options[1].value).toBe("zju-wrd");
    });
  });

  it("v2.1.3 fix 6: styles.css removes blank heading/description gap in pf-upgrade-maint-section without !important", () => {
    const css = fs.readFileSync(
      path.join(__dirname, "..", "styles.css"),
      "utf-8"
    );
    expect(css).toMatch(
      /\.pf-settings-scope\s+\.pf-upgrade-maint-section\s+h3\.pf-upgrade-maint-heading[^{]*\{[^}]*margin:\s*0;/
    );
    expect(css).toMatch(
      /\.pf-settings-scope\s+\.pf-upgrade-maint-section\s+p\.setting-item-description[^{]*\{[^}]*margin:\s*0;/
    );
    expect(css).toMatch(/\.pf-settings-scope\s+\.pf-set-topbar-row1\s*\{/);
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(cssNoComments).not.toMatch(/!important/i);
  });

  it("P0-3: getCachedCollections preserves nested path and item_count in Settings Tab 2 (Zotero)", () => {
    const { tab, root } = makeHarness({
      client: {
        nativeZoteroCollections: vi.fn(async () => ({ collections: [] })),
      },
    });
    (tab as unknown as { _zoteroDetectData: unknown })._zoteroDetectData = {
      found: true,
      zotero_dir: "/zotero",
      total_papers: 18,
      collections: [
        {
          key: "ROOT1",
          name: "AI",
          path: "AI",
          item_count: 10,
          top_level: true,
        },
        {
          key: "SUB1",
          name: "Vision",
          path: "AI / Vision",
          item_count: 8,
          top_level: false,
        },
      ],
    };
    tab.activeTab = "zotero";
    tab.display();

    const items = Array.from(
      root.querySelectorAll<HTMLElement>(".pf-set-col-item")
    );
    expect(items.length).toBe(2);
    expect(items[1].classList.contains("is-nested")).toBe(true);
    expect(items[1].getAttribute("title")).toBe("AI / Vision");
    const counts = items.map((el) =>
      el.querySelector(".pf-set-col-count")?.textContent?.trim()
    );
    expect(counts).toEqual(["10", "8"]);
  });

  it("P1-3: Ollama/custom embedding provider uses embedding-specific model placeholder instead of chat LLM examples", () => {
    const { tab, root } = makeHarness({
      settings: {
        local_embedding_enabled: false,
        vector_db_provider_type: "openai_sdk",
        vector_db_api_base: "http://127.0.0.1:11434/v1",
        vector_db_api_model: "",
      },
    });
    tab.activeTab = "ocr_embed";
    tab.display();

    const modelInput = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="v21-embed-api-model-input"]'
    );
    expect(modelInput).not.toBeNull();
    const ph = modelInput?.getAttribute("placeholder") ?? "";
    expect(ph).toContain("nomic-embed-text");
    expect(ph).not.toContain("llama3.2");
  });

  it("P1-4: Zotero collection picker rolls back settings, Set, and checkbox state when configSet fails", async () => {
    const configSet = vi.fn(async () => {
      throw Object.assign(new Error("disk read-only"), { code: "io.readonly" });
    });
    const { tab, root, plugin } = makeHarness({
      settings: {
        zotero_selected_collections: ["C1"],
      },
      client: {
        configSet,
        nativeZoteroCollections: vi.fn(async () => ({ collections: [] })),
      },
    });
    (tab as unknown as { _zoteroDetectData: unknown })._zoteroDetectData = {
      found: true,
      zotero_dir: "/zotero",
      total_papers: 12,
      collections: [
        {
          key: "C1",
          name: "Core",
          path: "Core",
          item_count: 7,
          top_level: true,
        },
        {
          key: "C2",
          name: "Extra",
          path: "Extra",
          item_count: 5,
          top_level: true,
        },
      ],
    };
    tab.activeTab = "zotero";
    tab.display();

    const cb2 = root.querySelector<HTMLInputElement>(
      'input[data-pf-col-key="C2"]'
    )!;
    expect(cb2).not.toBeNull();
    expect(cb2.checked).toBe(false);

    cb2.checked = true;
    cb2.dispatchEvent(new Event("change", { bubbles: true }));

    await vi.waitFor(() => {
      expect(configSet).toHaveBeenCalled();
      expect(cb2.checked).toBe(false);
      expect(plugin.settings.zotero_selected_collections).toEqual(["C1"]);
    });
  });

  it("P1-2 / P2-1 / P2-2: PaperForgeClient preserves paper_status fields, _transRpc daemon errors, and forwards reconstructStatus targetLang", async () => {
    const rpc = vi.fn(async (payload: Record<string, unknown>) => {
      if (payload.op === "native.trans.paper_status") {
        if (payload.paper_key === "FAILED_KEY") {
          return JSON.stringify({
            ok: true,
            data: {
              status: "failed",
              paper_key: "FAILED_KEY",
              target_lang: "zh",
              has_trans_bin: true,
              has_api_key: true,
              has_ocr_bundle: true,
              ocr_bundle_missing: false,
              keyless: true,
              error: "Upstream 429 rate limited",
            },
          });
        }
        return JSON.stringify({
          ok: true,
          data: {
            status: "stale",
            paper_key: "K_STALE",
            target_lang: "ja",
            has_trans_bin: true,
            has_api_key: true,
            has_ocr_bundle: false,
            ocr_bundle_missing: true,
            keyless: true,
            cache_incomplete: true,
            missing_units: 4,
            tasks_hit: 6,
            tasks_total: 10,
            error: "OCR bundle missing for cached translation",
          },
        });
      }
      if (payload.op === "native.trans.start") {
        return JSON.stringify({
          ok: false,
          error: {
            code: "TRANS_NO_API_KEY",
            message: "Translation API key is not configured",
          },
        });
      }
      if (payload.op === "native.reconstruct.status") {
        return JSON.stringify({
          ok: true,
          data: {
            available: true,
            paper_key: payload.paper_key,
            has_translation_cache: true,
          },
        });
      }
      return JSON.stringify({ ok: false });
    });

    const client = new PaperForgeClient({
      transport: {
        execute: vi.fn(),
        stream: vi.fn(),
        rpc,
        getVaultPath: () => "/vault/demo",
      } as never,
      vaultPath: "/vault/demo",
    });

    // P1-2: preserves all diagnostic & keyless/cache/ocr_bundle flags
    const stale = await client.nativeTransPaperStatus({
      paperKey: "K_STALE",
      targetLang: "ja",
    });
    expect(stale).toMatchObject({
      status: "stale",
      has_ocr_bundle: false,
      ocr_bundle_missing: true,
      keyless: true,
      cache_incomplete: true,
      missing_units: 4,
      tasks_hit: 6,
      tasks_total: 10,
      error: "OCR bundle missing for cached translation",
    });

    // P1-2 + P2-1: status === "failed" from paper_status is NOT dropped to null
    const failedSt = await client.nativeTransPaperStatus({
      paperKey: "FAILED_KEY",
      targetLang: "zh",
    });
    expect(failedSt).toMatchObject({
      status: "failed",
      keyless: true,
      error: "Upstream 429 rate limited",
    });

    // P2-1: _transRpc preserves daemon error code & message on failure
    const startRes = await client.nativeTransStart({
      paperKey: "K_STALE",
      targetLang: "zh",
    });
    expect(startRes).toBeNull();
    expect(client.getLastTransError()).toEqual({
      op: "native.trans.start",
      code: "TRANS_NO_API_KEY",
      message: "Translation API key is not configured",
    });

    // P2-2: reconstructStatus forwards optional targetLang as target_lang
    const rec = await client.reconstructStatus("RSNA2026", {
      targetLang: "ja",
    });
    expect(rec?.available).toBe(true);
    expect(rpc).toHaveBeenCalledWith(
      {
        op: "native.reconstruct.status",
        paper_key: "RSNA2026",
        vault: "/vault/demo",
        target_lang: "ja",
      },
      5000
    );
  });
});
