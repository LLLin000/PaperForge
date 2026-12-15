// @vitest-environment jsdom
/**
 * Vitest tests for commands (ACTIONS + full Obsidian Command Palette registration).
 */
import { describe, it, expect, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

vi.mock("obsidian", () => {
  class Component {
    load() {}
    unload() {}
  }
  class ItemView extends Component {
    containerEl = document.createElement("div");
    contentEl = document.createElement("div");
    registerEvent() {}
  }
  class Modal {
    contentEl = document.createElement("div");
    open() {}
    close() {}
  }
  class SuggestModal<T> extends Modal {
    inputEl = document.createElement("input");
    limit = 40;
    setPlaceholder() {}
    setInstructions() {}
    getSuggestions(): T[] {
      return [];
    }
    renderSuggestion() {}
    onChooseSuggestion() {}
  }
  class PluginSettingTab extends Component {
    containerEl = document.createElement("div");
    display() {}
    hide() {}
  }
  class Plugin extends Component {
    app: unknown;
    manifest: unknown;
    constructor(app: unknown, manifest: unknown) {
      super();
      this.app = app;
      this.manifest = manifest;
    }
    loadData = vi.fn(async () => ({}));
    saveData = vi.fn(async () => undefined);
    registerView = vi.fn();
    registerBasesView = vi.fn(() => true);
    addRibbonIcon = vi.fn();
    addCommand = vi.fn();
    addSettingTab = vi.fn();
    addStatusBarItem = vi.fn(() => {
      const el = document.createElement("span");
      return Object.assign(el, {
        setText: (t: string) => {
          el.textContent = t;
        },
      });
    });
    registerEvent = vi.fn();
    registerDomEvent = vi.fn();
    registerInterval = vi.fn(() => 0);
    registerObsidianProtocolHandler = vi.fn();
  }
  return {
    App: class {},
    Plugin,
    ItemView,
    BasesView: class extends Component {},
    Modal,
    SuggestModal,
    PluginSettingTab,
    MarkdownView: class {},
    TFile: class {},
    Notice: vi.fn(),
    Setting: class {
      setName() {
        return this;
      }
      setDesc() {
        return this;
      }
      addToggle() {
        return this;
      }
      addText() {
        return this;
      }
      addDropdown() {
        return this;
      }
    },
    Component,
    MarkdownRenderer: { render: async () => {} },
    Scope: class {
      register() {}
    },
    Menu: class {
      addItem() {
        return this;
      }
      addSeparator() {
        return this;
      }
      showAtMouseEvent() {}
    },
    Platform: { isWin: true, isMacOS: false, isLinux: false },
    Keymap: { isModEvent: () => false },
    setIcon: () => {},
    loadPdfJs: vi.fn(),
  };
});

import { ACTIONS, VIEW_TYPE_UI_GALLERY } from "../src/constants";
import PaperForgePlugin, {
  computeSkillSyncSignature,
  isSkillSyncResponseSuccessful,
  persistSkillSyncSignatureIfSuccessful,
  sanitizePaperForgeProtocolParams,
} from "../src/main";
import { resolvePaperForgeHomeDir } from "../src/client/paperforge-client";

describe("ACTIONS", () => {
  it("has exactly 5 entries", () => {
    expect(ACTIONS).toHaveLength(5);
  });
  it("every entry has id, title, cmd, okMsg", () => {
    for (const a of ACTIONS) {
      expect(a).toHaveProperty("id");
      expect(a).toHaveProperty("title");
      expect(a).toHaveProperty("commandId");
      expect(a).toHaveProperty("okMsg");
    }
  });
  it("sync action has cmd: sync", () => {
    expect(ACTIONS.find((a) => a.id === "paperforge-sync")?.commandId).toBe(
      "sync"
    );
  });
  it("repair action is enabled (no disabled flag)", () => {
    expect(
      ACTIONS.find((a) => a.id === "paperforge-repair")?.disabled
    ).toBeUndefined();
  });
});

describe("Obsidian Command Palette Registration", () => {
  it("registers all user-facing Obsidian commands and mirrors them in commandRegistry", async () => {
    const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), "pf-cmd-"));
    try {
      const appMock = {
        vault: {
          adapter: { basePath: tmpVault },
          on: vi.fn(),
          offref: vi.fn(),
        },
        workspace: {
          on: vi.fn(() => ({})),
          offref: vi.fn(),
          onLayoutReady: vi.fn(),
          getLeavesOfType: vi.fn(() => []),
          containerEl: document.createElement("div"),
          rootSplit: {},
        },
        keymap: { pushScope: vi.fn(), popScope: vi.fn() },
      } as unknown as import("obsidian").App;

      const plugin = new PaperForgePlugin(appMock, {
        id: "paperforge",
        name: "PaperForge",
        version: "2.2.0",
        author: "PaperForge",
        minAppVersion: "1.10.0",
        description: "test",
      });

      await plugin.onload();
      const registeredIds = (
        plugin.addCommand as ReturnType<typeof vi.fn>
      ).mock.calls.map((c) => (c[0] as { id: string }).id);

      for (const expectedId of [
        "paperforge-status-panel",
        "paperforge-open-literature-base",
        "open-ui-gallery",
        "paperforge-quick-switcher",
        "paperforge-insert-citation",
        "paperforge-command-palette",
        "paperforge-open-current-pdf",
        "paperforge-ocr-current-paper",
        "paperforge-build-embeddings",
        "paperforge-open-settings",
        "paperforge-check-orphans",
        // Appearance commands are registered with Obsidian (hotkey compat)
        // and mirrored in the internal registry below.
        "paperforge-cycle-theme",
        "paperforge-cycle-density",
        "paperforge-toggle-liquid-glass",
        "paperforge-toggle-reduce-motion",
      ]) {
        expect(registeredIds).toContain(expectedId);
      }
      expect(registeredIds).not.toContain("paperforge-ocr-workspace");
      expect(registeredIds).not.toContain("open-deep-search-workspace");

      const regIds = plugin
        .getCommandRegistry()
        .all()
        .map((c) => c.id);
      expect(regIds).toContain("paperforge-open-settings");
      expect(regIds).toContain("paperforge-build-embeddings");
      expect(regIds).toContain("paperforge-cycle-theme");
      expect(regIds).toContain("paperforge-cycle-density");
      expect(regIds).toContain("paperforge-toggle-liquid-glass");
      expect(regIds).toContain("paperforge-toggle-reduce-motion");

      plugin.onunload();
    } finally {
      fs.rmSync(tmpVault, { recursive: true, force: true });
    }
  });

  it("registers UI Gallery by default (dev) but not when PF_INCLUDE_GALLERY='0' (production)", async () => {
    const makePlugin = async () => {
      const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), "pf-gallery-"));
      const appMock = {
        vault: {
          adapter: { basePath: tmpVault },
          on: vi.fn(),
          offref: vi.fn(),
        },
        workspace: {
          on: vi.fn(() => ({})),
          offref: vi.fn(),
          onLayoutReady: vi.fn(),
          getLeavesOfType: vi.fn(() => []),
          containerEl: document.createElement("div"),
          rootSplit: {},
        },
        keymap: { pushScope: vi.fn(), popScope: vi.fn() },
      } as unknown as import("obsidian").App;
      const plugin = new PaperForgePlugin(appMock, {
        id: "paperforge",
        name: "PaperForge",
        version: "2.2.0",
        author: "PaperForge",
        minAppVersion: "1.10.0",
        description: "test",
      });
      await plugin.onload();
      return { plugin, tmpVault };
    };

    // Default/dev: PF_INCLUDE_GALLERY unset -> gallery command + view.
    // (The first test above already asserts the command; assert view too.)
    const dev = await makePlugin();
    try {
      const viewTypes = (
        dev.plugin.registerView as ReturnType<typeof vi.fn>
      ).mock.calls.map((c) => String(c[0]));
      expect(viewTypes).toContain(VIEW_TYPE_UI_GALLERY);
    } finally {
      dev.plugin.onunload();
      fs.rmSync(dev.tmpVault, { recursive: true, force: true });
    }

    // Production: esbuild defines PF_INCLUDE_GALLERY='0' -> neither.
    const prev = process.env.PF_INCLUDE_GALLERY;
    process.env.PF_INCLUDE_GALLERY = "0";
    try {
      const prod = await makePlugin();
      try {
        const cmdIds = (
          prod.plugin.addCommand as ReturnType<typeof vi.fn>
        ).mock.calls.map((c) => (c[0] as { id: string }).id);
        expect(cmdIds).not.toContain("open-ui-gallery");
        const viewTypes = (
          prod.plugin.registerView as ReturnType<typeof vi.fn>
        ).mock.calls.map((c) => String(c[0]));
        expect(viewTypes).not.toContain(VIEW_TYPE_UI_GALLERY);
        expect(
          prod.plugin
            .getCommandRegistry()
            .all()
            .map((c) => c.id)
        ).not.toContain("open-ui-gallery");
      } finally {
        prod.plugin.onunload();
        fs.rmSync(prod.tmpVault, { recursive: true, force: true });
      }
    } finally {
      if (prev === undefined) delete process.env.PF_INCLUDE_GALLERY;
      else process.env.PF_INCLUDE_GALLERY = prev;
    }
  });

  it("keeps Status Bar visible in idle state, toggles Status Popover on click, and avoids noisy Notice on theme switch", async () => {
    const obsidianMod = await import("obsidian");
    vi.mocked(obsidianMod.Notice).mockClear();
    const sbEl = document.createElement("div");
    const appMock = {
      vault: {
        adapter: { basePath: os.tmpdir() },
        on: vi.fn(),
        offref: vi.fn(),
      },
      workspace: {
        on: vi.fn(() => ({})),
        offref: vi.fn(),
        onLayoutReady: vi.fn(),
        getLeavesOfType: vi.fn(() => []),
        containerEl: document.createElement("div"),
        rootSplit: {},
      },
      keymap: { pushScope: vi.fn(), popScope: vi.fn() },
    } as unknown as import("obsidian").App;

    const plugin = new PaperForgePlugin(appMock, {
      id: "paperforge",
      name: "PaperForge",
      version: "2.2.0",
      author: "PaperForge",
      minAppVersion: "1.10.0",
      description: "test",
    });
    plugin.settings = { ui_theme_mode: "obsidian" } as never;
    plugin.saveSettings = vi.fn().mockResolvedValue(undefined) as never;
    (
      plugin as unknown as { addStatusBarItem: () => HTMLElement }
    ).addStatusBarItem = () => sbEl;
    (
      plugin as unknown as { _setupEcosystemHooks: () => void }
    )._setupEcosystemHooks();

    // Idle Status Bar remains visible as a quiet anchor
    expect(sbEl.style.display).not.toBe("none");
    expect(sbEl.querySelector(".pf-sb-dot")).toBeTruthy();

    // Click toggles compact Status Popover
    sbEl.click();
    const pop = document.querySelector('[data-pf-testid="pf-status-popover"]');
    expect(pop).toBeTruthy();
    expect(
      pop?.querySelector('[data-pf-testid="pf-status-sync"]')
    ).toBeTruthy();

    // Theme cycle should never fire an intrusive Obsidian Notice
    plugin.cycleUiThemeMode();
    expect(vi.mocked(obsidianMod.Notice)).not.toHaveBeenCalled();

    plugin.onunload();
    expect(
      document.querySelector('[data-pf-testid="pf-status-popover"]')
    ).toBeNull();
  });

  it("PF-ARCH-002 / PF-UI-002: triggerBuildEmbeddings dispatches embed.build with scope all and surfaces error Notice when ok=false", async () => {
    const obsidianMod = await import("obsidian");
    vi.mocked(obsidianMod.Notice).mockClear();
    const runAction = vi.fn(async () => ({
      ok: false,
      exitCode: 2,
      payload: {
        error: { code: "action.scope_invalid", message: "bad scope" },
      },
    }));
    const plugin = Object.create(
      PaperForgePlugin.prototype
    ) as PaperForgePlugin & {
      getClient: () => unknown;
      app: unknown;
      _embedProgress: { current: number; total: number; key: string };
    };
    plugin.app = { vault: { adapter: { basePath: "/vault" } } };
    plugin._embedProgress = { current: 0, total: 0, key: "" };
    plugin.getClient = () => ({
      isOperationActive: () => false,
      runAction,
    });

    await plugin.triggerBuildEmbeddings(true);

    expect(runAction).toHaveBeenCalledWith(
      {
        action_id: "embed.build",
        scope: { kind: "all" },
        confirm: "embed.build",
      },
      expect.any(Object)
    );
    const notices = vi
      .mocked(obsidianMod.Notice)
      .mock.calls.map((c) => String(c[0]));
    expect(notices.some((m) => m.includes("Vector build complete"))).toBe(
      false
    );
    expect(
      notices.some((m) => m.includes("bad scope") || m.includes("failed"))
    ).toBe(true);
  });

  it("PF-UI-007 / PF-RT-006: routes openOcrDiagnostic(key) to single-paper modal & no-key to Literature Base, and tracks runtime.repair", async () => {
    const { OcrPaperDiagnosticModal } =
      await import("../src/views/ocr-diagnostic-modal");
    const modalOpenSpy = vi
      .spyOn(OcrPaperDiagnosticModal.prototype, "open")
      .mockImplementation(() => undefined);
    try {
      const plugin = Object.create(
        PaperForgePlugin.prototype
      ) as PaperForgePlugin;
      (plugin as any).getClient = () => ({ queryOcrPapers: vi.fn() });
      (plugin as any).openLiteratureBase = vi.fn();
      plugin.openOcrDiagnostic("KEY_DIAG_9");
      expect(modalOpenSpy).toHaveBeenCalledTimes(1);
      plugin.openOcrDiagnostic();
      expect((plugin as any).openLiteratureBase).toHaveBeenCalledTimes(1);
    } finally {
      modalOpenSpy.mockRestore();
    }

    const plugin2 = Object.create(
      PaperForgePlugin.prototype
    ) as PaperForgePlugin & {
      _daemonJobs: Map<string, unknown>;
      _emitStateChanged: () => void;
      _refreshSettingTabIfOpen: () => void;
      _handleDaemonPushEvent: (ev: {
        event: string;
        data?: Record<string, unknown>;
      }) => void;
    };
    (plugin2 as unknown as { _daemonJobs: Map<string, unknown> })._daemonJobs =
      new Map();
    plugin2._emitStateChanged = vi.fn();
    plugin2._refreshSettingTabIfOpen = vi.fn();
    plugin2._settingTab = null as never;

    expect(plugin2.isRuntimeUpdating()).toBe(false);
    plugin2._handleDaemonPushEvent({
      event: "task.updated",
      data: { job_id: "job_rep_1", kind: "runtime.repair", status: "running" },
    });
    expect(plugin2.isRuntimeUpdating()).toBe(true);
    plugin2._handleDaemonPushEvent({
      event: "task.updated",
      data: {
        job_id: "job_rep_1",
        kind: "runtime.repair",
        status: "succeeded",
      },
    });
    expect(plugin2.isRuntimeUpdating()).toBe(false);
  });

  it("opens Research Dashboard in the right sidebar by default (with tab fallback)", async () => {
    const { PaperForgeStatusView } = await import("../src/views/dashboard");
    const rightLeaf = {
      setViewState: vi.fn(async () => {}),
      view: null,
    };
    const tabLeaf = {
      setViewState: vi.fn(async () => {}),
      view: null,
    };
    const revealLeaf = vi.fn(async () => {});
    const getRightLeaf = vi.fn(() => rightLeaf);
    const getLeaf = vi.fn(() => tabLeaf);
    await PaperForgeStatusView.open({
      app: {
        workspace: {
          getLeavesOfType: () => [],
          getRightLeaf,
          getLeaf,
          revealLeaf,
        },
      },
    } as any);
    expect(getRightLeaf).toHaveBeenCalledWith(false);
    expect(rightLeaf.setViewState).toHaveBeenCalledWith({
      type: "paperforge-status",
      active: true,
    });
    expect(revealLeaf).toHaveBeenCalledWith(rightLeaf);
    expect(getLeaf).not.toHaveBeenCalled();
  });
});

describe("computeSkillSyncSignature", () => {
  const hub = "# hub skill v1";
  const agents = JSON.stringify({ agents: ["claude"] });

  it("is deterministic for identical inputs and includes pluginVersion", () => {
    const a = computeSkillSyncSignature({
      pluginVersion: "2.2.0",
      hubSkillMd: hub,
      agentInstalls: agents,
    });
    const b = computeSkillSyncSignature({
      pluginVersion: "2.2.0",
      hubSkillMd: hub,
      agentInstalls: agents,
    });
    expect(a).toBe(b);
    expect(a.startsWith("2.2.0:")).toBe(true);
  });

  it("changes when agent-installs.json content changes (new Agent registered)", () => {
    const before = computeSkillSyncSignature({
      pluginVersion: "2.2.0",
      hubSkillMd: hub,
      agentInstalls: agents,
    });
    const after = computeSkillSyncSignature({
      pluginVersion: "2.2.0",
      hubSkillMd: hub,
      agentInstalls: JSON.stringify({ agents: ["claude", "codex"] }),
    });
    expect(after).not.toBe(before);
  });

  it("changes when hub SKILL.md content changes", () => {
    const before = computeSkillSyncSignature({
      pluginVersion: "2.2.0",
      hubSkillMd: hub,
      agentInstalls: agents,
    });
    const after = computeSkillSyncSignature({
      pluginVersion: "2.2.0",
      hubSkillMd: "# hub skill v2",
      agentInstalls: agents,
    });
    expect(after).not.toBe(before);
  });

  it("distinguishes missing files from present-but-empty/changed content", () => {
    const missing = computeSkillSyncSignature({
      pluginVersion: "2.2.0",
      hubSkillMd: null,
      agentInstalls: null,
    });
    const present = computeSkillSyncSignature({
      pluginVersion: "2.2.0",
      hubSkillMd: hub,
      agentInstalls: agents,
    });
    expect(missing).not.toBe(present);
    // Buffer and string forms of the same bytes fingerprint identically.
    expect(
      computeSkillSyncSignature({
        pluginVersion: "2.2.0",
        hubSkillMd: Buffer.from(hub, "utf-8"),
        agentInstalls: Buffer.from(agents, "utf-8"),
      })
    ).toBe(present);
  });
});

describe("skillSync success contract", () => {
  const okResponse = {
    hub_exists: true,
    hub_digest: "abc123",
    hub_dir: "/tmp/hub",
    updated: 1,
    up_to_date: 2,
    customized_preserved: 1,
    pruned: 0,
    total_registered: 4,
    errors: [],
  };

  it("accepts only an explicit successful daemon schema", () => {
    expect(isSkillSyncResponseSuccessful(okResponse)).toBe(true);
    expect(isSkillSyncResponseSuccessful({ ...okResponse, updated: 0 })).toBe(
      true
    );
    for (const bad of [
      null,
      undefined,
      [],
      {},
      { ...okResponse, ok: false },
      { ...okResponse, hub_exists: false },
      { ...okResponse, hub_exists: undefined },
      { ...okResponse, errors: ["one failed"] },
      { ...okResponse, errors: undefined },
      { ...okResponse, hub_digest: "" },
      { ...okResponse, updated: "1" },
      { ...okResponse, pruned: -1 },
      { ...okResponse, total_registered: 1.5 },
      { ...okResponse, customized_preserved: undefined },
    ]) {
      expect(isSkillSyncResponseSuccessful(bad)).toBe(false);
    }
  });

  it("resolves a consistent PaperForge home from PAPERFORGE_HOME or the user home", () => {
    const prev = process.env.PAPERFORGE_HOME;
    try {
      process.env.PAPERFORGE_HOME = path.join(os.tmpdir(), "pf-custom-home");
      expect(resolvePaperForgeHomeDir("/unused")).toBe(
        path.join(os.tmpdir(), "pf-custom-home")
      );
      delete process.env.PAPERFORGE_HOME;
      expect(resolvePaperForgeHomeDir("/tmp/user-home")).toBe(
        path.join("/tmp/user-home", ".paperforge")
      );
    } finally {
      if (prev === undefined) delete process.env.PAPERFORGE_HOME;
      else process.env.PAPERFORGE_HOME = prev;
    }
  });

  it("writes the signature only for explicit success and leaves prior state intact on failure", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-skill-sig-"));
    const sigFile = path.join(dir, ".skill-sync-sig.json");
    try {
      expect(
        persistSkillSyncSignatureIfSuccessful({
          res: { ...okResponse, errors: ["oops"] },
          sigFile,
          sig: "bad",
        })
      ).toBe(false);
      expect(fs.existsSync(sigFile)).toBe(false);

      expect(
        persistSkillSyncSignatureIfSuccessful({
          res: okResponse,
          sigFile,
          sig: "good-1",
        })
      ).toBe(true);
      expect(JSON.parse(fs.readFileSync(sigFile, "utf-8")).sig).toBe("good-1");

      expect(
        persistSkillSyncSignatureIfSuccessful({
          res: { ...okResponse, hub_exists: false },
          sigFile,
          sig: "good-2",
        })
      ).toBe(false);
      expect(JSON.parse(fs.readFileSync(sigFile, "utf-8")).sig).toBe("good-1");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protocol handler user-facing validation", () => {
  it("notifies for unknown actions, missing keys and invalid params while logging scope", async () => {
    const obsidianMod = await import("obsidian");
    vi.mocked(obsidianMod.Notice).mockClear();
    let handler: ((params: Record<string, string>) => void) | null = null;
    const openPaperPdf = vi.fn(async () => undefined);
    const plugin = Object.create(PaperForgePlugin.prototype) as any;
    plugin._lastBackgroundError = null;
    plugin.openPaperPdf = openPaperPdf;
    plugin._baseSnapshotCache = { rows: { K1: { zotero_key: "K1" } } };
    plugin.getClient = () => ({
      resolvePaperKeyByQuery: vi.fn(async () => null),
    });
    plugin.addStatusBarItem = undefined;
    plugin.registerObsidianProtocolHandler = vi.fn(
      (_name: string, cb: (params: Record<string, string>) => void) => {
        handler = cb;
      }
    );
    plugin._setupEcosystemHooks();
    expect(handler).toBeTruthy();

    handler!({ action: "bogus" });
    expect(openPaperPdf).not.toHaveBeenCalled();
    expect(plugin.getLastBackgroundError()?.scope).toBe(
      "protocol.invalid-action"
    );

    handler!({ action: "open-pdf" });
    expect(plugin.getLastBackgroundError()?.scope).toBe("protocol.missing-key");

    handler!({ action: "open-pdf", key: "K1", page: "3.9" });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(plugin.getLastBackgroundError()?.scope).toBe(
      "protocol.invalid-params"
    );
    expect(openPaperPdf).toHaveBeenCalledWith("K1", {
      page: undefined,
      annId: undefined,
    });

    const notices = vi
      .mocked(obsidianMod.Notice)
      .mock.calls.map((c) => String(c[0]));
    expect(notices.length).toBeGreaterThanOrEqual(3);
    expect(notices.some((m) => /Unknown PaperForge link action/.test(m))).toBe(
      true
    );
    expect(notices.some((m) => /missing a paper key/.test(m))).toBe(true);
    expect(notices.some((m) => /Invalid|invalid.*page|page/i.test(m))).toBe(
      true
    );
  });
});

describe("files-menu and editor-menu workflows", () => {
  it("builds a deduplicated batch OCR menu item for multi-file selection and keeps citation insert Markdown-only", async () => {
    const obsidianMod = await import("obsidian");
    const listeners = new Map<string, (...args: any[]) => void>();
    const appMock = {
      vault: { adapter: { basePath: os.tmpdir() } },
      workspace: {
        on: vi.fn((event: string, cb: (...args: any[]) => void) => {
          listeners.set(event, cb);
          return {};
        }),
        offref: vi.fn(),
      },
    } as unknown as import("obsidian").App;
    const plugin = Object.create(PaperForgePlugin.prototype) as any;
    plugin.app = appMock;
    plugin.registerEvent = vi.fn((ref: unknown) => ref);
    plugin.addStatusBarItem = undefined;
    plugin.registerObsidianProtocolHandler = undefined;
    plugin._baseSnapshotCache = {
      rows: {
        T1: {
          zotero_key: "T1",
          has_pdf: true,
          main_note_path: "Literatures/T1.md",
          pdf_path: "[[System/Zotero/storage/T1X/paper.pdf]]",
        },
        T2: {
          zotero_key: "T2",
          has_pdf: true,
          main_note_path: "Literatures/T2.md",
          pdf_path: "System\\Zotero\\storage\\T2Y\\paper.pdf",
        },
        T3: {
          zotero_key: "T3",
          has_pdf: false,
          main_note_path: "Literatures/T3.md",
        },
      },
    };
    plugin.requestOcrRun = vi.fn();

    const makeFile = (path: string, extension = "md") =>
      Object.assign(new obsidianMod.TFile(), { path, extension });
    const t1 = makeFile("Literatures/T1.md");
    const t2 = makeFile("Literatures/T2.md");
    const t3 = makeFile("Literatures/T3.md");
    const txt = makeFile("Literatures/plain.txt", "txt");
    const noteOutside = makeFile("Notes/plain.md");
    const t1Duplicate = makeFile("Literatures/T1.md");
    const t1Pdf = makeFile("System/Zotero/storage/T1X/paper.pdf", "pdf");
    const t2Pdf = makeFile("System/Zotero/storage/T2Y/paper.pdf", "pdf");
    const t3PdfUnknown = makeFile("storage/T3.pdf", "pdf");
    plugin.openPaperPdf = vi.fn(async () => undefined);

    plugin._setupEcosystemHooks();

    const makeMenu = () => {
      const items: Array<{
        title: string;
        click: () => void;
      }> = [];
      const menu = {
        addSeparator: vi.fn(),
        addItem: vi.fn((cb: (item: any) => void) => {
          const item: any = {};
          item.setTitle = (title: string) => {
            items.push({ title, click: () => undefined });
            item._title = title;
            return item;
          };
          item.setIcon = () => item;
          item.onClick = (fn: () => void) => {
            const entry = items.find((x) => x.title === item._title);
            if (entry) entry.click = fn;
            return item;
          };
          cb(item);
        }),
      };
      return { menu, items };
    };

    const filesHandler = listeners.get("files-menu");
    expect(filesHandler).toBeTruthy();
    const { menu, items } = makeMenu();
    filesHandler!(menu, [
      t1,
      t2,
      t1Duplicate,
      t1Pdf,
      t2Pdf,
      t3,
      t3PdfUnknown,
      txt,
      noteOutside,
    ]);
    expect(menu.addSeparator).toHaveBeenCalledTimes(1);
    expect(items).toHaveLength(1);
    expect(items[0].title).toContain("(2)");
    items[0].click();
    expect(plugin.requestOcrRun).toHaveBeenCalledWith({
      kind: "papers",
      keys: ["T1", "T2"],
    });

    // Single-PDF file-menu: resolves via stored pdf_path wikilink.
    const fileHandler = listeners.get("file-menu");
    expect(fileHandler).toBeTruthy();
    const pdfMenu = makeMenu();
    fileHandler!(pdfMenu.menu, t1Pdf);
    expect(pdfMenu.items.length).toBeGreaterThan(0);
    pdfMenu.items[0].click();
    expect(plugin.openPaperPdf).toHaveBeenCalledWith("T1");

    const editorHandler = listeners.get("editor-menu");
    expect(editorHandler).toBeTruthy();
    const markdownMenu = makeMenu();
    editorHandler!(markdownMenu.menu, null, { file: t1 });
    const citationLabel = /Citation|引用/i;
    expect(markdownMenu.items.some((i) => citationLabel.test(i.title))).toBe(
      true
    );

    const nonMarkdownMenu = makeMenu();
    editorHandler!(nonMarkdownMenu.menu, null, { file: txt });
    expect(nonMarkdownMenu.items.some((i) => citationLabel.test(i.title))).toBe(
      false
    );
  });

  it("fails closed for PDF fallback outside controlled roots and ambiguous exact matches", async () => {
    const obsidianMod = await import("obsidian");
    const listeners = new Map<string, (...args: any[]) => void>();
    const appMock = {
      vault: { adapter: { basePath: os.tmpdir() } },
      workspace: {
        on: vi.fn((event: string, cb: (...args: any[]) => void) => {
          listeners.set(event, cb);
          return {};
        }),
        offref: vi.fn(),
      },
    } as unknown as import("obsidian").App;
    const plugin = Object.create(PaperForgePlugin.prototype) as any;
    plugin.app = appMock;
    plugin.settings = {
      literature_dir: "Literature",
      resources_dir: "Resources",
      system_dir: ".paperforge",
    };
    plugin.registerEvent = vi.fn((ref: unknown) => ref);
    plugin.addStatusBarItem = undefined;
    plugin.registerObsidianProtocolHandler = undefined;
    plugin._baseSnapshotCache = {
      rows: {
        T4: {
          zotero_key: "T4",
          has_pdf: true,
          main_note_path: "Literature/T4.md",
          pdf_path: "",
        },
        T7: {
          zotero_key: "T7",
          has_pdf: true,
          main_note_path: "Literature/shared.md",
          pdf_path: "",
        },
        T8: {
          zotero_key: "T8",
          has_pdf: true,
          main_note_path: "Literature/shared.md",
          pdf_path: "",
        },
      },
    };
    plugin.requestOcrRun = vi.fn();
    const makeFile = (path: string, extension = "md") =>
      Object.assign(new obsidianMod.TFile(), { path, extension });
    plugin._setupEcosystemHooks();
    const items: Array<{ title: string; click: () => void }> = [];
    const menu = {
      addSeparator: vi.fn(),
      addItem: vi.fn((cb: (item: any) => void) => {
        const item: any = {};
        item.setTitle = (title: string) => {
          items.push({ title, click: () => undefined });
          item._title = title;
          return item;
        };
        item.setIcon = () => item;
        item.onClick = (fn: () => void) => {
          const entry = items.find((x) => x.title === item._title);
          if (entry) entry.click = fn;
          return item;
        };
        cb(item);
      }),
    };
    const handler = listeners.get("files-menu");
    expect(handler).toBeTruthy();
    handler!(menu, [
      makeFile("Resources/Literature/T4/T4.pdf", "pdf"), // controlled root fallback -> allowed
      makeFile("Notes/T4.pdf", "pdf"), // outside controlled roots -> rejected
      makeFile("Literature/shared.md"), // ambiguous exact ownership -> rejected
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].title).toContain("(1)");
    items[0].click();
    expect(plugin.requestOcrRun).toHaveBeenCalledWith({
      kind: "papers",
      keys: ["T4"],
    });
  });
});

describe("sanitizePaperForgeProtocolParams", () => {
  const ctrl = String.fromCharCode(0x00, 0x01, 0x1f, 0x7f);

  it("strips ASCII control chars and trims", () => {
    const out = sanitizePaperForgeProtocolParams({
      action: ` open-pdf${ctrl}`,
      key: `${ctrl} ABC123 `,
      q: `a${ctrl}b`,
    });
    expect(out.action).toBe("open-pdf");
    expect(out.key).toBe("ABC123");
    expect(out.query).toBe("ab");
  });

  it("caps key/query/ann lengths", () => {
    const out = sanitizePaperForgeProtocolParams({
      key: "k".repeat(200),
      q: "q".repeat(600),
      ann: "a".repeat(200),
    });
    expect(out.key).toHaveLength(128);
    expect(out.query).toHaveLength(512);
    expect(out.annId).toHaveLength(128);
  });

  it("rejects invalid ann ids and accepts valid ones", () => {
    expect(
      sanitizePaperForgeProtocolParams({ ann: 'x"]oops' }).annId
    ).toBeUndefined();
    expect(
      sanitizePaperForgeProtocolParams({ ann: "a b" }).annId
    ).toBeUndefined();
    expect(sanitizePaperForgeProtocolParams({ ann: "Ann_1-2" }).annId).toBe(
      "Ann_1-2"
    );
  });

  it("accepts only a strict positive decimal integer page within bounds", () => {
    expect(sanitizePaperForgeProtocolParams({ page: "3" }).page).toBe(3);
    expect(sanitizePaperForgeProtocolParams({ page: " 3 " }).page).toBe(3);
    for (const bad of [
      "3.9",
      "1e3",
      "0x10",
      "1e100",
      "0",
      "-2",
      "abc",
      "Infinity",
      "100001",
      "01x",
    ]) {
      const out = sanitizePaperForgeProtocolParams({ page: bad });
      expect(out.page, bad).toBeUndefined();
      expect(out.issues, bad).toContain("page");
    }
    expect(sanitizePaperForgeProtocolParams({ page: "100000" }).page).toBe(
      100000
    );
  });

  it("reports invalid ann ids in issues without throwing", () => {
    const bad = sanitizePaperForgeProtocolParams({ ann: 'x"]oops' });
    expect(bad.annId).toBeUndefined();
    expect(bad.issues).toContain("ann");
    expect(sanitizePaperForgeProtocolParams({ ann: "Ann_1-2" }).issues).toEqual(
      []
    );
  });

  it("prefers target over action because Obsidian overwrites query action", () => {
    const out = sanitizePaperForgeProtocolParams({
      action: "paperforge",
      target: "open-companion",
      key: "K1",
    });
    expect(out.action).toBe("open-companion");
    expect(out.key).toBe("K1");
    expect(sanitizePaperForgeProtocolParams({ action: "search" }).action).toBe(
      "search"
    );
  });

  it("returns empty action for missing/blank params", () => {
    const out = sanitizePaperForgeProtocolParams({});
    expect(out.action).toBe("");
    expect(out.key).toBe("");
    expect(out.page).toBeUndefined();
    expect(out.annId).toBeUndefined();
    expect(sanitizePaperForgeProtocolParams(null).action).toBe("");
    expect(
      sanitizePaperForgeProtocolParams({ action: `  ${ctrl} ` }).action
    ).toBe("");
  });
});
