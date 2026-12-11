import { beforeEach, describe, expect, it } from "vitest";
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
  _embedProcess: null;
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
    _embedProcess: null,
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
});
