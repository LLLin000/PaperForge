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
import * as managedRuntime from "../src/services/managed-runtime";
import { V21_SETTINGS_TABS } from "../src/settings-v21-layout";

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

  it("renders exactly 6 flat top tabs, removes legacy activity button, and shows kernel.state strip", async () => {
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
    expect(
      root.querySelector('[data-pf-testid="v21-kernel-state-strip"]')
    ).not.toBeNull();

    await vi.waitFor(() => {
      const text =
        root.querySelector('[data-pf-testid="v21-kernel-state-strip"]')
          ?.textContent ?? "";
      expect(text).toContain("Rust 内核 2.1.0 就绪");
      expect(text).toContain("零 Python");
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

  it("OCR tab strictly aligns with real SDK fields, hides API key on native_pdf, and contains zero fake toggles", () => {
    // 1. PaddleOCR
    const p1 = makeHarness({ settings: { ocr_provider: "paddleocr" } });
    p1.tab.activeTab = "ocr_embed";
    p1.tab.display();
    expect(
      p1.root.querySelector('[data-pf-testid="v21-ocr-key-row"]')
    ).not.toBeNull();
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

    // 2. MinerU
    const p2 = makeHarness({ settings: { ocr_provider: "mineru" } });
    p2.tab.activeTab = "ocr_embed";
    p2.tab.display();
    expect(
      p2.root.querySelector('[data-pf-testid="v21-ocr-key-row"]')
    ).not.toBeNull();
    expect(
      p2.root.querySelector('[data-pf-testid="v21-mineru-mode-row"]')
    ).not.toBeNull();
    expect(
      p2.root.querySelector('[data-pf-testid="v21-paddleocr-model-row"]')
    ).toBeNull();

    // 3. Offline PDFium (native_pdf) — hides API key completely!
    const p3 = makeHarness({ settings: { ocr_provider: "native_pdf" } });
    p3.tab.activeTab = "ocr_embed";
    p3.tab.display();
    expect(
      p3.root.querySelector('[data-pf-testid="v21-ocr-key-row"]')
    ).toBeNull();
    expect(
      p3.root.querySelector('[data-pf-testid="v21-native-pdf-status-row"]')
    ).not.toBeNull();
    expect(p3.root.textContent).toContain("PDFium");
  });

  it("Embed tab hides remote API base/model/key when onnx_local is active and shows them for openai_sdk", async () => {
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
      },
    });
    remote.tab.activeTab = "ocr_embed";
    remote.tab.display();

    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-remote-base-row"]')
    ).not.toBeNull();
    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-remote-model-row"]')
    ).not.toBeNull();
    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-key-row"]')
    ).not.toBeNull();
    expect(
      remote.root.querySelector(
        '[data-pf-testid="v21-embed-preset-siliconflow"]'
      )
    ).not.toBeNull();
    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-preset-openai"]')
    ).not.toBeNull();
    expect(
      remote.root.querySelector('[data-pf-testid="v21-embed-preset-ollama"]')
    ).not.toBeNull();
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
    expect(root.textContent).toContain("PaperForge-trans 原位排版");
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
  });

  it("Fetch tab binds fetch_default_collection, fetch_unpaywall_email, Chrome readiness, and excludes Web Viewer", async () => {
    const { tab, root, client } = makeHarness();
    tab.activeTab = "fetch";
    tab.display();

    await vi.waitFor(() => {
      expect(
        root.querySelector('[data-pf-testid="v21-fetch-companion-status"]')
          ?.textContent
      ).toContain("Chrome");
      const sel = root.querySelector<HTMLSelectElement>(
        '[data-pf-testid="v21-fetch-default-collection-select"]'
      );
      expect(sel?.textContent).toContain("宫颈癌");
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
    });
    expect(root.textContent).not.toContain("启用 Web Viewer");
  });

  it("Kernel & Storage tab exposes vault dirs, MCP install, and calls storageCompact(true)", async () => {
    const { tab, root, client } = makeHarness();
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
        '[data-pf-testid="v21-mcp-install-btn"]'
      )!
      .click();
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-storage-compact-btn"]'
      )!
      .click();

    await vi.waitFor(() => {
      expect(client.mcpInstall).toHaveBeenCalled();
      expect(client.storageCompact).toHaveBeenCalledWith(true);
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
      expect(copy.children[1]?.classList.contains("pf-set-row-desc")).toBe(
        true
      );
      expect(
        copy.querySelector(".pf-set-key-head .pf-set-row-label")
      ).not.toBeNull();
    }
    const baseRow = ocr.root.querySelector(
      '[data-pf-testid="v21-embed-remote-base-row"]'
    )!;
    expect(baseRow.classList.contains("is-wide-input-row")).toBe(true);
    const baseCtrl = baseRow.querySelector(".pf-set-row-ctrl")!;
    expect(
      baseCtrl.firstElementChild?.classList.contains("pf-set-input-wrap")
    ).toBe(true);
    expect(baseCtrl.children[1]?.classList.contains("pf-set-chips")).toBe(true);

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

    // S4 (Agent platform hint lives in left copy, not right ctrl)
    const ks = makeHarness();
    ks.tab.activeTab = "kernel_storage";
    ks.tab.display();
    const agRow = ks.root.querySelector('[data-pf-field="agent_platform"]')!;
    expect(
      agRow.querySelector(".pf-set-row-copy .pf-set-inline-status.is-copy-note")
    ).not.toBeNull();
    expect(
      agRow.querySelector(".pf-set-row-ctrl .pf-set-inline-status")
    ).toBeNull();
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
    const ptrSpy = vi
      .spyOn(managedRuntime, "readRuntimePointer")
      .mockReturnValue(null);
    try {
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
      expect(text).toContain("Rust 本地内核已就绪（零 Python）");
      expect(text).toContain("立即导入已选 1 个集合");
      expect(text).not.toContain("无需手动装 Python");
      expect(text).not.toContain("安装引擎并导入");
    } finally {
      ptrSpy.mockRestore();
    }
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
    const ptrSpy = vi
      .spyOn(managedRuntime, "readRuntimePointer")
      .mockReturnValue(null);
    const cmdSpy = vi
      .spyOn(managedRuntime, "resolveRuntimeCommand")
      .mockReturnValue(null);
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
        expect(root.textContent).toContain("Rust 内核 v2.0.44");
        expect(root.textContent).not.toContain("检测响应无效");
        expect(root.textContent).not.toContain("本地计算引擎尚未安装");
      });
    } finally {
      ptrSpy.mockRestore();
      cmdSpy.mockRestore();
    }
  });
});
