import "obsidian-test-mocks/jest-setup";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";

// Audit 02 settings-level gates: draft-vs-active scope, save-and-sync
// readback fail-closed, manual-sync readback, detection-failure retention.

beforeAll(() => {
  const proto: any = (globalThis.document?.defaultView as any)?.HTMLElement
    ?.prototype;
  if (!proto) return;
  const polyfill = (key: string, fn: any) => {
    if (!(key in proto)) proto[key] = fn;
  };
  polyfill("empty", function (this: HTMLElement) {
    this.innerHTML = "";
  });
  polyfill("addClass", function (this: HTMLElement, cls: string) {
    this.classList.add(...cls);
  });
  polyfill(
    "toggleClass",
    function (this: HTMLElement, cls: string, force?: boolean) {
      this.classList.toggle(cls, force);
    }
  );
  polyfill("setText", function (this: HTMLElement, text: string) {
    this.textContent = text;
  });
  polyfill("createDiv", function (this: HTMLElement, opts?: any) {
    return (this as any).createEl("div", opts);
  });
  polyfill("createSpan", function (this: HTMLElement, opts?: any) {
    return (this as any).createEl("span", opts);
  });
});

const DETECT_OK = {
  found: true,
  zotero_dir: "/zotero",
  total_papers: 120,
  collections: [
    { key: "COL1", name: "Ortho", item_count: 80, top_level: true },
    { key: "COL2", name: "Sports", item_count: 40, top_level: true },
  ],
};

function makeTab(clientOverrides: any = {}, settingsOverrides: any = {}) {
  const stored = new Map([
    ["system_dir", "System"],
    ["resources_dir", "Resources"],
    ["literature_dir", "Literature"],
    ["base_dir", "Bases"],
    ["zotero_data_dir", "/zotero"],
    ["zotero_source_mode", "sqlite"],
    ["domain_mode", "per_collection"],
    ["journal_metrics_mode", "auto"],
    ["zotero_selected_collections", '["COL1"]'],
  ]);
  const fieldList = () =>
    [...stored.entries()].map(([key, value]) => ({
      key,
      value,
      stored_value: value,
      source: "file",
    }));
  const client: any = {
    zoteroDetect: vi.fn(async () => DETECT_OK),
    setup: vi.fn(() => ({
      outcome: Promise.resolve({ ok: true }),
      cancel: vi.fn(),
    })),
    configList: vi.fn(async () => ({ fields: fieldList() })),
    configSet: vi.fn(async (k: string, v: string) => {
      stored.set(k, String(v));
      return {};
    }),
    sync: vi.fn(async () => ({ ok: true })),
    probe: vi.fn(async () => readyProbeEnv()),
    probeAll: vi.fn(async () => ({ modules: {} })),
    ...clientOverrides,
  };
  const plugin: any = {
    settings: {
      zotero_data_dir: "/zotero",
      zotero_source_mode: "sqlite",
      zotero_selected_collections: ["COL1"],
      domain_mode: "per_collection",
      journal_metrics_mode: "auto",
      system_dir: "System",
      resources_dir: "Resources",
      literature_dir: "Literature",
      base_dir: "Bases",
      agent_platform: "opencode",
      ...settingsOverrides,
    },
    saveSettings: vi.fn(async () => undefined),
    getClient: () => client,
    manifest: { version: "2.0.31" },
  };
  const tab: any = new PaperForgeSettingTab(
    { vault: { adapter: { basePath: "/vault" } } } as never,
    plugin as never
  );
  tab._resolveRuntimeCommand = () => ({ path: "/usr/bin/python3", args: [] });
  tab.display = vi.fn();
  tab._refreshAllReadModels = vi.fn();
  tab._refreshSnapshots = vi.fn();
  return { tab, client, plugin, stored };
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function readyProbeEnv(paperCount = 42) {
  return {
    schema_version: 2,
    module: "library",
    capability_state: "ready",
    activity_state: "idle",
    activity_label: null,
    activity_progress: null,
    severity: "ok",
    reason: {
      code: "library.ready",
      text: "Library synced and index is fresh",
    },
    action: { primary: null },
    notices: [],
    user_state: "ready",
    capability_kind: "required",
    maintenance_eligible: false,
    user_visible_failure: false,
    user_impact: null,
    updated_at: new Date().toISOString(),
    ttl_seconds: 120,
    details: { paper_count: paperCount },
  };
}

describe("Zotero scope draft vs active (audit 02)", () => {
  it("editing folders marks a draft, disables Sync now with a note, and blocks manual sync", async () => {
    setLanguage({} as never, "zh");
    const { tab, client, plugin } = makeTab();
    const host1 = document.createElement("div");
    tab._renderLibraryDetail(host1);
    await tick();
    const host = document.createElement("div");
    tab._renderLibraryDetail(host);
    const boxes = host.querySelectorAll(
      '[data-pf-testid="zotero-folder-scope-box"] input[type="checkbox"]'
    );
    expect(boxes.length).toBe(3);
    const first = boxes[0] as HTMLInputElement;
    expect(first.checked).toBe(true);
    first.checked = false;
    first.dispatchEvent(new Event("change"));
    expect(plugin.settings.zotero_selected_collections).toEqual([]);
    expect(tab._libraryConfigDraftDirty).toBe(true);
    const syncNow = host.querySelector(
      '[data-pf-testid="library-sync-now-btn"]'
    ) as HTMLButtonElement;
    expect(syncNow.disabled).toBe(true);
    expect(host.textContent).toContain("尚未应用");
    const draftNote = host.querySelector(
      '[data-pf-testid="library-sync-now-blocked-note"]'
    ) as HTMLElement;
    expect(draftNote).not.toBeNull();
    expect(draftNote.style.display).not.toBe("none");
    tab._runManualSync();
    await tick();
    expect(client.sync).not.toHaveBeenCalled();
  });

  it("manual sync is blocked when backend scope differs from the mirror, and allowed when it matches", async () => {
    const mismatch = makeTab();
    mismatch.stored.set("zotero_selected_collections", '["COL2"]');
    mismatch.tab._runManualSync();
    await tick();
    expect(mismatch.client.sync).not.toHaveBeenCalled();

    const match = makeTab();
    match.tab._runManualSync();
    await tick();
    expect(match.client.sync).toHaveBeenCalledTimes(1);
  });

  it("BBT manual sync bypasses the SQLite scope readback", async () => {
    const { tab, client, stored } = makeTab(
      {},
      { zotero_source_mode: "bbt", zotero_selected_collections: [] }
    );
    stored.set("zotero_source_mode", "bbt");
    stored.set("zotero_selected_collections", "[]");
    tab._runManualSync();
    await tick();
    expect(client.sync).toHaveBeenCalledTimes(1);
  });

  it("failed detection retains the prior selection and says so", async () => {
    setLanguage({} as never, "zh");
    const { tab, plugin } = makeTab({
      zoteroDetect: vi.fn(async () => {
        throw new Error("sqlite busy");
      }),
    });
    const host1 = document.createElement("div");
    tab._renderLibraryDetail(host1);
    await tick();
    const host = document.createElement("div");
    tab._renderLibraryDetail(host);
    expect(plugin.settings.zotero_selected_collections).toEqual(["COL1"]);
    expect(host.textContent).toContain("已保留你上次选择的 1 个文件夹");
  });
});

describe("_applyLibraryConfiguration fail-closed writes (audit 02)", () => {
  function primeDetect(tab: any) {
    tab._zoteroDetectRan = true;
    tab._zoteroDetectData = DETECT_OK;
  }

  it("blocks sync when the scope write fails, with visible failure state", async () => {
    const { tab, client, stored } = makeTab({
      configSet: vi.fn(async (k: string, v: string) => {
        if (k === "zotero_selected_collections") throw new Error("readonly");
        stored.set(k, String(v));
        return {};
      }),
    });
    primeDetect(tab);
    stored.set("zotero_selected_collections", '["COL2"]');
    tab._applyLibraryConfiguration();
    await tick(60);
    expect(client.sync).not.toHaveBeenCalled();
    expect(tab._setupOperation).toBe("failed");
  });

  it("blocks sync when readback still shows the old scope after writes", async () => {
    const { tab, client, stored } = makeTab({
      configSet: vi.fn(async () => ({})),
    });
    primeDetect(tab);
    stored.set("zotero_selected_collections", '["COL2"]');
    tab._applyLibraryConfiguration();
    await tick(60);
    expect(client.sync).not.toHaveBeenCalled();
    expect(tab._setupOperation).toBe("failed");
    expect(tab._setupFailureDetail).toContain("zotero_selected_collections");
  });

  it("syncs and clears the draft only after a verified write", async () => {
    const { tab, client, stored } = makeTab();
    primeDetect(tab);
    stored.set("zotero_selected_collections", '["COL2"]');
    tab._libraryConfigDraftDirty = true;
    tab._applyLibraryConfiguration();
    await vi.waitFor(() => expect(client.sync).toHaveBeenCalledTimes(1));
    expect(stored.get("zotero_selected_collections")).toBe('["COL1"]');
    expect(tab._libraryConfigDraftDirty).toBe(false);
  });

  it("unknown detection with no selection never reaches setup or sync", async () => {
    const { tab, client } = makeTab({}, { zotero_selected_collections: [] });
    tab._zoteroDetectData = null;
    tab._applyLibraryConfiguration();
    await tick();
    expect(client.setup).not.toHaveBeenCalled();
    expect(client.sync).not.toHaveBeenCalled();
    expect(tab._setupOperation).toBe("failed");
  });

  it("marks setup complete only after a verified ready probe with papers", async () => {
    const { tab, client, plugin, stored } = makeTab(
      {},
      { _setup_complete: false }
    );
    primeDetect(tab);
    stored.set("zotero_selected_collections", '["COL2"]');
    tab._applyLibraryConfiguration({ autoCompleteOnSuccess: true });
    await vi.waitFor(() => expect(plugin.settings._setup_complete).toBe(true));
    expect(client.sync).toHaveBeenCalledTimes(1);
    expect(tab._setupOperation).toBe("idle");
  });

  it("ready probe with zero papers is an explicit no-papers status, not complete", async () => {
    setLanguage({} as never, "zh");
    const { tab, client, plugin } = makeTab(
      { probe: vi.fn(async () => readyProbeEnv(0)) },
      { _setup_complete: false }
    );
    primeDetect(tab);
    tab._applyLibraryConfiguration({ autoCompleteOnSuccess: true });
    await vi.waitFor(() => expect(tab._setupOperation).toBe("failed"));
    expect(client.sync).toHaveBeenCalledTimes(1);
    expect(plugin.settings._setup_complete).toBe(false);
    expect(tab._setupFeedback).toContain("没有文献（0 篇）");
    expect(tab._setupFailureDetail).toContain("paper_count=0");
  });

  it("invalid probe after sync does not mark setup complete", async () => {
    setLanguage({} as never, "zh");
    const { tab, plugin } = makeTab(
      {
        probe: vi.fn(async () => {
          throw new Error("probe down");
        }),
      },
      { _setup_complete: false }
    );
    primeDetect(tab);
    tab._applyLibraryConfiguration({ autoCompleteOnSuccess: true });
    await vi.waitFor(() => expect(tab._setupOperation).toBe("failed"));
    expect(plugin.settings._setup_complete).toBe(false);
    expect(tab._setupFeedback).toContain("尚未标记为完成");
  });

  it("probe timeout after sync does not mark setup complete", async () => {
    setLanguage({} as never, "zh");
    const { tab, plugin } = makeTab({}, { _setup_complete: false });
    primeDetect(tab);
    tab._waitForVerifiedLibraryProbe = vi.fn(async () => null);
    tab._applyLibraryConfiguration({ autoCompleteOnSuccess: true });
    await vi.waitFor(() => expect(tab._setupOperation).toBe("failed"));
    expect(plugin.settings._setup_complete).toBe(false);
    expect(tab._setupFeedback).toContain("未能在时限内验证");
  });
});
