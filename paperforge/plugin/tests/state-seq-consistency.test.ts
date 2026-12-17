// @vitest-environment jsdom
/**
 * STATE-005/006/014: .state-seq.json is a final-consistency invalidation
 * signal, not a lossy event channel. The sequence is only confirmed after a
 * snapshot applies; failures, missed watch events and focus all reconcile.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  class SuggestModal extends Modal {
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

import PaperForgePlugin from "../src/main";
import { setPathConfigSource } from "../src/services/runtime-paths";

const plugins: any[] = [];
const tmpDirs: string[] = [];
let warnSpy: any;

function makeSnapshot(seq: number, marker = "row") {
  return {
    seq,
    updated_at: "2026-01-01T00:00:00Z",
    rows: { [marker]: { paper_id: marker } },
  };
}

function createPlugin(getSnap: any) {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), "pf-state-seq-"));
  tmpDirs.push(tmpVault);
  const indexesDir = path.join(tmpVault, ".paperforge", "indexes");
  fs.mkdirSync(indexesDir, { recursive: true });
  setPathConfigSource({
    system_dir: ".paperforge",
    resources_dir: "",
    literature_dir: "",
    base_dir: "",
    _warning: null,
  });
  const client = {
    getBaseTableSnapshot: vi.fn(getSnap),
    invalidateCache: vi.fn(),
  };
  const plugin: any = Object.create(PaperForgePlugin.prototype);
  plugin._unloaded = false;
  plugin._lastStateSeq = -1;
  plugin._pendingStateSeq = null;
  plugin._stateSeqFile = null;
  plugin._stateSeqTimer = null;
  plugin._stateSeqReconcileTimer = null;
  plugin._stateSeqFocusTarget = null;
  plugin._stateSeqFocusHandler = null;
  plugin._stateSeqRetryAttempt = 0;
  plugin._baseReadId = 0;
  plugin._baseAppliedReadId = 0;
  plugin._baseSnapshotCache = null;
  plugin._stateSeqWatcher = null;
  plugin._snapshotRefreshInFlight = null;
  plugin._snapshotRefreshQueued = false;
  plugin._snapshotRefreshQueuedKeys = [];
  plugin._snapshotRefreshQueuedPromise = null;
  plugin._snapshotRefreshQueuedResolve = null;
  plugin._lastBackgroundError = null;
  plugin._daemonJobs = new Map();
  plugin._ocrRunning = false;
  plugin._autoSyncRunning = false;
  plugin._settingTab = null;
  plugin._statusBarEl = null;
  plugin._client = client;
  plugin.app = {
    vault: { adapter: { basePath: tmpVault } },
    workspace: { trigger: vi.fn() },
  };
  const emitted: any[] = [];
  plugin._emitStateChanged = vi.fn(() => {
    emitted.push(plugin._baseSnapshotCache);
  });
  plugins.push(plugin);
  return {
    plugin,
    client,
    tmpVault,
    indexesDir,
    seqFile: path.join(indexesDir, ".state-seq.json"),
    emitted,
  };
}

function closeWatcher(plugin: any): void {
  try {
    plugin._stateSeqWatcher?.close?.();
  } catch {
    // already closed
  }
  plugin._stateSeqWatcher = null;
}

function warnScopes(): string[] {
  return warnSpy.mock.calls.map((call: any[]) => call[1]?.scope);
}

async function flush(): Promise {
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
}

describe("state-seq final consistency", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    for (const plugin of plugins) {
      try {
        plugin._stopStateSeqWatcher?.();
      } catch {
        // test cleanup only
      }
    }
    plugins.length = 0;
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs.length = 0;
    setPathConfigSource(null);
    vi.useRealTimers();
    warnSpy?.mockRestore?.();
    vi.clearAllMocks();
  });

  it("retries consecutive parse and invalid-seq failures with backoff and converges on a valid seq", async () => {
    const snap = makeSnapshot(5);
    const { plugin, client, tmpVault, seqFile } = createPlugin(
      async () => snap
    );
    fs.writeFileSync(seqFile, "{not json");
    plugin._startStateSeqWatcher(tmpVault);
    closeWatcher(plugin);

    await vi.advanceTimersByTimeAsync(150);
    expect(client.getBaseTableSnapshot).not.toHaveBeenCalled();

    fs.writeFileSync(seqFile, '{"seq":"nope"}');
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getBaseTableSnapshot).not.toHaveBeenCalled();
    expect(plugin._lastStateSeq).toBe(-1);

    fs.writeFileSync(seqFile, '{"seq":5}');
    await vi.advanceTimersByTimeAsync(200);

    expect(client.getBaseTableSnapshot.mock.calls.length).toBeGreaterThan(0);
    expect(plugin._lastStateSeq).toBe(5);
    expect(plugin._pendingStateSeq).toBeNull();
    expect(plugin._baseSnapshotCache).toBe(snap);
    expect(warnScopes()).toContain("state-seq.read");
  });

  it("falls back to a snapshot refresh after bounded invalid-seq retries instead of stalling", async () => {
    const snap = makeSnapshot(7);
    const { plugin, client, tmpVault, seqFile } = createPlugin(
      async () => snap
    );
    fs.writeFileSync(seqFile, '{"seq":"bad"}');
    plugin._startStateSeqWatcher(tmpVault);
    closeWatcher(plugin);

    await vi.advanceTimersByTimeAsync(4000);

    expect(client.getBaseTableSnapshot.mock.calls.length).toBeGreaterThan(0);
    expect(plugin._lastStateSeq).toBe(7);
    expect(warnScopes()).toContain("state-seq.read");
  });

  it("retains the pending seq when the snapshot fails and only confirms after a successful retry", async () => {
    let calls = 0;
    const { plugin, client, seqFile, emitted } = createPlugin(async () => {
      calls += 1;
      if (calls === 1) throw new Error("daemon down");
      return makeSnapshot(3);
    });
    fs.writeFileSync(seqFile, '{"seq":3}');
    plugin._stateSeqFile = seqFile;

    plugin._attemptStateSeqRead(0);
    await flush();

    expect(plugin._pendingStateSeq).toBe(3);
    expect(plugin._lastStateSeq).toBe(-1);
    expect(emitted).toHaveLength(0);
    expect(warnScopes()).toContain("refreshBaseSnapshot");

    await vi.advanceTimersByTimeAsync(100);

    expect(plugin._lastStateSeq).toBe(3);
    expect(plugin._pendingStateSeq).toBeNull();
    expect(emitted).toHaveLength(1);
    expect(client.getBaseTableSnapshot.mock.calls.length).toBe(2);
  });

  it("retains pending when the applied snapshot lags the observed seq, then reconciles", async () => {
    let current = 2;
    const { plugin, seqFile, emitted } = createPlugin(async () =>
      makeSnapshot(current)
    );
    fs.writeFileSync(seqFile, '{"seq":5}');
    plugin._stateSeqFile = seqFile;

    plugin._attemptStateSeqRead(0);
    await flush();

    expect(plugin._lastStateSeq).toBe(2);
    expect(plugin._pendingStateSeq).toBe(5);
    expect(emitted).toHaveLength(1);

    current = 5;
    await vi.advanceTimersByTimeAsync(100);

    expect(plugin._lastStateSeq).toBe(5);
    expect(plugin._pendingStateSeq).toBeNull();
    expect(emitted).toHaveLength(2);
  });

  it("converges after a missed watch event via periodic reconcile and via window focus", async () => {
    let current = 1;
    const { plugin, tmpVault, seqFile } = createPlugin(async () =>
      makeSnapshot(current)
    );
    fs.writeFileSync(seqFile, '{"seq":1}');
    plugin._startStateSeqWatcher(tmpVault);
    await vi.advanceTimersByTimeAsync(150);
    expect(plugin._lastStateSeq).toBe(1);

    closeWatcher(plugin);

    current = 9;
    fs.writeFileSync(seqFile, '{"seq":9}');
    await vi.advanceTimersByTimeAsync(15000);
    expect(plugin._lastStateSeq).toBe(9);
    expect(plugin._pendingStateSeq).toBeNull();

    current = 10;
    fs.writeFileSync(seqFile, '{"seq":10}');
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(plugin._lastStateSeq).toBe(10);
    expect(plugin._pendingStateSeq).toBeNull();
  });

  it("serializes concurrent refreshes so the older snapshot cannot overwrite the newer applied one", async () => {
    const deferreds: any[] = [];
    const { plugin, client, emitted } = createPlugin(() => {
      const pending: any = Promise.withResolvers();
      deferreds.push(pending);
      return pending.promise;
    });

    const first = plugin.refreshBaseSnapshot();
    const second = plugin.refreshBaseSnapshot();
    expect(client.getBaseTableSnapshot.mock.calls.length).toBe(1);

    const older = makeSnapshot(1, "old");
    deferreds[0].resolve(older);
    await flush();
    expect(deferreds.length).toBe(2);

    const newer = makeSnapshot(2, "new");
    deferreds[1].resolve(newer);
    await first;
    await second;

    expect(plugin._baseSnapshotCache).toBe(newer);
    expect(plugin._lastStateSeq).toBe(2);
    expect(emitted.filter((snap: any) => snap === newer)).toHaveLength(1);
    expect(emitted.filter((snap: any) => snap === older)).toHaveLength(1);
  });

  it("readId guard discards an older snapshot that resolves after a newer one", async () => {
    const deferreds: any[] = [];
    const { plugin, emitted } = createPlugin(() => {
      const pending: any = Promise.withResolvers();
      deferreds.push(pending);
      return pending.promise;
    });

    const olderRun = plugin._runRefreshBaseSnapshot([]);
    const newerRun = plugin._runRefreshBaseSnapshot([]);

    const newer = makeSnapshot(2, "new");
    deferreds[1].resolve(newer);
    await newerRun;
    expect(plugin._baseSnapshotCache).toBe(newer);
    expect(emitted).toHaveLength(1);

    const older = makeSnapshot(1, "old");
    deferreds[0].resolve(older);
    const olderResult = await olderRun;

    expect(olderResult).toBe(newer);
    expect(plugin._baseSnapshotCache).toBe(newer);
    expect(plugin._lastStateSeq).toBe(2);
    expect(emitted).toHaveLength(1);
  });

  it("does not confirm pending when the snapshot response has no valid seq", async () => {
    let calls = 0;
    const { plugin, seqFile } = createPlugin(async () => {
      calls += 1;
      if (calls === 1) return { updated_at: "", rows: { a: {} } };
      return makeSnapshot(6);
    });
    fs.writeFileSync(seqFile, '{"seq":6}');
    plugin._stateSeqFile = seqFile;

    plugin._attemptStateSeqRead(0);
    await flush();

    expect(plugin._lastStateSeq).toBe(-1);
    expect(plugin._pendingStateSeq).toBe(6);
    expect(plugin._baseSnapshotCache).toEqual({
      updated_at: "",
      rows: { a: {} },
    });
    expect(warnScopes()).toContain("state-seq.missing-snapshot-seq");

    await vi.advanceTimersByTimeAsync(100);
    expect(plugin._lastStateSeq).toBe(6);
    expect(plugin._pendingStateSeq).toBeNull();
  });

  it("rejects a newer request that returns an older snapshot seq instead of overwriting applied data", async () => {
    let current = makeSnapshot(5, "new");
    const { plugin, emitted } = createPlugin(async () => current);
    const first = await plugin.refreshBaseSnapshot();
    expect(first).toBe(current);
    expect(plugin._lastStateSeq).toBe(5);
    expect(emitted).toHaveLength(1);

    current = makeSnapshot(3, "stale");
    const stale = await plugin._runRefreshBaseSnapshot([]);
    expect(stale).toBe(first);
    expect(plugin._baseSnapshotCache).toBe(first);
    expect(plugin._lastStateSeq).toBe(5);
    expect(emitted).toHaveLength(1);
    expect(warnScopes()).toContain("state-seq.stale-snapshot");
  });

  it("allows a legitimate sequence reset observed through the state-seq file", async () => {
    let current = makeSnapshot(5, "before");
    const { plugin, seqFile } = createPlugin(async () => current);
    plugin._lastStateSeq = 5;
    plugin._baseSnapshotCache = current as never;
    plugin._pendingStateSeq = null;
    current = makeSnapshot(0, "reset");
    fs.writeFileSync(seqFile, '{"seq":0}');
    plugin._stateSeqFile = seqFile;

    plugin._attemptStateSeqRead(0);
    await flush();

    expect(plugin._lastStateSeq).toBe(0);
    expect(plugin._pendingStateSeq).toBeNull();
    expect(plugin._baseSnapshotCache).toBe(current);
  });

  it("keeps a known pending seq after read retries are exhausted when snapshot cannot catch up", async () => {
    const { plugin, seqFile } = createPlugin(async () =>
      makeSnapshot(4, "lag")
    );
    plugin._pendingStateSeq = 9;
    plugin._lastStateSeq = -1;
    fs.writeFileSync(seqFile, "{broken");
    plugin._stateSeqFile = seqFile;

    plugin._attemptStateSeqRead(5);
    await flush();

    expect(plugin._pendingStateSeq).toBe(9);
    expect(plugin._lastStateSeq).toBe(4);
    expect(warnScopes()).toContain("state-seq.read-exhausted");
  });

  it("passes state-seq changed_keys and snapshot row diffs to scoped state events", async () => {
    const rowA = { zotero_key: "A", title: "A", main_note_path: "A.md" };
    const rowB = { zotero_key: "B", title: "B", main_note_path: "B.md" };
    let current: {
      seq: number;
      updated_at: string;
      rows: Record<string, unknown>;
    } = { seq: 1, updated_at: "t1", rows: { A: rowA } };
    const { plugin, seqFile } = createPlugin(async () => current);
    const emit = vi.fn();
    plugin._emitStateChanged = emit;

    await plugin.refreshBaseSnapshot();
    emit.mockClear();

    current = { seq: 2, updated_at: "t2", rows: { A: rowA, B: rowB } };
    fs.writeFileSync(seqFile, JSON.stringify({ seq: 2, changed_keys: ["A"] }));
    plugin._stateSeqFile = seqFile;
    plugin._attemptStateSeqRead(0);
    await flush();
    expect(emit).toHaveBeenCalledWith(expect.arrayContaining(["A", "B"]), true);

    emit.mockClear();
    current = { seq: 3, updated_at: "t3", rows: { A: rowA, B: rowB } };
    fs.writeFileSync(seqFile, JSON.stringify({ seq: 3, changed_keys: [] }));
    plugin._attemptStateSeqRead(0);
    await flush();
    expect(emit).toHaveBeenCalledWith([], false);
  });

  it("logs refresh failures via console.warn instead of swallowing them silently", async () => {
    const { plugin } = createPlugin(async () => {
      throw new Error("boom");
    });

    const result = await plugin.refreshBaseSnapshot();

    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("refreshBaseSnapshot"),
      expect.objectContaining({ scope: "refreshBaseSnapshot", message: "boom" })
    );
    expect(plugin.getLastBackgroundError()).toMatchObject({
      scope: "refreshBaseSnapshot",
      message: "boom",
    });

    warnSpy.mockClear();
    plugin.refreshBaseSnapshot = vi.fn(async () => {
      throw new Error("mock fail");
    });
    await plugin._refreshBaseSnapshotLogged([], "test.scope");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("test.scope"),
      expect.objectContaining({ scope: "test.scope", message: "mock fail" })
    );
  });

  it("stop clears the debounce timer, reconcile interval, watcher and focus listener", async () => {
    const { plugin, client, tmpVault, seqFile } = createPlugin(async () =>
      makeSnapshot(1)
    );
    fs.writeFileSync(seqFile, '{"seq":1}');
    plugin._startStateSeqWatcher(tmpVault);
    expect(plugin._stateSeqReconcileTimer).not.toBeNull();
    expect(plugin._stateSeqFocusHandler).not.toBeNull();

    plugin._stopStateSeqWatcher();

    expect(plugin._stateSeqTimer).toBeNull();
    expect(plugin._stateSeqReconcileTimer).toBeNull();
    expect(plugin._stateSeqWatcher).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    fs.writeFileSync(seqFile, '{"seq":2}');
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(client.getBaseTableSnapshot).not.toHaveBeenCalled();
  });
});
