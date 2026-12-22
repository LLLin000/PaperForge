// @vitest-environment jsdom
import { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, createUnknownEnvelope } from "../src/constants";
import { setLanguage } from "../src/i18n";
import PaperForgePlugin from "../src/main";
import { PaperForgeSettingTab } from "../src/settings";

function attachObsidianDom(el: HTMLElement): HTMLElement {
  const anyEl = el as unknown as Record<string, unknown>;
  anyEl.empty = function () {
    el.innerHTML = "";
  };
  anyEl.createDiv = function (opts?: {
    cls?: string;
    text?: string;
    attr?: Record<string, string>;
  }) {
    const d = document.createElement("div");
    if (opts?.cls) d.className = opts.cls;
    if (opts?.text) d.textContent = opts.text;
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) d.setAttribute(k, v);
    }
    el.appendChild(d);
    return attachObsidianDom(d);
  };
  anyEl.createEl = function (
    tag: string,
    opts?: {
      cls?: string;
      text?: string;
      type?: string;
      attr?: Record<string, string>;
    }
  ) {
    const node = document.createElement(tag);
    if (opts?.cls) node.className = opts.cls;
    if (opts?.text) node.textContent = opts.text;
    if (opts?.type && "type" in node)
      (node as HTMLButtonElement).type = opts.type;
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) node.setAttribute(k, v);
    }
    el.appendChild(node);
    return attachObsidianDom(node);
  };
  anyEl.createSpan = function (opts?: { cls?: string; text?: string }) {
    return (anyEl.createEl as (t: string, o?: unknown) => HTMLElement)(
      "span",
      opts
    );
  };
  anyEl.setAttr = function (k: string, v: string) {
    el.setAttribute(k, v);
  };
  return el;
}

function makeReadyEnvelope(
  mod: "installation" | "library" | "ocr" | "memory" | "maintenance" | "help"
) {
  return {
    ...createUnknownEnvelope(mod),
    capability_state: "ready" as const,
    user_state: "ready" as const,
    severity: "ok" as const,
    reason: { code: `${mod}.ready`, text: "Ready" },
    action: { primary: null },
    updated_at: new Date().toISOString(),
    ttl_seconds: 300,
  };
}

describe("Control Center status consistency & refresh coalescing", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    (globalThis as unknown as Record<string, unknown>).createDiv = (opts?: {
      cls?: string;
    }) => {
      const d = document.createElement("div");
      if (opts?.cls) d.className = opts.cls;
      return attachObsidianDom(d);
    };
  });

  it("shows parsed OCR total including locally upgradable papers and renders amber Rebuild Needed badge on memory.index_stale", () => {
    const app = new App();
    const plugin = {
      settings: {
        ...DEFAULT_SETTINGS,
        language: "zh",
        _setup_complete: true,
        _paddleocr_configured: true,
        _vector_db_configured: true,
        vector_db_api_model: "Qwen/Qwen3-Embedding-4B",
      },
      manifest: { version: "2.0.27" },
      saveSettings: vi.fn().mockResolvedValue(undefined),
      getClient: vi.fn().mockReturnValue(null),
      getRuntimeStatus: vi.fn().mockReturnValue(null),
      isHealing: vi.fn().mockReturnValue(false),
      getUpgradePlanCache: vi.fn().mockReturnValue(null),
    };

    const tab = new PaperForgeSettingTab(app, plugin as never);
    (
      tab as unknown as { _capabilityState: Record<string, unknown> }
    )._capabilityState = {
      installation: makeReadyEnvelope("installation"),
      library: makeReadyEnvelope("library"),
      ocr: {
        ...makeReadyEnvelope("ocr"),
        pipeline_version: "2.0.0",
        pipeline_version_summary: { total: 1358, on_current: 0, stale: 952 },
        asset_refresh: { total_papers: 1358, local_rebuildable: 952 },
      },
      memory: {
        ...makeReadyEnvelope("memory"),
        reason: {
          code: "memory.index_stale",
          text: "Memory index is behind the database",
        },
      },
      maintenance: makeReadyEnvelope("maintenance"),
      help: makeReadyEnvelope("help"),
    };

    const host = attachObsidianDom(document.createElement("div"));
    (
      tab as unknown as { _renderControlCenter: (el: HTMLElement) => void }
    )._renderControlCenter(host);

    const ocrRow = host.querySelector(
      '[data-module="ocr"]'
    ) as HTMLElement | null;
    expect(ocrRow?.textContent).toContain("已解析 952/1358 篇");
    expect(ocrRow?.textContent).toContain("952 篇可零费用本地升级");
    expect(ocrRow?.textContent).not.toContain("已解析 0/1358 篇");

    const memRow = host.querySelector(
      '[data-module="memory"]'
    ) as HTMLElement | null;
    const memBadge = memRow?.querySelector(
      '[role="status"]'
    ) as HTMLElement | null;
    expect(memBadge?.textContent).toBe("待重建");
    expect(memBadge?.className).toContain("pf-badge--action-required");
    expect(memBadge?.className).not.toContain("pf-badge--ready");

    plugin.getUpgradePlanCache.mockReturnValue({
      manifest_state: { heavy_cutover_pending: true },
    });
    host.replaceChildren();
    (
      tab as unknown as { _renderControlCenter: (el: HTMLElement) => void }
    )._renderControlCenter(host);
    const pendingOcr = host.querySelector('[data-module="ocr"]')?.textContent;
    expect(pendingOcr).toContain("历史 OCR 结果待迁移");
    expect(pendingOcr).not.toMatch(/\d+\/1358/);
  });

  it("coalesces cached _refreshAllReadModels updates into a single atomic display() redraw", async () => {
    const app = new App();
    (app.vault as unknown as { adapter: { basePath: string } }).adapter = {
      basePath: "D:/FakeVault",
    };
    const client = {
      invalidateCache: vi.fn(),
      probe: vi.fn().mockResolvedValue(makeReadyEnvelope("installation")),
      probeAll: vi.fn().mockResolvedValue({
        modules: {
          installation: makeReadyEnvelope("installation"),
          library: makeReadyEnvelope("library"),
          ocr: makeReadyEnvelope("ocr"),
          memory: makeReadyEnvelope("memory"),
          maintenance: makeReadyEnvelope("maintenance"),
          help: makeReadyEnvelope("help"),
        },
      }),
    };
    const plugin = {
      settings: { ...DEFAULT_SETTINGS, language: "zh" },
      manifest: { version: "2.0.27" },
      saveSettings: vi.fn().mockResolvedValue(undefined),
      getClient: vi.fn().mockReturnValue(client),
    };
    const tab = new PaperForgeSettingTab(app, plugin as never);
    (
      tab as unknown as {
        _resolveRuntimeCommand: () => { path: string; args: string[] };
      }
    )._resolveRuntimeCommand = () => ({ path: "python", args: [] });
    (
      tab as unknown as { _capabilityState: Record<string, unknown> }
    )._capabilityState = {
      installation: makeReadyEnvelope("installation"),
    };
    Object.assign(tab, { _isOpen: true });
    const displaySpy = vi
      .spyOn(tab, "display")
      .mockImplementation(() => undefined);
    const persistSpy = vi.spyOn(tab, "_persistCapabilityState");

    (
      tab as unknown as { _refreshAllReadModels: () => void }
    )._refreshAllReadModels();
    await vi.waitFor(() => {
      expect(displaySpy).toHaveBeenCalledTimes(1);
    });
    const stateKeys = Object.keys(
      (tab as unknown as { _capabilityState: Record<string, unknown> })
        ._capabilityState
    );
    expect(stateKeys).toEqual(
      expect.arrayContaining([
        "installation",
        "library",
        "ocr",
        "memory",
        "help",
      ])
    );
    // Coalesced: single atomic persistence + single redraw after both probes settle
    expect(persistSpy).toHaveBeenCalledTimes(1);
  });

  it("updates the running task without replacing a focused credential or its selection", () => {
    const app = new App();
    const tab = new PaperForgeSettingTab(app, {
      settings: { ...DEFAULT_SETTINGS },
      manifest: { version: "2.0.31" },
      getActiveBackgroundTasks: () => [
        { kind: "embed", label: "Embedding", current: 9, total: 17 },
      ],
    } as never);
    const root = document.body.appendChild(document.createElement("div"));
    root.innerHTML =
      '<input type="password"><div class="pf-cc-nav-row" data-module="memory"><span class="pf-cc-card-sentence"></span></div>';
    Object.assign(tab, { _isOpen: true, containerEl: root });
    const input = root.querySelector("input")!;
    input.value = "temporary draft";
    input.focus();
    input.setSelectionRange(2, 7);
    tab.refreshIfOpen();
    expect(document.activeElement).toBe(input);
    expect(input.selectionEnd).toBe(7);
    expect(root.textContent).toContain("Embedding · 9/17");
    expect(input.value).toBe("temporary draft");
    root.remove();
  });

  it("refreshes base snapshot, settings, and popover on terminal embed/ocr/index/memory daemon jobs", () => {
    const client = { invalidateCache: vi.fn() };
    const refreshBaseSnapshot = vi.fn().mockResolvedValue(null);
    const refreshAllReadModels = vi.fn();
    const refreshSettingTabIfOpen = vi.fn();
    const refreshStatusPopoverIfOpen = vi.fn();
    const emitStateChanged = vi.fn();
    const scheduleThrottled = vi.fn();

    for (const kind of ["embed", "ocr", "index", "memory"]) {
      client.invalidateCache.mockClear();
      refreshBaseSnapshot.mockClear();
      refreshAllReadModels.mockClear();
      refreshSettingTabIfOpen.mockClear();
      refreshStatusPopoverIfOpen.mockClear();
      emitStateChanged.mockClear();

      const host = {
        _daemonJobs: new Map([
          ["j1", { job_id: "j1", kind, status: "running" }],
        ]),
        _client: client,
        refreshBaseSnapshot,
        _settingTab: { _refreshAllReadModels: refreshAllReadModels },
        _refreshSettingTabIfOpen: refreshSettingTabIfOpen,
        _refreshStatusPopoverIfOpen: refreshStatusPopoverIfOpen,
        _emitStateChanged: emitStateChanged,
        _clearBgAssetRefreshTimer: vi.fn(),
        _scheduleThrottledSettingsRefresh: scheduleThrottled,
      };

      (
        PaperForgePlugin.prototype as unknown as {
          _handleDaemonPushEvent: (ev: {
            event: string;
            data?: Record<string, unknown>;
          }) => void;
        }
      )._handleDaemonPushEvent.call(host, {
        event: "task.updated",
        data: {
          job_id: "j1",
          kind,
          status: "succeeded",
          item_id: "P1",
        },
      });

      expect(client.invalidateCache).toHaveBeenCalledTimes(1);
      expect(refreshBaseSnapshot).toHaveBeenCalledWith(["P1"]);
      expect(refreshAllReadModels).toHaveBeenCalledWith({ background: true });
      expect(refreshSettingTabIfOpen).toHaveBeenCalledTimes(1);
      expect(refreshStatusPopoverIfOpen).toHaveBeenCalledTimes(1);
      expect(scheduleThrottled).not.toHaveBeenCalled();
    }
  });

  it("renders Activity Popover OCR and Embedding status matching Settings for stale and completed states", () => {
    const app = new App();
    setLanguage(app, "zh");
    const popEl = document.createElement("div");

    const baseHost = {
      app,
      _statusPopoverEl: popEl,
      _recentDaemonNotices: [],
      _lastAutoSyncError: null,
      _statusPopoverFilter: "all" as const,
      _baseSnapshotCache: null,
      _ocrUpgradesReport: null,
      settings: { ...DEFAULT_SETTINGS, language: "zh" },
      getActiveBackgroundTasks: () => [],
      _buildActivityPopoverProps: (
        PaperForgePlugin.prototype as unknown as {
          _buildActivityPopoverProps: (opts?: { compact?: boolean }) => unknown;
        }
      )._buildActivityPopoverProps,
      _settingTab: {
        _capabilityState: {
          library: {
            ...makeReadyEnvelope("library"),
            details: { paper_count: 972 },
          },
          ocr: {
            ...makeReadyEnvelope("ocr"),
            pipeline_version_summary: {
              total: 1358,
              on_current: 0,
              stale: 952,
            },
            asset_refresh: { total_papers: 1358, local_rebuildable: 952 },
          },
          memory: {
            ...makeReadyEnvelope("memory"),
            reason: {
              code: "memory.index_stale",
              text: "Memory index is behind the database",
            },
          },
        },
      },
    };

    (
      PaperForgePlugin.prototype as unknown as {
        _refreshStatusPopoverIfOpen: () => void;
      }
    )._refreshStatusPopoverIfOpen.call(baseHost);

    const staleRows = Array.from(
      popEl.querySelectorAll(".pf-act-queue-row")
    ) as HTMLElement[];
    expect(staleRows[0]?.textContent).toContain("已同步 972 篇");
    expect(staleRows[1]?.textContent).toContain(
      "已解析 952/1358 篇 · 952 篇可升级"
    );
    expect(staleRows[2]?.textContent).toContain("待重建");
    expect(staleRows[2]?.className).toContain("is-warn");

    baseHost._settingTab._capabilityState.memory = {
      ...makeReadyEnvelope("memory"),
      details: {
        build_state: { status: "completed", current: 947, total: 947 },
      },
    };
    (
      PaperForgePlugin.prototype as unknown as {
        _refreshStatusPopoverIfOpen: () => void;
      }
    )._refreshStatusPopoverIfOpen.call(baseHost);

    const readyRows = Array.from(
      popEl.querySelectorAll(".pf-act-queue-row")
    ) as HTMLElement[];
    expect(readyRows[2]?.textContent).toContain("已索引 947/947 篇");
    expect(readyRows[2]?.className).toContain("is-idle");
  });

  it("silently refreshes capability state with allowClosed and updates open Activity Popover without calling display()", async () => {
    const app = new App();
    (app.vault as unknown as { adapter: { basePath: string } }).adapter = {
      basePath: "D:/FakeVault",
    };
    const client = {
      invalidateCache: vi.fn(),
      probe: vi.fn().mockResolvedValue(makeReadyEnvelope("installation")),
      probeAll: vi.fn().mockResolvedValue({
        modules: {
          installation: makeReadyEnvelope("installation"),
          library: makeReadyEnvelope("library"),
          ocr: makeReadyEnvelope("ocr"),
          memory: makeReadyEnvelope("memory"),
          maintenance: makeReadyEnvelope("maintenance"),
          help: makeReadyEnvelope("help"),
        },
      }),
    };
    const refreshStatusPopoverIfOpen = vi.fn();
    const updateStatusBar = vi.fn();
    const plugin = {
      settings: { ...DEFAULT_SETTINGS, language: "zh" },
      manifest: { version: "2.0.28" },
      saveSettings: vi.fn().mockResolvedValue(undefined),
      getClient: vi.fn().mockReturnValue(client),
      _refreshStatusPopoverIfOpen: refreshStatusPopoverIfOpen,
      _updateStatusBar: updateStatusBar,
    };
    const tab = new PaperForgeSettingTab(app, plugin as never);
    (
      tab as unknown as {
        _resolveRuntimeCommand: () => { path: string; args: string[] };
      }
    )._resolveRuntimeCommand = () => ({ path: "python", args: [] });
    (tab as unknown as { _readModelsDirty: boolean })._readModelsDirty = true;
    const displaySpy = vi
      .spyOn(tab, "display")
      .mockImplementation(() => undefined);

    (
      tab as unknown as {
        _refreshAllReadModels: (opts?: {
          silent?: boolean;
          allowClosed?: boolean;
        }) => void;
      }
    )._refreshAllReadModels({ silent: true, allowClosed: true });

    await vi.waitFor(() => {
      expect(refreshStatusPopoverIfOpen).toHaveBeenCalledTimes(1);
    });
    expect(updateStatusBar).toHaveBeenCalledTimes(1);
    expect(displaySpy).not.toHaveBeenCalled();
    expect(
      (tab as unknown as { _readModelsDirty: boolean })._readModelsDirty
    ).toBe(false);
    expect(
      (tab as unknown as { _capabilityState: Record<string, unknown> })
        ._capabilityState
    ).toHaveProperty("memory");
  });
});
