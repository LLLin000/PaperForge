// @vitest-environment jsdom
/**
 * Tests for unified notification authority (`pfNotify`), Quiet Butler auto-heal
 * (`QUIET_BUTLER_SAFE_CHECKS`, `selectQuietButlerCheckIds`, `refreshVaultHealth`),
 * and canonical PDF copy / zero raw `new Notice(` in main.ts & next-actions-bridge.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";

const noticeSpy = vi.fn();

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
    addCommand = vi.fn();
    addRibbonIcon = vi.fn(() => document.createElement("div"));
    addSettingTab = vi.fn();
    addStatusBarItem = vi.fn(() => document.createElement("div"));
    registerView = vi.fn();
    registerEvent = vi.fn();
    registerDomEvent = vi.fn();
    registerExtensions = vi.fn();
  }
  class Notice {
    message: string;
    timeout?: number;
    hide = vi.fn();
    constructor(message: string, timeout?: number) {
      this.message = message;
      this.timeout = timeout;
      noticeSpy(message, timeout);
    }
  }
  class Scope {
    register = vi.fn();
  }
  class Setting {
    settingEl = document.createElement("div");
    setName() {
      return this;
    }
    setDesc() {
      return this;
    }
    setHeading() {
      return this;
    }
    addButton() {
      return this;
    }
    addText() {
      return this;
    }
    addToggle() {
      return this;
    }
    addDropdown() {
      return this;
    }
  }
  class TFile {}
  class MarkdownView {}
  class WorkspaceLeaf {}
  return {
    Plugin,
    Notice,
    Scope,
    Setting,
    App: class {},
    MarkdownView,
    TFile,
    WorkspaceLeaf,
    ItemView,
    Modal,
    SuggestModal,
    PluginSettingTab,
    requestUrl: vi.fn(),
    EditorSuggest: class {},
    AbstractInputSuggest: class {},
    Menu: class {
      addItem() {
        return this;
      }
      addSeparator() {
        return this;
      }
      showAtMouseEvent() {}
    },
    setIcon: vi.fn(),
    debounce: <T extends (...args: unknown[]) => unknown>(fn: T) => fn,
    normalizePath: (p: string) => p,
  };
});

import { pfNotify } from "../src/services/notify";
import { ToastQueue } from "../src/uikit/toast";
import PaperForgePlugin, {
  QUIET_BUTLER_SAFE_CHECKS,
  selectQuietButlerCheckIds,
} from "../src/main";

beforeEach(() => {
  noticeSpy.mockClear();
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("pfNotify unified notification authority", () => {
  it("falls back to Notice when ToastQueue is unmounted or host is missing", () => {
    const unmounted = new ToastQueue();
    pfNotify({ toastQueue: unmounted }, "Hello fallback", 4200);
    expect(noticeSpy).toHaveBeenCalledWith("Hello fallback", 4200);

    pfNotify(null, "No host message");
    expect(noticeSpy).toHaveBeenCalledWith("No host message", undefined);
  });

  it("ignores empty messages", () => {
    const queue = new ToastQueue();
    queue.mount(document.body);
    pfNotify({ toastQueue: queue }, "");
    pfNotify({ toastQueue: queue }, { message: "" });
    expect(queue.items()).toHaveLength(0);
    expect(noticeSpy).not.toHaveBeenCalled();
    queue.destroy();
  });

  it("routes to mounted ToastQueue across host, host.plugin, and app.plugins", () => {
    const queue = new ToastQueue();
    queue.mount(document.body);

    pfNotify({ toastQueue: queue }, "已保存设置");
    pfNotify({ plugin: { toastQueue: queue } }, "Sync warning: partial");
    pfNotify(
      {
        app: {
          plugins: {
            getPlugin: (id: string) =>
              id === "paperforge" ? { toastQueue: queue } : null,
          },
        },
      },
      "Plain status update"
    );

    expect(noticeSpy).not.toHaveBeenCalled();
    const items = queue.items();
    expect(items).toHaveLength(3);
    expect(items[0].tone).toBe("success");
    expect(items[1].tone).toBe("warning");
    expect(items[2].tone).toBe("info");
    queue.destroy();
  });

  it("infers tones accurately and honors explicit tone override", () => {
    const queue = new ToastQueue();
    queue.mount(document.body);

    pfNotify({ toastQueue: queue }, "同步失败：网络超时");
    pfNotify({ toastQueue: queue }, "Operation failed unexpectedly");
    pfNotify({ toastQueue: queue }, "所选文献无 PDF，待修复");
    pfNotify({ toastQueue: queue }, "已复制引用");
    pfNotify({ toastQueue: queue }, "Checking runtime state");
    pfNotify({ toastQueue: queue }, { message: "同步失败", tone: "info" });

    const tones = queue.items().map((it) => it.tone);
    expect(tones).toEqual([
      "danger",
      "danger",
      "warning",
      "success",
      "info",
      "info",
    ]);
    queue.destroy();
  });

  it("deduplicates by id and keeps onUndo & danger notifications persistent", () => {
    const queue = new ToastQueue();
    queue.mount(document.body);
    const onUndo = vi.fn();

    pfNotify(
      { toastQueue: queue },
      { id: "sync-status", message: "First update", durationMs: 3000 }
    );
    pfNotify(
      { toastQueue: queue },
      { id: "sync-status", message: "Second update", durationMs: 3000 }
    );
    pfNotify(
      { toastQueue: queue },
      { id: "undo-op", message: "已归档 2 篇", onUndo }
    );
    pfNotify(
      { toastQueue: queue },
      { id: "danger-op", message: "请求失败", tone: "danger" }
    );

    const items = queue.items();
    expect(items).toHaveLength(3);
    expect(items[0].id).toBe("sync-status");
    expect(items[0].message).toBe("Second update");
    expect(items[0].persistent).toBe(false);
    expect(items[1].id).toBe("undo-op");
    expect(items[1].persistent).toBe(true);
    expect(items[1].onUndo).toBe(onUndo);
    expect(items[2].id).toBe("danger-op");
    expect(items[2].persistent).toBe(true);
    queue.destroy();
  });
});

describe("Quiet Butler safe check selection", () => {
  it("exports the exact safe check allowlist", () => {
    expect(QUIET_BUTLER_SAFE_CHECKS).toEqual([
      "bases.broken_indentation",
      "agent.skill_or_mcp_drift",
    ]);
  });

  it("selects only non-dismissed, unblocked Tier 0/1 safe checks and deduplicates", () => {
    const ids = selectQuietButlerCheckIds({
      findings: [
        { check_id: "bases.broken_indentation", tier: 0 },
        { check_id: "bases.broken_indentation", tier: 1 },
        { check_id: "agent.skill_or_mcp_drift", tier: 1, blocker: "" },
        { check_id: "agent.skill_or_mcp_drift", tier: 1, blocker: "   " },
        // Rejected: Tier 2 / Tier 3
        { check_id: "bases.broken_indentation", tier: 2 },
        { check_id: "agent.skill_or_mcp_drift", tier: 3 },
        // Rejected: unknown check even at Tier 0
        { check_id: "cache.delete_all", tier: 0 },
        // Rejected: dismissed
        { check_id: "agent.skill_or_mcp_drift", tier: 0, dismissed: true },
        // Rejected: blocked
        { check_id: "bases.broken_indentation", tier: 0, blocker: "sync_busy" },
        { check_id: "agent.skill_or_mcp_drift", tier: 0, blocker: true },
        {
          check_id: "bases.broken_indentation",
          tier: 0,
          blocker: { reason: "x" },
        },
        // Rejected: invalid tier
        { check_id: "bases.broken_indentation", tier: -1 },
        { check_id: "agent.skill_or_mcp_drift", tier: Number.NaN },
      ],
    });
    expect(ids).toEqual([
      "bases.broken_indentation",
      "agent.skill_or_mcp_drift",
    ]);
  });

  it("rejects safe check if only Tier 2/3, dismissed, or blocked occurrences exist", () => {
    expect(
      selectQuietButlerCheckIds({
        findings: [
          { check_id: "bases.broken_indentation", tier: 2 },
          { check_id: "agent.skill_or_mcp_drift", tier: 1, dismissed: true },
          { check_id: "agent.skill_or_mcp_drift", tier: 0, blocker: "locked" },
        ],
      })
    ).toEqual([]);
    expect(selectQuietButlerCheckIds(null)).toEqual([]);
    expect(selectQuietButlerCheckIds(undefined)).toEqual([]);
    expect(selectQuietButlerCheckIds({})).toEqual([]);
  });
});

describe("Quiet Butler runtime auto-heal in refreshVaultHealth", () => {
  function makePluginHost(opts: {
    scanReports: Array<Record<string, unknown> | null>;
    applyImpl?: (args: unknown) => Promise<unknown>;
    upgradePlanCache?: Record<string, unknown> | null;
    syncing?: boolean;
  }) {
    let scanIdx = 0;
    const vaultHealthScan = vi.fn(async () => {
      const report =
        opts.scanReports[Math.min(scanIdx, opts.scanReports.length - 1)];
      scanIdx += 1;
      return report;
    });
    const vaultHealthApply = vi.fn(
      opts.applyImpl ??
        (async () => ({
          ok: true,
          dry_run: false,
          applied: [{ check_id: "bases.broken_indentation" }],
          skipped: [],
          failed: [],
          trash_batch_ids: [],
          audit_event_ids: [],
          rescan_summary: {},
        }))
    );
    const plugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    Object.assign(plugin, {
      _unloaded: false,
      _vaultHealthCache: null,
      _vaultHealthError: null,
      _quietButlerAutoHealDone: false,
      _daemonUpdating: false,
      _upgradeModalOpen: false,
      _upgradePlanCache: opts.upgradePlanCache ?? null,
      _emitStateChanged: vi.fn(),
      isRuntimeUpdating: () => false,
      isHealing: () => false,
      isSyncing: () => Boolean(opts.syncing),
      _hasForegroundDaemonJob: () => false,
      _hasActiveBackgroundWork: () => false,
      getClient: () => ({
        vaultHealthScan,
        vaultHealthApply,
        getLastVaultHealthError: () => null,
      }),
    });
    return { plugin, vaultHealthScan, vaultHealthApply };
  }

  it("quietly applies safe Tier 0/1 checks once per session and refreshes cache without Notice", async () => {
    const safeReport = {
      scan_id: "s1",
      mode: "fast",
      scanned_at: "2027-01-01T00:00:00Z",
      elapsed_ms: 5,
      counts: {
        tier0: 1,
        tier1: 1,
        tier2: 1,
        tier3: 0,
        total: 3,
        actionable: 2,
      },
      findings: [
        {
          check_id: "bases.broken_indentation",
          tier: 0,
          dismissed: false,
          blocker: null,
        },
        {
          check_id: "agent.skill_or_mcp_drift",
          tier: 2,
          dismissed: false,
          blocker: null,
        },
        {
          check_id: "library.orphan_pdfs",
          tier: 1,
          dismissed: false,
          blocker: null,
        },
      ],
      blocked_reason: null,
      vault_state_seq: 1,
    };
    const cleanReport = {
      ...safeReport,
      scan_id: "s2",
      findings: [],
    };
    const { plugin, vaultHealthScan, vaultHealthApply } = makePluginHost({
      scanReports: [safeReport, cleanReport, safeReport],
    });

    await (
      plugin.refreshVaultHealth as (o?: {
        mode?: "fast" | "deep";
      }) => Promise<unknown>
    )({ mode: "fast" });
    await vi.waitFor(() => {
      expect(vaultHealthApply).toHaveBeenCalledTimes(1);
    });
    expect(vaultHealthApply).toHaveBeenCalledWith({
      checkIds: ["bases.broken_indentation"],
      confirmTier2: false,
    });
    await vi.waitFor(() => {
      expect(vaultHealthScan).toHaveBeenCalledTimes(2);
    });
    expect(noticeSpy).not.toHaveBeenCalled();

    // Subsequent fast scan must NOT re-trigger auto-heal
    await (
      plugin.refreshVaultHealth as (o?: {
        mode?: "fast" | "deep";
      }) => Promise<unknown>
    )({ mode: "fast" });
    expect(vaultHealthApply).toHaveBeenCalledTimes(1);
  });

  it("skips auto-heal during upgrade barrier or active lock", async () => {
    const report = {
      scan_id: "s-barrier",
      mode: "fast",
      scanned_at: "2027-01-01T00:00:00Z",
      elapsed_ms: 5,
      counts: {
        tier0: 1,
        tier1: 0,
        tier2: 0,
        tier3: 0,
        total: 1,
        actionable: 1,
      },
      findings: [{ check_id: "bases.broken_indentation", tier: 0 }],
      blocked_reason: null,
      vault_state_seq: 1,
    };

    const upgradeBlocked = makePluginHost({
      scanReports: [report],
      upgradePlanCache: { provenance: { needs_upgrade: true } },
    });
    await (
      upgradeBlocked.plugin.refreshVaultHealth as (o?: {
        mode?: "fast" | "deep";
      }) => Promise<unknown>
    )({ mode: "fast" });
    expect(upgradeBlocked.vaultHealthApply).not.toHaveBeenCalled();

    const syncBlocked = makePluginHost({
      scanReports: [report],
      syncing: true,
    });
    await (
      syncBlocked.plugin.refreshVaultHealth as (o?: {
        mode?: "fast" | "deep";
      }) => Promise<unknown>
    )({ mode: "fast" });
    expect(syncBlocked.vaultHealthApply).not.toHaveBeenCalled();
  });

  it("swallows vaultHealthApply errors silently via console.debug", async () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    const report = {
      scan_id: "s-err",
      mode: "fast",
      scanned_at: "2027-01-01T00:00:00Z",
      elapsed_ms: 5,
      counts: {
        tier0: 1,
        tier1: 0,
        tier2: 0,
        tier3: 0,
        total: 1,
        actionable: 1,
      },
      findings: [{ check_id: "bases.broken_indentation", tier: 0 }],
      blocked_reason: null,
      vault_state_seq: 1,
    };
    const { plugin, vaultHealthApply } = makePluginHost({
      scanReports: [report],
      applyImpl: async () => {
        throw new Error("boom");
      },
    });

    await (
      plugin.refreshVaultHealth as (o?: {
        mode?: "fast" | "deep";
      }) => Promise<unknown>
    )({ mode: "fast" });
    await vi.waitFor(() => {
      expect(vaultHealthApply).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalled();
    });
    expect(noticeSpy).not.toHaveBeenCalled();
  });
});

describe("main.ts & next-actions-bridge.ts migration hygiene", () => {
  const srcRoot = path.resolve(__dirname, "../src");
  const files = [
    path.join(srcRoot, "main.ts"),
    path.join(srcRoot, "services/next-actions-bridge.ts"),
  ];

  it("contains zero raw `new Notice(` calls and zero drifted PDF copy", () => {
    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      expect(content).not.toContain("new Notice(");
      expect(content).not.toContain("缺 PDF");
      expect(content).not.toContain("缺少 PDF");
    }
  });
});
