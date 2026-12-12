import { beforeEach, describe, expect, it, vi } from "vitest";
const notice = vi.hoisted(() => vi.fn());
vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<typeof import("obsidian")>()),
  Notice: class {
    constructor(message: string) {
      notice(message);
    }
  },
}));
import PaperForgePlugin, { type ActiveBackgroundTask } from "../src/main";
import { setLanguage, t } from "../src/i18n";

interface FakeJob {
  job_id: string;
  kind: string;
  status: string;
  current: number;
  total: number;
  phase: string;
  item_id: string;
  started_at: number;
}

function makeJob(over: Partial<FakeJob> & { job_id: string }): FakeJob {
  return {
    kind: "index.run",
    status: "running",
    current: 0,
    total: 0,
    phase: "",
    item_id: "",
    started_at: 0,
    ...over,
  };
}

interface IndexActivityHost {
  _client: { isOperationActive(): boolean };
  getClient(): { isOperationActive(): boolean };
  _daemonJobs: Map<string, FakeJob>;
  _daemonUpdating: boolean;
  _autoSyncRunning: boolean;
  _syncStartedAt: null;
  _ocrRunning: boolean;
  _indexRunLocal: boolean;
  _indexStageByJob: Map<
    string,
    {
      phase: string;
      current: number;
      total: number;
      waitingForProgress: boolean;
    }
  >;
  _ocrProgress: { current: number; total: number; key: string };
  _embedProgress: { current: number; total: number; key: string };
  app: { vault: { getConfig(): string } };
  settings: { language: string };
}

function makeHost(opts: {
  jobs?: FakeJob[];
  ocrRunning?: boolean;
  indexRunLocal?: boolean;
  opActive?: boolean;
}): IndexActivityHost {
  const clientMock = { isOperationActive: () => Boolean(opts.opActive) };
  return {
    _client: clientMock,
    getClient: () => clientMock,
    _daemonJobs: new Map((opts.jobs ?? []).map((j) => [j.job_id, j])),
    _daemonUpdating: false,
    _autoSyncRunning: false,
    _syncStartedAt: null,
    _ocrRunning: Boolean(opts.ocrRunning),
    _indexRunLocal: Boolean(opts.indexRunLocal),
    _indexStageByJob: new Map(),
    _ocrProgress: { current: 0, total: 1, key: "" },
    _embedProgress: { current: 0, total: 0, key: "" },
    app: { vault: { getConfig: () => "en" } },
    settings: { language: "en" },
  };
}

function tasksOf(host: IndexActivityHost) {
  return PaperForgePlugin.prototype.getActiveBackgroundTasks.call(
    host as never
  );
}

describe("daemon index.run activity projection", () => {
  beforeEach(() => {
    setLanguage("en");
  });

  it("keeps per-paper OCR progress through result events and the 50-paper boundary", async () => {
    const keys = Array.from({ length: 51 }, (_, index) => `P${index + 1}`);
    const observed: ActiveBackgroundTask[] = [];
    const host = {
      ...makeHost({}),
      _ocrAutoUpgradeInFlight: false,
      _recordDaemonNotice: () => undefined,
      _scheduleThrottledSettingsRefresh: () => undefined,
      getActiveBackgroundTasks: () => [],
      getClient: () => ({
        isOperationActive: () => false,
        daemonOcrUpgrades: async () => ({
          derived_only_count: keys.length,
          derived_only_keys: keys,
          target_engine_version: "test",
        }),
        runAction: async (
          req: { scope: { keys: string[] } },
          opts: {
            onEvent: (ev: {
              event: string;
              current?: number;
              item_id?: string;
            }) => void;
          }
        ) => {
          const batch = req.scope.keys;
          for (const [i, key] of batch.entries()) {
            opts.onEvent({ event: "progress", current: i + 1, item_id: key });
            opts.onEvent({ event: "item_result", item_id: key });
            observed.push(tasksOf(host)[0]);
          }
          return { ok: true, payload: { data: { rebuilt: batch } } };
        },
      }),
    };
    await PaperForgePlugin.prototype.checkAndMaybeAutoUpgradeOcr.call(
      host as never
    );
    expect(observed).toMatchObject(
      keys.map((_, i) => ({
        kind: "ocr",
        label: t("activity_ocr_local_upgrade"),
        current: i + 1,
        total: 51,
      }))
    );
  });
  it("keeps model download and local repair out of sync and unrelated streams out of OCR", () => {
    const host = makeHost({
      jobs: [
        makeJob({ job_id: "m", kind: "embed.model_install" }),
        makeJob({ job_id: "o", kind: "ocr.rebuild_structure" }),
      ],
    });
    expect(tasksOf(host)).toMatchObject([
      { kind: "embed", label: t("activity_model_install"), pausable: false },
      { kind: "ocr", label: t("activity_ocr_local_upgrade") },
    ]);
    const streaming = makeHost({ opActive: true });
    Object.assign(streaming.getClient(), {
      activeOperationId: "action.embed.build",
    });
    expect(tasksOf(streaming).map((t) => t.kind)).toEqual(["embed"]);
    Object.assign(streaming.getClient(), {
      activeOperationId: "action.sync.run",
    });
    expect(tasksOf(streaming)).toEqual([]);
  });

  it("does not discard a running task when the daemon refuses pause", async () => {
    const host = makeHost({ jobs: [makeJob({ job_id: "m", kind: "embed" })] });
    Object.assign(host.getClient(), {
      pauseAutoEmbed: async () => ({ paused: false, cancelled: 0 }),
    });
    await PaperForgePlugin.prototype.pauseEmbedBuild.call(host as never);
    expect(notice).toHaveBeenCalledWith(t("activity_pause_failed"));
    expect(tasksOf(host)).toMatchObject([{ kind: "embed", jobId: "m" }]);
  });

  it("maps a daemon index.run to one index activity, never sync", () => {
    const tasks = tasksOf(
      makeHost({
        jobs: [
          makeJob({
            job_id: "j1",
            current: 2,
            total: 4,
            phase: "ocr",
            item_id: "K1",
          }),
        ],
      })
    );
    expect(tasks).toHaveLength(1);
    const task = tasks[0];
    expect(task.kind).toBe("index");
    expect(task.label).toBe(t("index_status_indexing"));
    expect(task.phase).toBe(t("activity_ocr"));
    expect(task.current).toBe(2);
    expect(task.total).toBe(4);
    expect(task.key).toBe("K1");
    expect(task.jobId).toBe("j1");
    expect(tasks.some((x) => x.kind === "sync")).toBe(false);
  });

  it("labels queued/starting, OCR, memory, embedding, and settlement stages", () => {
    const cases: Array<[string, string]> = [
      ["", t("index_status_indexing")],
      ["queued", t("index_status_indexing")],
      ["starting", t("index_status_indexing")],
      ["ocr", t("activity_ocr")],
      ["derived_rebuild", t("ocr_activity_rebuild")],
      ["memory", t("action_memory_build")],
      ["embedding", t("activity_embed")],
      ["settlement", t("index_status_indexing")],
    ];
    for (const [phase, expected] of cases) {
      const tasks = tasksOf(
        makeHost({ jobs: [makeJob({ job_id: "j1", phase })] })
      );
      expect(tasks).toHaveLength(1);
      expect(tasks[0].phase).toBe(expected);
    }
  });

  it("omits stale counts at phase transition until the new stage reports", () => {
    const job = makeJob({ job_id: "j1", phase: "ocr", current: 2, total: 4 });
    const host = makeHost({ jobs: [job] });
    expect(tasksOf(host)[0]).toMatchObject({ current: 2, total: 4 });
    // Phase event carries no counts: daemon snapshot still holds OCR's 2/4.
    job.phase = "memory";
    expect(tasksOf(host)[0]).toMatchObject({
      current: undefined,
      total: undefined,
    });
    expect(tasksOf(host)[0]).toMatchObject({
      current: undefined,
      total: undefined,
    });
    // New stage reports its own denominator: show it again.
    job.current = 1;
    job.total = 8;
    expect(tasksOf(host)[0]).toMatchObject({ current: 1, total: 8 });
  });

  it("suppresses the renderer-local fallback for the daemon-claimed index run", () => {
    const tasks = tasksOf(
      makeHost({
        jobs: [
          makeJob({ job_id: "j1", phase: "memory", current: 1, total: 3 }),
        ],
        ocrRunning: true,
        indexRunLocal: true,
        opActive: true,
      })
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0].kind).toBe("index");
  });

  it("keeps the local OCR fallback for true OCR runs and when the daemon is absent", () => {
    const absent = tasksOf(makeHost({ ocrRunning: true, indexRunLocal: true }));
    expect(absent).toHaveLength(1);
    expect(absent[0].kind).toBe("index");

    const trueOcr = tasksOf(
      makeHost({
        jobs: [makeJob({ job_id: "j1", phase: "ocr", current: 1, total: 2 })],
        ocrRunning: true,
        indexRunLocal: false,
        opActive: true,
      })
    );
    expect(trueOcr.map((x) => x.kind).sort()).toEqual(["index", "ocr"]);
  });

  it("keeps true daemon OCR/sync jobs alongside the index activity", () => {
    const tasks = tasksOf(
      makeHost({
        jobs: [
          makeJob({ job_id: "j1", phase: "embedding", current: 5, total: 9 }),
          makeJob({
            job_id: "j2",
            kind: "ocr",
            phase: "",
            current: 1,
            total: 2,
          }),
          makeJob({
            job_id: "j3",
            kind: "sync",
            phase: "starting",
            current: 0,
            total: 5,
          }),
        ],
      })
    );
    expect(tasks.map((x) => x.kind).sort()).toEqual(["index", "ocr", "sync"]);
  });

  it("does not auto-rebuild when the Rust plan is incomplete", async () => {
    const runAction = vi.fn(async () => ({
      ok: true,
      payload: { data: { rebuilt: ["K1"] } },
    }));
    const host = {
      ...makeHost({}),
      _ocrAutoUpgradeInFlight: false,
      _ocrAutoUpgradePausedByUser: false,
      _recordDaemonNotice: () => undefined,
      _scheduleThrottledSettingsRefresh: () => undefined,
      getActiveBackgroundTasks: () => [],
      getClient: () => ({
        isOperationActive: () => false,
        daemonOcrUpgrades: async () => ({
          plan_complete: false,
          derived_only_count: 1,
          derived_only_keys: ["K1"],
          target_engine_version: "test",
        }),
        runAction,
      }),
    };
    await PaperForgePlugin.prototype.checkAndMaybeAutoUpgradeOcr.call(
      host as never
    );
    expect(runAction).not.toHaveBeenCalled();
  });

  it("does not count an ok result without a rebuilt list as success", async () => {
    const notices: [string, string, string][] = [];
    const host = {
      ...makeHost({}),
      _ocrAutoUpgradeInFlight: false,
      _ocrAutoUpgradePausedByUser: false,
      _recordDaemonNotice: (id: string, level: string, message: string) => {
        notices.push([id, level, message]);
      },
      _scheduleThrottledSettingsRefresh: () => undefined,
      getActiveBackgroundTasks: () => [],
      getClient: () => ({
        isOperationActive: () => false,
        daemonOcrUpgrades: async () => ({
          plan_complete: true,
          derived_only_count: 2,
          derived_only_keys: ["K1", "K2"],
          target_engine_version: "test",
        }),
        runAction: async () => ({ ok: true, payload: {} }),
      }),
    };
    await PaperForgePlugin.prototype.checkAndMaybeAutoUpgradeOcr.call(
      host as never
    );
    expect(notices).toHaveLength(1);
    expect(notices[0][1]).toBe("warning");
    expect(notices[0][2]).toContain("0/2");
  });

  it("manual repair runs only the exact plan list and never claims success without rebuilt keys", async () => {
    const notices: [string, string, string][] = [];
    const scopes: unknown[] = [];
    const host = {
      ...makeHost({}),
      _unloaded: false,
      _settingTab: null,
      _ocrAutoUpgradeInFlight: false,
      _ocrAutoUpgradePausedByUser: false,
      _scheduleThrottledSettingsRefresh: () => undefined,
      getActiveBackgroundTasks: () => [],
      _recordDaemonNotice: (id: string, level: string, message: string) => {
        notices.push([id, level, message]);
      },
      checkAndMaybeAutoUpgradeOcr(opts: unknown) {
        return PaperForgePlugin.prototype.checkAndMaybeAutoUpgradeOcr.call(
          host as never,
          opts as never
        );
      },
      getClient: () => ({
        isOperationActive: () => false,
        activeOperationId: null,
        daemonOcrUpgrades: async () => ({
          plan_complete: true,
          target_engine_version: "test",
          derived_only_count: 1,
          derived_only_keys: ["K1"],
        }),
        runAction: async (req: { scope: unknown }) => {
          scopes.push(req.scope);
          return { ok: true, payload: { data: { rebuilt: ["K9"] } } };
        },
      }),
    };
    await PaperForgePlugin.prototype.triggerLocalOcrRepair.call(host as never);
    expect(scopes).toEqual([{ kind: "papers", keys: ["K1"] }]);
    expect(notices).toHaveLength(1);
    expect(notices[0][1]).toBe("warning");
    expect(notices[0][2]).toContain("0/1");
    expect(notices.some((n) => n[2].includes("repaired (zero OCR cost)"))).toBe(
      false
    );
  });

  it("manual repair without the upgrades interface prompts re-detect and runs nothing", async () => {
    const notices: [string, string, string][] = [];
    const runAction = vi.fn(async () => ({ ok: true, payload: {} }));
    const host = {
      _unloaded: false,
      _settingTab: null,
      _recordDaemonNotice: (id: string, level: string, message: string) => {
        notices.push([id, level, message]);
      },
      getClient: () => ({
        isOperationActive: () => false,
        activeOperationId: null,
        runAction,
      }),
    };
    await PaperForgePlugin.prototype.triggerLocalOcrRepair.call(host as never);
    expect(runAction).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1);
    expect(notices[0][1]).toBe("warning");
    expect(notices[0][2]).toContain("Re-detect, then retry.");
  });

  it("refuses to cancel a daemon OCR job this instance does not track", async () => {
    notice.mockClear();
    const daemonCancelJob = vi.fn(async () => ({ ok: true }));
    const host = {
      _daemonJobs: new Map(),
      _ocrAutoUpgradeInFlight: false,
      pauseAutoOcrUpgrade: () => undefined,
      _cancelOwnedLocalStream(task: unknown) {
        return PaperForgePlugin.prototype._cancelOwnedLocalStream.call(
          host as never,
          task as never
        );
      },
      getClient: () => ({
        daemonCancelJob,
        isOperationActive: () => false,
        activeOperationId: null,
        cancelActiveOperation: vi.fn(),
      }),
    };
    const ok = await PaperForgePlugin.prototype._cancelOcrBackgroundTask.call(
      host as never,
      { kind: "ocr", label: "Parsing", jobId: "ghost" }
    );
    expect(ok).toBe(false);
    expect(daemonCancelJob).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(t("activity_pause_failed"));
  });

  it("surfaces a daemon cancel refusal instead of claiming success", async () => {
    notice.mockClear();
    const daemonCancelJob = vi.fn(async () => ({
      ok: false,
      reason: "not_found",
    }));
    const host = {
      _daemonJobs: new Map([["j9", makeJob({ job_id: "j9", kind: "ocr" })]]),
      _ocrAutoUpgradeInFlight: false,
      pauseAutoOcrUpgrade: () => undefined,
      getClient: () => ({
        daemonCancelJob,
        isOperationActive: () => false,
        activeOperationId: null,
        cancelActiveOperation: vi.fn(),
      }),
    };
    const ok = await PaperForgePlugin.prototype._cancelOcrBackgroundTask.call(
      host as never,
      { kind: "ocr", label: "Parsing", jobId: "j9" }
    );
    expect(ok).toBe(false);
    expect(daemonCancelJob).toHaveBeenCalledWith("j9");
    expect(notice).toHaveBeenCalledWith(t("activity_pause_failed"));
    expect(notice).not.toHaveBeenCalledWith(t("activity_pause_pending"));
  });

  it("pause-all cancels an owned local OCR stream", async () => {
    notice.mockClear();
    const cancelActiveOperation = vi.fn();
    const host = {
      _daemonJobs: new Map(),
      _ocrAutoUpgradeInFlight: false,
      _updateStatusBar: () => undefined,
      pauseAutoOcrUpgrade: () => undefined,
      getActiveBackgroundTasks: () => [
        { kind: "ocr", label: "Parsing fulltext" },
      ],
      _cancelOcrBackgroundTask(task: unknown) {
        return PaperForgePlugin.prototype._cancelOcrBackgroundTask.call(
          host as never,
          task as never
        );
      },
      _cancelOwnedLocalStream(task: unknown) {
        return PaperForgePlugin.prototype._cancelOwnedLocalStream.call(
          host as never,
          task as never
        );
      },
      getClient: () => ({
        isOperationActive: () => true,
        activeOperationId: "action.ocr.run",
        cancelActiveOperation,
        daemonCancelJob: vi.fn(async () => ({ ok: true })),
      }),
    };
    await PaperForgePlugin.prototype.pauseAllBackgroundTasks.call(
      host as never
    );
    expect(cancelActiveOperation).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith(t("activity_pause_pending"));
  });

  it("executes only the intersection of the refreshed plan and the confirmed list", async () => {
    const notices: [string, string, string][] = [];
    const executed: string[] = [];
    const host = {
      ...makeHost({}),
      _ocrAutoUpgradeInFlight: false,
      _ocrAutoUpgradePausedByUser: false,
      _recordDaemonNotice(id: string, level: string, message: string) {
        notices.push([id, level, message]);
      },
      _scheduleThrottledSettingsRefresh() {},
      getActiveBackgroundTasks() {
        return [];
      },
      getClient() {
        return {
          isOperationActive() {
            return false;
          },
          async daemonOcrUpgrades() {
            return {
              plan_complete: true,
              target_sig: "sig-1",
              target_engine_version: "test",
              derived_only_count: 3,
              derived_only_keys: ["K1", "K2", "K3"],
            };
          },
          async runAction(req: { scope: { keys: string[] } }) {
            executed.push(...req.scope.keys);
            return { ok: true, payload: { data: { rebuilt: req.scope.keys } } };
          },
        };
      },
    };
    await PaperForgePlugin.prototype.checkAndMaybeAutoUpgradeOcr.call(
      host as never,
      { autoStart: true, forceRefresh: true, confirmedKeys: ["K2", "K3", "K4"] }
    );
    expect(executed).toEqual(["K2", "K3"]);
    const planNotice = notices.find((n) => n[0] === "ocr.auto_upgrade_plan");
    expect(planNotice?.[1]).toBe("warning");
    expect(planNotice?.[2]).toContain("only the 2 confirmed");
    expect(planNotice?.[2]).toContain("1 confirmed no longer in plan");
    expect(planNotice?.[2]).toContain("1 new not added");
  });

  it("runs nothing when the confirmed list has no overlap with the plan", async () => {
    const runAction = vi.fn(async () => ({ ok: true, payload: {} }));
    const host = {
      ...makeHost({}),
      _ocrAutoUpgradeInFlight: false,
      _ocrAutoUpgradePausedByUser: false,
      _recordDaemonNotice() {},
      _scheduleThrottledSettingsRefresh() {},
      getActiveBackgroundTasks() {
        return [];
      },
      getClient() {
        return {
          isOperationActive() {
            return false;
          },
          async daemonOcrUpgrades() {
            return {
              plan_complete: true,
              target_engine_version: "test",
              derived_only_count: 1,
              derived_only_keys: ["K1"],
            };
          },
          runAction,
        };
      },
    };
    await PaperForgePlugin.prototype.checkAndMaybeAutoUpgradeOcr.call(
      host as never,
      { autoStart: true, forceRefresh: true, confirmedKeys: ["K9"] }
    );
    expect(runAction).not.toHaveBeenCalled();
  });

  it("attempt signature covers the full executed key list, not just the first key", async () => {
    let report = {
      plan_complete: true,
      target_sig: "sig-1",
      target_engine_version: "test",
      derived_only_count: 2,
      derived_only_keys: ["K1", "K2"],
    };
    const runAction = vi.fn(async (req: { scope: { keys: string[] } }) => ({
      ok: true,
      payload: { data: { rebuilt: req.scope.keys } },
    }));
    const host = {
      ...makeHost({}),
      _ocrAutoUpgradeInFlight: false,
      _ocrAutoUpgradePausedByUser: false,
      _recordDaemonNotice() {},
      _scheduleThrottledSettingsRefresh() {},
      getActiveBackgroundTasks() {
        return [];
      },
      getClient() {
        return {
          isOperationActive() {
            return false;
          },
          async daemonOcrUpgrades() {
            return report;
          },
          runAction,
        };
      },
    };
    const call = () =>
      PaperForgePlugin.prototype.checkAndMaybeAutoUpgradeOcr.call(
        host as never
      );
    await call();
    expect(runAction).toHaveBeenCalledTimes(1);
    await call();
    expect(runAction).toHaveBeenCalledTimes(1);
    report = { ...report, derived_only_keys: ["K1", "K9"] };
    await call();
    expect(runAction).toHaveBeenCalledTimes(2);
  });

  it("resume clears the manual pause and re-runs against a fresh plan", async () => {
    const scopes: unknown[] = [];
    const host = {
      ...makeHost({}),
      _ocrAutoUpgradeInFlight: false,
      _ocrAutoUpgradePausedByUser: true,
      _recordDaemonNotice() {},
      _scheduleThrottledSettingsRefresh() {},
      getActiveBackgroundTasks() {
        return [];
      },
      checkAndMaybeAutoUpgradeOcr(opts: unknown) {
        return PaperForgePlugin.prototype.checkAndMaybeAutoUpgradeOcr.call(
          host as never,
          opts as never
        );
      },
      getClient() {
        return {
          isOperationActive() {
            return false;
          },
          async daemonOcrUpgrades() {
            return {
              plan_complete: true,
              target_engine_version: "test",
              derived_only_count: 1,
              derived_only_keys: ["K1"],
            };
          },
          async runAction(req: { scope: unknown }) {
            scopes.push(req.scope);
            return { ok: true, payload: { data: { rebuilt: ["K1"] } } };
          },
        };
      },
    };
    await PaperForgePlugin.prototype.resumeAutoOcrUpgrade.call(
      host as never,
      {}
    );
    expect(host._ocrAutoUpgradePausedByUser).toBe(false);
    expect(scopes).toEqual([{ kind: "papers", keys: ["K1"] }]);
  });

  it("never projects a terminal daemon job as active work", () => {
    const tasks = tasksOf(
      makeHost({
        jobs: [makeJob({ job_id: "j1", kind: "ocr", status: "cancelled" })],
      })
    );
    expect(tasks).toEqual([]);
  });
});
