// @vitest-environment jsdom
/**
 * Wave 1 Track D regression suite:
 *  - Failure #1: 1.5.11 legacy vault (paperforge.json on disk, no capabilityState)
 *    is NOT hijacked into the Express Setup Wizard, and surfaces a 1-click
 *    1.x -> 2.0 config migration banner when config.migration_required is hit.
 *  - Failure #2: _authSetSecret propagates real errors (never swallows with false);
 *    Express OCR / inline OCR / Express Embed / EasyScholar separate save failures
 *    from connectivity test failures (never show "OCR 连通测试失败：" on save error);
 *    EasyScholar allows saving before Python is installed.
 *  - Failure #3: formatHumanError & formatProviderConnectionError translate
 *    config.migration_required cleanly in EN & ZH with zero raw code leak;
 *    _switchVector emits no duplicate Notice when inline error is shown.
 *  - retrieve() warm-bridge: nativeEmbedSearch always passes vault, and
 *    mapNativeEmbedHitToEvidence populates pdf_anchor: { page }.
 *  - Python pointer.json deadlocks: NodeProcessTransport.stream() dispatches to
 *    native daemon when workerExe is null; resolveSetupDecision honors explicit
 *    nativeEngineReady override while keeping legacy null-pointer contracts intact.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { App, Notice } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, createUnknownEnvelope } from "../src/constants";
import { setLanguage } from "../src/i18n";
import { formatHumanError } from "../src/services/feedback";
import { resolveSetupDecision } from "../src/services/setup-decision-tree";
import { PaperForgeClient } from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";
import { NodeProcessTransport } from "../src/client/node-transport";
import PaperForgePlugin from "../src/main";
import {
  PaperForgeSettingTab,
  formatProviderConnectionError,
} from "../src/settings";

const runtimeMocks = vi.hoisted(() => ({
  pointer: null as Record<string, string> | null,
  nativeBin: null as string | null,
}));

vi.mock("../src/services/managed-runtime", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    readRuntimePointer: () => runtimeMocks.pointer,
    resolveRuntimeCommand: (ptr: { pythonPath?: string } | null) =>
      ptr?.pythonPath ? { command: ptr.pythonPath, args: [] } : null,
  };
});

vi.mock("../src/services/native-daemon", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    resolveNativeDaemonBinary: () => runtimeMocks.nativeBin,
  };
});

function polyfillHTMLElement() {
  const proto = globalThis.document?.defaultView?.HTMLElement?.prototype as
    | Record<string, unknown>
    | undefined;
  if (!proto) return;
  const def = (name: string, fn: unknown) => {
    if (!(name in proto)) proto[name] = fn;
  };
  def("empty", function (this: HTMLElement) {
    this.innerHTML = "";
  });
  def(
    "createDiv",
    function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = document.createElement("div");
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.attr)
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      this.appendChild(el);
      return el;
    }
  );
  def(
    "createEl",
    function (
      this: HTMLElement,
      tag: string,
      opts?: {
        cls?: string;
        text?: string;
        type?: string;
        attr?: Record<string, string>;
        href?: string;
      }
    ) {
      const el = document.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.type) (el as HTMLButtonElement).type = opts.type;
      if (opts?.href) (el as HTMLAnchorElement).href = opts.href;
      if (opts?.attr)
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      this.appendChild(el);
      return el;
    }
  );
  def(
    "createSpan",
    function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = document.createElement("span");
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.attr)
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      this.appendChild(el);
      return el;
    }
  );
  def("setText", function (this: HTMLElement, text: string) {
    this.textContent = text;
  });
  def("addClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.add(...cls);
  });
  def("removeClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.remove(...cls);
  });
  def(
    "toggleClass",
    function (this: HTMLElement, cls: string, force?: boolean) {
      this.classList.toggle(cls, force);
    }
  );
  def("appendText", function (this: HTMLElement, text: string) {
    this.appendChild(document.createTextNode(text));
  });
  const g = globalThis as Record<string, unknown>;
  if (!g.createDiv) {
    g.createDiv = (opts?: {
      cls?: string;
      text?: string;
      attr?: Record<string, string>;
    }) =>
      (
        document.body as unknown as { createDiv: (o?: unknown) => HTMLElement }
      ).createDiv(opts);
  }
  if (!g.createEl) {
    g.createEl = (
      tag: string,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) =>
      (
        document.body as unknown as {
          createEl: (t: string, o?: unknown) => HTMLElement;
        }
      ).createEl(tag, opts);
  }
}

function makeTempVault(withConfig = false): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-1511-"));
  if (withConfig) {
    fs.writeFileSync(
      path.join(dir, "paperforge.json"),
      JSON.stringify({ system_dir: "System", zotero_data_dir: "" }),
      "utf-8"
    );
  }
  return dir;
}

describe("1.5.11 legacy upgrade, error separation, double-toast fix, retrieve vault/pdf_anchor, and native daemon stream", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    polyfillHTMLElement();
    runtimeMocks.pointer = null;
    runtimeMocks.nativeBin = null;
    setLanguage({} as never, "zh");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("translates config.migration_required cleanly in EN & ZH with zero raw code leak", () => {
    setLanguage({} as never, "zh");
    const zhHuman = formatHumanError(new Error("config.migration_required"));
    expect(zhHuman).toContain("1.x");
    expect(zhHuman.toLowerCase()).not.toContain("config.migration_required");
    const zhProv = formatProviderConnectionError(
      "config.migration_required",
      "ocr",
      true
    );
    expect(zhProv).toContain("1.x");
    expect(zhProv.toLowerCase()).not.toContain("config.migration_required");

    setLanguage({} as never, "en");
    const enHuman = formatHumanError(new Error("config.migration_required"));
    expect(enHuman).toContain("1.x");
    expect(enHuman.toLowerCase()).not.toContain("config.migration_required");
    const enProv = formatProviderConnectionError(
      "config.migration_required",
      "embed",
      false
    );
    expect(enProv).toContain("1.x");
    expect(enProv.toLowerCase()).not.toContain("config.migration_required");
  });

  it("does not hijack 1.5.11 legacy vault (paperforge.json, no capabilityState) into Express Setup Wizard", async () => {
    const vault = makeTempVault(true);
    tempDirs.push(vault);

    const plugin = Object.create(
      PaperForgePlugin.prototype
    ) as PaperForgePlugin & {
      app: unknown;
      loadData: () => Promise<Record<string, unknown>>;
      saveSettings: () => Promise<void>;
    };
    plugin.app = { vault: { adapter: { basePath: vault } } };
    plugin.saveSettings = vi.fn(async () => {});
    plugin.loadData = async () => ({
      _setup_complete: false,
      last_seen_version: "",
    });
    await plugin.loadSettings();
    expect(plugin.settings._setup_complete).toBe(true);
  });

  it("bypasses Express Setup Wizard in Settings when paperforge.json exists and shows 1-click config migration banner", async () => {
    const vault = makeTempVault(true);
    tempDirs.push(vault);
    setLanguage({} as never, "zh");

    const configMigrate = vi.fn(async () => ({
      migrated: true,
      warnings: [],
    }));
    const hydrateConfigMirrors = vi.fn(async () => {});
    const client = {
      configMigrate,
      configList: vi.fn(async () => ({ fields: [] })),
    } as unknown as PaperForgeClient;

    const plugin = {
      app: { vault: { adapter: { basePath: vault } } },
      manifest: { version: "2.0.0" },
      settings: {
        ...DEFAULT_SETTINGS,
        _setup_complete: false,
        _setup_journey_started: false,
      },
      saveSettings: vi.fn(async () => {}),
      getClient: () => client,
      needsConfigMigration: () => true,
      hydrateConfigMirrors,
    };

    const tab = new PaperForgeSettingTab(new App(), plugin as never);
    const root = document.createElement("div");
    tab.containerEl = root;
    vi.spyOn(tab as never, "_probeModule" as never).mockImplementation(
      () => undefined
    );
    tab.display();

    expect(root.querySelector(".pf-setup-journey")).toBeNull();
    const banner = root.querySelector(
      '[data-pf-testid="config-migration-banner"]'
    );
    expect(banner).not.toBeNull();
    const btn = root.querySelector(
      '[data-pf-testid="config-migration-btn"]'
    ) as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.textContent).toContain("1.x → 2.0");

    btn.click();
    await vi.waitFor(() => {
      expect(configMigrate).toHaveBeenCalledWith(false);
    });
    expect(hydrateConfigMirrors).toHaveBeenCalled();
  });

  it("still renders the Setup Journey reinstall action when _startSetupJourney(1, true) is explicitly called on a vault with paperforge.json", async () => {
    const vault = makeTempVault(true);
    tempDirs.push(vault);
    setLanguage({} as never, "en");

    const client = {
      configList: vi.fn(async () => ({ fields: [] })),
    } as unknown as PaperForgeClient;

    const plugin = {
      app: { vault: { adapter: { basePath: vault } } },
      manifest: { version: "2.0.0" },
      settings: {
        ...DEFAULT_SETTINGS,
        _setup_complete: true,
        _setup_journey_started: false,
      },
      saveSettings: vi.fn(async () => {}),
      getClient: () => client,
      needsConfigMigration: () => true,
    };

    const proto = HTMLElement.prototype as unknown as {
      setAttr?: (name: string, value: string | null) => void;
    };
    const origSetAttr = proto.setAttr;
    if (!origSetAttr) {
      proto.setAttr = function (
        this: HTMLElement,
        name: string,
        value: string | null
      ) {
        if (value === null) this.removeAttribute(name);
        else this.setAttribute(name, value);
      };
    }
    try {
      const tab = new PaperForgeSettingTab(new App(), plugin as never);
      const root = document.createElement("div");
      tab.containerEl = root;
      vi.spyOn(
        tab as never,
        "_refreshRuntimeStatus" as never
      ).mockImplementation(() => undefined);
      (
        tab as unknown as {
          _startSetupJourney: (stage?: number, reinstall?: boolean) => void;
        }
      )._startSetupJourney(1, true);
      await new Promise((r) => setTimeout(r, 0));
      tab.display();

      const action = Array.from(
        root.querySelectorAll(".pf-setup-journey button.pf-action-btn")
      ).find(
        (button) =>
          !button.hasAttribute("disabled") &&
          /reinstall|重新安装/i.test(button.textContent ?? "")
      );
      expect(action).toBeTruthy();
    } finally {
      if (!origSetAttr) {
        delete proto.setAttr;
      }
    }
  });

  it("_authSetSecret propagates structured error instead of swallowing false, and Express OCR save error omits OCR connection prefix", async () => {
    const vault = makeTempVault(false);
    tempDirs.push(vault);
    setLanguage({} as never, "zh");

    const client = {
      authSetSecret: vi.fn(async () => {
        throw Object.assign(new Error("keyring unavailable"), {
          code: "KEYRING_LOCKED",
        });
      }),
      ocrTestConnection: vi.fn(async () => ({
        passed: false,
        error: "should not run",
      })),
      configMigrate: vi.fn(async () => ({ warnings: ["conflict"] })),
    } as unknown as PaperForgeClient;

    const plugin = {
      app: { vault: { adapter: { basePath: vault } } },
      manifest: { version: "2.0.0" },
      settings: {
        ...DEFAULT_SETTINGS,
        _setup_complete: false,
        _setup_journey_started: true,
        _paddleocr_configured: false,
        _easyscholar_configured: false,
      },
      saveSettings: vi.fn(async () => {}),
      getClient: () => client,
    };

    const tab = new PaperForgeSettingTab(new App(), plugin as never);
    const res = await (
      tab as unknown as {
        _authSetSecret: (
          kind: "ocr" | "embedding" | "easyscholar",
          val: string
        ) => Promise<{ ok: boolean; error?: string; code?: string }>;
      }
    )._authSetSecret("ocr", "secret-123");
    expect(res.ok).toBe(false);
    expect(res.code).toBe("KEYRING_LOCKED");
    expect(res.error).toContain("keyring unavailable");

    // Express OCR save failure must show "保存密钥失败：..." NOT "OCR 连通测试失败：..."
    (tab as unknown as { _setupExpressAiOpen: boolean })._setupExpressAiOpen =
      true;
    (tab as unknown as { _setupExpressAiTab: string })._setupExpressAiTab =
      "ocr";
    const root = document.createElement("div");
    tab.containerEl = root;
    vi.spyOn(
      tab as never,
      "_maybeAutoDetectZotero" as never
    ).mockImplementation(() => undefined);
    (
      tab as unknown as {
        _renderExpressSetup: (el: HTMLElement, isZh: boolean) => void;
      }
    )._renderExpressSetup(root, true);

    const ocrIn = root.querySelector(
      '[data-pf-testid="express-ocr-input"]'
    ) as HTMLInputElement;
    const ocrBtn = root.querySelector(
      '[data-pf-testid="express-ocr-save"]'
    ) as HTMLButtonElement;
    ocrIn.value = "sk-test-ocr";
    ocrBtn.click();

    await vi.waitFor(() => {
      const msg = root.querySelector(".pf-test-conn-status.is-err");
      expect(msg?.textContent).toBeTruthy();
    });
    const ocrStatus = root.querySelector(".pf-test-conn-status.is-err");
    expect(ocrStatus?.textContent).toContain("保存密钥失败");
    expect(ocrStatus?.textContent).not.toContain("OCR 连通测试失败");
    expect(client.ocrTestConnection).not.toHaveBeenCalled();

    // EasyScholar save works even when Python runtime is not installed (rtReady === false)
    const esRoot = document.createElement("div");
    (tab as unknown as { _setupExpressAiTab: string })._setupExpressAiTab =
      "easyscholar";
    (
      client.authSetSecret as unknown as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce(true);
    (
      tab as unknown as {
        _renderExpressSetup: (el: HTMLElement, isZh: boolean) => void;
      }
    )._renderExpressSetup(esRoot, true);
    const esIn = esRoot.querySelector(
      '[data-pf-testid="express-es-input"]'
    ) as HTMLInputElement;
    const esBtn = esRoot.querySelector(
      '[data-pf-testid="express-es-save"]'
    ) as HTMLButtonElement;
    esIn.value = "es-key-123";
    esBtn.click();
    await vi.waitFor(() => {
      expect(plugin.settings._easyscholar_configured).toBe(true);
    });
  });

  it("_switchVector emits no duplicate Notice when silentNotice=true and translates config.migration_required cleanly", async () => {
    setLanguage({} as never, "zh");
    const noticeSpy = vi.spyOn(
      Notice as unknown as { prototype: object },
      "constructor" as never
    );
    const client = {
      configList: vi.fn(async () => {
        throw new Error("config.migration_required");
      }),
      configSet: vi.fn(async () => ({})),
      configMigrate: vi.fn(async (dryRun?: boolean) =>
        dryRun ? { warnings: ["manual conflict"] } : { warnings: [] }
      ),
    } as unknown as PaperForgeClient;

    const plugin = {
      app: { vault: { adapter: { basePath: "/nonexistent-vault" } } },
      manifest: { version: "2.0.0" },
      settings: { ...DEFAULT_SETTINGS },
      saveSettings: vi.fn(async () => {}),
      getClient: () => client,
    };

    const tab = new PaperForgeSettingTab(new App(), plugin as never);
    const tabAny = tab as unknown as {
      _switchVector: (
        preset: { id: string; baseUrl: string; model: string },
        provider?: string,
        opts?: { silentNotice?: boolean }
      ) => Promise<boolean>;
      _vectorError: string;
      _configMigrationRequired: boolean;
    };

    const ok = await tabAny._switchVector(
      { id: "local_onnx", baseUrl: "", model: "bge-m3" },
      "openai_sdk",
      { silentNotice: true }
    );
    expect(ok).toBe(false);
    expect(tabAny._configMigrationRequired).toBe(true);
    expect(tabAny._vectorError).toContain("1.x");
    expect(tabAny._vectorError.toLowerCase()).not.toContain(
      "config.migration_required"
    );
    expect(noticeSpy).not.toHaveBeenCalled();

    // Auto-migrate path when dry-run returns zero warnings
    let firstList = true;
    const state: Record<string, string> = {
      vector_db_api_base: "",
      vector_db_api_model: "bge-m3",
      vector_db_provider_type: "onnx_local",
      local_embedding_enabled: "false",
    };
    const clientAuto = {
      configList: vi.fn(async () => {
        if (firstList) {
          firstList = false;
          throw new Error("config.migration_required");
        }
        return {
          fields: Object.entries(state).map(([key, value]) => ({
            key,
            value,
            source: "file",
          })),
        };
      }),
      configSet: vi.fn(async (k: string, v: string) => {
        state[k] = String(v);
        return {};
      }),
      configMigrate: vi.fn(async () => ({ warnings: [] })),
    } as unknown as PaperForgeClient;
    const tabAuto = new PaperForgeSettingTab(new App(), {
      ...plugin,
      getClient: () => clientAuto,
    } as never);
    const autoOk = await (
      tabAuto as unknown as {
        _switchVector: (
          preset: { id: string; baseUrl: string; model: string },
          provider?: string,
          opts?: { silentNotice?: boolean }
        ) => Promise<boolean>;
      }
    )._switchVector(
      { id: "local_onnx", baseUrl: "", model: "bge-m3" },
      "openai_sdk",
      { silentNotice: true }
    );
    expect(autoOk).toBe(true);
    expect(clientAuto.configMigrate).toHaveBeenCalledWith(true);
    expect(clientAuto.configMigrate).toHaveBeenCalledWith(false);
  });

  it("nativeEmbedSearch passes vault and retrieve() populates pdf_anchor: { page }", async () => {
    const rpc = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: {
          status: "succeeded",
          metrics: { mode_effective: "hybrid", duration_us: 500 },
          data: {
            query: "auc",
            mode: "hybrid",
            hits: [
              {
                doc_id: "DOC1",
                unit_id: "U1",
                kind: "body",
                section_path: "Results",
                page: 7,
                block_id: "b1",
                text: "AUC 0.91",
                score: 0.9,
              },
              {
                doc_id: "DOC2",
                unit_id: "U2",
                kind: "body",
                section_path: "Methods",
                page: 0,
                block_id: "b2",
                text: "No page",
                score: 0.5,
              },
            ],
          },
        },
      })
    );
    const transport: Transport & { getVaultPath: () => string } = {
      execute: vi.fn(async () => JSON.stringify({ ok: true, data: {} })),
      stream: vi.fn(() => {
        throw new Error("unused");
      }),
      rpc,
      getVaultPath: () => "/my/research/vault",
    };
    const client = new PaperForgeClient({ transport });
    const matches = await client.retrieve("auc", { limit: 5 });

    expect(rpc).toHaveBeenCalledWith(
      expect.objectContaining({
        op: "native.embed.search",
        vault: "/my/research/vault",
        query: "auc",
      }),
      8000
    );
    expect(matches[0].pdf_anchor).toMatchObject({ page: 7 });
    expect(matches[1].pdf_anchor).toBeUndefined();
  });

  it("NodeProcessTransport.stream() dispatches to native daemon even when Python workerExe is null", async () => {
    runtimeMocks.pointer = null;
    runtimeMocks.nativeBin = "/fake/paperforge-daemon";

    const transport = new NodeProcessTransport({ vaultPath: "/vault" });
    const streamSpy = vi
      .spyOn(
        transport as unknown as {
          _streamViaDaemon: (...args: unknown[]) => Promise<unknown>;
        },
        "_streamViaDaemon"
      )
      .mockResolvedValue({
        ok: true,
        exitCode: 0,
        cancelled: false,
        events: [],
      });
    vi.spyOn(transport, "resolvePython").mockRejectedValue(
      new Error("NO_PYTHON")
    );

    const handle = transport.stream(["sync", "--json"]);
    const outcome = await handle.outcome;
    expect(outcome.ok).toBe(true);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    const targetArg = streamSpy.mock.calls[0][0] as {
      nativeBin?: string | null;
      pythonWorkerExe?: string | null;
    };
    expect(targetArg.nativeBin).toBe("/fake/paperforge-daemon");
    expect(targetArg.pythonWorkerExe).toBeNull();
  });

  it("resolveSetupDecision honors nativeEngineReady override without breaking null-pointer default", () => {
    const baseInput = {
      daemonUpdating: false,
      runtimeUpdating: false,
      canCancelInstall: false,
      quarantinedBinDir: null,
      upgradePlan: null,
      upgradeBannerDismissed: false,
      runtimePointer: null,
      expectedVersion: "2.0.0",
      installationEnv: createUnknownEnvelope("installation"),
      libraryEnv: createUnknownEnvelope("library"),
      isProbing: false,
      zoteroDataDir: "",
      zoteroDetectedPapers: null,
      lastAutoSyncError: null,
      paperCount: null,
    };

    // Legacy contract preserved when nativeEngineReady is omitted
    expect(resolveSetupDecision(baseInput).id).toBe("engine_not_installed");

    // Native engine override lifts the Python pointer gate
    expect(
      resolveSetupDecision({
        ...baseInput,
        nativeEngineReady: true,
      }).id
    ).not.toBe("engine_not_installed");
  });
});
