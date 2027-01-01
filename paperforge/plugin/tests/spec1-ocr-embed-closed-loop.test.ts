// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const noticeCalls = vi.hoisted(() => [] as string[]);

vi.mock("obsidian", async (importOriginal) => {
  const orig = await importOriginal<typeof import("obsidian")>();
  const attachObsHelpers = (el: HTMLElement) => {
    const rec = el as unknown as Record<string, unknown>;
    if (!rec.empty) {
      rec.empty = () => {
        el.innerHTML = "";
      };
    }
    if (!rec.addClass) {
      rec.addClass = (...cls: string[]) => el.classList.add(...cls);
    }
    if (!rec.createEl) {
      rec.createEl = (
        tag: string,
        opts?: { cls?: string; text?: string; attr?: Record<string, string> }
      ) => {
        const child = document.createElement(tag);
        if (opts?.cls) child.className = opts.cls;
        if (opts?.text) child.textContent = opts.text;
        if (opts?.attr) {
          for (const [k, v] of Object.entries(opts.attr)) {
            child.setAttribute(k, v);
          }
        }
        attachObsHelpers(child);
        el.appendChild(child);
        return child;
      };
    }
    if (!rec.createDiv) {
      rec.createDiv = (opts?: {
        cls?: string;
        text?: string;
        attr?: Record<string, string>;
      }) =>
        (rec.createEl as (t: string, o?: unknown) => HTMLElement)("div", opts);
    }
    if (!rec.createSpan) {
      rec.createSpan = (opts?: {
        cls?: string;
        text?: string;
        attr?: Record<string, string>;
      }) =>
        (rec.createEl as (t: string, o?: unknown) => HTMLElement)("span", opts);
    }
    return el;
  };
  return {
    ...orig,
    Notice: class {
      constructor(msg: string) {
        noticeCalls.push(String(msg));
      }
    },
    Modal: class {
      app: unknown;
      modalEl: HTMLElement;
      contentEl: HTMLElement;
      constructor(app: unknown) {
        this.app = app;
        this.modalEl = attachObsHelpers(document.createElement("div"));
        this.contentEl = attachObsHelpers(document.createElement("div"));
        this.modalEl.appendChild(this.contentEl);
      }
      open() {
        (this as unknown as { onOpen?: () => void }).onOpen?.();
      }
      close() {
        (this as unknown as { onClose?: () => void }).onClose?.();
      }
    },
    SuggestModal: class {
      app: unknown;
      modalEl: HTMLElement;
      inputEl: HTMLInputElement;
      limit = 50;
      constructor(app: unknown) {
        this.app = app;
        this.modalEl = attachObsHelpers(document.createElement("div"));
        this.inputEl = document.createElement("input");
      }
      setPlaceholder() {}
      setInstructions() {}
      onOpen() {}
    },
  };
});

import PaperForgePlugin from "../src/main";
import {
  PaperForgeClient,
  type BasePaperRowDto,
} from "../src/client/paperforge-client";
import {
  renderActivityPopover,
  updateActivityProgress,
} from "../src/views/activity-popover";
import {
  formatCanonicalIndexStatusLabel,
  type CanonicalIndexStatus,
} from "../src/views/paper-interactions";
import {
  OcrPaperDiagnosticModal,
  formatOcrDiagnosticStatusLabel,
  resolveOcrRowCanonicalStatus,
} from "../src/views/ocr-diagnostic-modal";
import {
  PaperForgeQuickSwitcherModal,
  formatQuickSwitcherStatusBadge,
} from "../src/views/quick-switcher";
import { PaperForgeStatusView } from "../src/views/dashboard";
import { LayerStack, LAYER_PRIORITY } from "../src/uikit/layer-stack";
import { setLanguage } from "../src/i18n";

function makeBaseRow(
  over: Partial<BasePaperRowDto> & { zotero_key: string }
): BasePaperRowDto {
  return {
    title: "Test Paper",
    first_author: "Lin",
    year: "2026",
    journal: "Nature",
    impact_factor: "50",
    domain: "AI",
    has_pdf: true,
    do_ocr: false,
    analyze: false,
    ocr_status: "pending",
    deep_reading_status: "none",
    main_note_path: `Literature/${over.zotero_key}.md`,
    user_ann_count: 0,
    agent_ann_count: 0,
    memory_facet_count: 0,
    memory_updated_at: "",
    needs_diagnostic: false,
    ...over,
  };
}

describe("Spec #1 (OCR-Embed-Status) + Spec #3 Companion Lightbox + Spec #4 main.ts Closed-Loop Regressions", () => {
  beforeEach(() => {
    noticeCalls.length = 0;
    setLanguage(undefined, "zh");
    document.body.innerHTML = "";
  });

  it("GAP-OCR-01: _chainEmbedAfterOcr treats pipeline_job_conflict / already_running / active daemon embed as benign", async () => {
    const emitSpy = vi.fn();
    const submitJob = vi
      .fn()
      .mockResolvedValueOnce({
        accepted: false,
        reason: "pipeline_job_conflict",
      })
      .mockRejectedValueOnce(new Error("already_running"));

    const plugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    plugin._daemonJobs = new Map();
    plugin._emitStateChanged = emitSpy;
    plugin.getClient = () => ({ daemonSubmitJob: submitJob });

    const r1 = await (
      plugin._chainEmbedAfterOcr as (k: string[]) => Promise<boolean>
    )(["P1"]);
    expect(r1).toBe(true);
    expect(noticeCalls[0]).toContain("合并运行");
    expect(noticeCalls[0]).not.toContain("未自动启动");
    expect(noticeCalls[0]).not.toContain("失败");

    noticeCalls.length = 0;
    const r2 = await (
      plugin._chainEmbedAfterOcr as (k: string[]) => Promise<boolean>
    )(["P2"]);
    expect(r2).toBe(true);
    expect(noticeCalls[0]).toContain("合并运行");
    expect(noticeCalls[0]).not.toContain("失败");

    // When daemon already triggered embed, skip redundant submit
    noticeCalls.length = 0;
    submitJob.mockClear();
    const r3 = await (
      plugin._chainEmbedAfterOcr as (
        k: string[],
        o?: { alreadyTriggeredByDaemon?: boolean }
      ) => Promise<boolean>
    )(["P3"], { alreadyTriggeredByDaemon: true });
    expect(r3).toBe(true);
    expect(submitJob).not.toHaveBeenCalled();
  });

  it("GAP-OCR-02: partial OCR failure still chains embed for succeeded keys", async () => {
    const chainSpy = vi.fn(async () => true);
    const refreshSpy = vi.fn(async () => null);
    const invalidateCache = vi.fn();
    const runOcrIndex = vi.fn(
      async (
        _scope: unknown,
        opts?: { onEvent?: (ev: Record<string, unknown>) => void }
      ) => {
        opts?.onEvent?.({
          event: "item_result",
          item_id: "P_OK_1",
          status: "succeeded",
        });
        opts?.onEvent?.({
          event: "item_result",
          item_id: "P_BAD",
          status: "failed",
        });
        return {
          ok: false,
          exitCode: 1,
          payload: {
            ok: false,
            data: {
              succeeded: ["P_OK_1", "P_OK_2"],
              failed: [{ key: "P_BAD", error: "corrupt pdf" }],
            },
            error: { message: "1 paper failed" },
          },
        };
      }
    );

    const plugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    plugin._daemonJobs = new Map();
    plugin._activeIndexBatchKeys = new Set();
    plugin._ocrBatch = null;
    plugin._ocrProgress = { current: 0, total: 0, key: "" };
    plugin._emitStateChanged = vi.fn();
    plugin._refreshSettingTabIfOpen = vi.fn();
    plugin._scheduleThrottledSettingsRefresh = vi.fn();
    plugin._chainEmbedAfterOcr = chainSpy;
    plugin.refreshBaseSnapshot = refreshSpy;
    plugin.getClient = () => ({
      isOperationActive: () => false,
      planIndexRun: vi.fn(async () => ({
        total_selected: 3,
        needs_ocr_keys: ["P_OK_1", "P_OK_2", "P_BAD"],
        skip_ocr_keys: [],
        needs_ocr_pages: 12,
        ocr_configured: true,
        target_label: "Indexed",
        upload_disclosure: "",
      })),
      runOcrIndex,
      invalidateCache,
    });

    await (
      plugin.requestIndexRun as (req: {
        kind: "papers";
        keys: string[];
      }) => Promise<void>
    )({ kind: "papers", keys: ["P_OK_1", "P_OK_2", "P_BAD"] });

    await vi.waitFor(() => {
      expect(chainSpy).toHaveBeenCalledTimes(1);
    });
    expect(chainSpy).toHaveBeenCalledWith(
      ["P_OK_1", "P_OK_2"],
      expect.objectContaining({ alreadyTriggeredByDaemon: false })
    );
    expect(invalidateCache).toHaveBeenCalled();
  });

  it("GAP-OCR-08: force:true passes --force to planIndexRun & runOcrIndex and openOcrDiagnostic retries with force:true", async () => {
    const executedArgvs: string[][] = [];
    const streamedArgvs: string[][] = [];
    const client = new PaperForgeClient({
      vaultPath: "/vault/test",
      transport: {
        execute: vi.fn(async () => ({ stdout: "{}", stderr: "", exitCode: 0 })),
      } as never,
    });
    (client as unknown as Record<string, unknown>)._executePfResult = vi.fn(
      async (argv: string[]) => {
        executedArgvs.push(argv);
        return {
          total_selected: 1,
          needs_ocr_keys: ["P1"],
          skip_ocr_keys: [],
          needs_ocr_pages: 5,
          ocr_configured: true,
          target_label: "",
          upload_disclosure: "",
        };
      }
    );
    (client as unknown as Record<string, unknown>).streamOperation = vi.fn(
      (_id: string, argv: string[]) => {
        streamedArgvs.push(argv);
        return {
          outcome: Promise.resolve({
            ok: true,
            events: [{ event: "result", result: { ok: true, data: {} } }],
            exitCode: 0,
            cancelled: false,
            protocolFailure: false,
          }),
        };
      }
    );

    await client.planIndexRun(["P1"], { force: true });
    await client.runOcrIndex({ kind: "papers", keys: ["P1"] }, { force: true });

    expect(executedArgvs[0]).toContain("--force");
    expect(streamedArgvs[0]).toContain("--force");

    // Verify requestIndexRun forwards force:true
    const planSpy = vi.fn(async () => ({
      total_selected: 1,
      needs_ocr_keys: [],
      skip_ocr_keys: ["P1"],
      needs_ocr_pages: 5,
      ocr_configured: true,
      target_label: "",
      upload_disclosure: "",
    }));
    const runSpy = vi.fn(async () => ({ ok: true, payload: { data: {} } }));
    const plugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    plugin._daemonJobs = new Map();
    plugin._activeIndexBatchKeys = new Set();
    plugin._ocrBatch = null;
    plugin._ocrProgress = { current: 0, total: 0, key: "" };
    plugin._emitStateChanged = vi.fn();
    plugin._refreshSettingTabIfOpen = vi.fn();
    plugin._scheduleThrottledSettingsRefresh = vi.fn();
    plugin._chainEmbedAfterOcr = vi.fn(async () => true);
    plugin.getClient = () => ({
      isOperationActive: () => false,
      planIndexRun: planSpy,
      runOcrIndex: runSpy,
      invalidateCache: vi.fn(),
    });

    await (
      plugin.requestIndexRun as (req: {
        kind: "papers";
        keys: string[];
        force?: boolean;
      }) => Promise<void>
    )({ kind: "papers", keys: ["P1"], force: true });

    await vi.waitFor(() => {
      expect(runSpy).toHaveBeenCalledTimes(1);
    });
    expect(planSpy).toHaveBeenCalledWith(["P1"], { force: true });
    expect(runSpy).toHaveBeenCalledWith(
      { kind: "papers", keys: ["P1"] },
      expect.objectContaining({ force: true })
    );
  });

  it("GAP-OCR-10: ActivityPopover paintFill honors task.progressPct and _buildActivityPopoverProps wires onCancelTask", async () => {
    const container = document.createElement("div");
    const onCancelTask = vi.fn();
    renderActivityPopover(container, {
      isZh: true,
      paperCount: 10,
      tasks: [
        {
          kind: "ocr",
          label: "解析全文",
          current: 0,
          total: 1,
          progressPct: 45,
          jobId: "job-ocr-1",
        },
      ],
      syncErrorMessage: null,
      ocrIncompleteCount: 0,
      embedPaused: false,
      feed: [],
      onPauseAll: vi.fn(),
      onPauseEmbed: vi.fn(),
      onResumeEmbed: vi.fn(),
      onPauseOcr: vi.fn(),
      onCancelTask,
      onRepairOcr: vi.fn(),
      onSyncNow: vi.fn(),
      onClearFeed: vi.fn(),
      onOpenCompanion: vi.fn(),
      onOpenHub: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    const fill = container.querySelector<HTMLElement>(".pf-act-progress-fill");
    expect(fill).not.toBeNull();
    expect(fill!.style.width).toBe("45%");
    expect(fill!.classList.contains("is-indeterminate")).toBe(false);

    // Smooth incremental update via updateActivityProgress
    const updated = updateActivityProgress(container, [
      {
        kind: "ocr",
        label: "解析全文",
        current: 0,
        total: 1,
        progressPct: 78,
        jobId: "job-ocr-1",
      },
    ]);
    expect(updated).toBe(true);
    expect(fill!.style.width).toBe("78%");

    // Cancel button is rendered and invokes onCancelTask
    const cancelBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pf-status-cancel-ocr"]'
    );
    expect(cancelBtn).not.toBeNull();
    cancelBtn!.click();
    expect(onCancelTask).toHaveBeenCalledTimes(1);

    // Verify _buildActivityPopoverProps passes onCancelTask
    const cancelBg = vi.fn(async () => true);
    const plugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    plugin._daemonJobs = new Map();
    plugin._indexStageByJob = new Map();
    plugin._recentDaemonNotices = [];
    plugin._statusPopoverFilter = "all";
    plugin._lastAutoSyncError = null;
    plugin._baseSnapshotCache = null;
    plugin._settingTab = null;
    plugin.settings = {};
    plugin.getClient = () => ({ isOperationActive: () => false });
    plugin._cancelBackgroundTask = cancelBg;
    plugin._closeStatusPopover = vi.fn();
    const props = (
      plugin._buildActivityPopoverProps as () => {
        onCancelTask?: (t: unknown) => void;
      }
    )();
    expect(typeof props.onCancelTask).toBe("function");
    props.onCancelTask!({ kind: "sync", label: "Sync", jobId: "j-sync" });
    expect(cancelBg).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "sync", jobId: "j-sync" })
    );
  });

  it("GAP-OCR-11: getActiveBackgroundTasks deduplicates local index vs daemon ocr so single OCR never shows 2 tasks", () => {
    const plugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    plugin._daemonJobs = new Map([
      [
        "ocr-job-1",
        {
          job_id: "ocr-job-1",
          kind: "ocr",
          status: "running",
          current: 0,
          total: 1,
          phase: "ocr",
          item_id: "K1",
          started_at: 1000,
        },
      ],
    ]);
    plugin._indexStageByJob = new Map();
    plugin._ocrRunning = true;
    plugin._indexRunLocal = true;
    plugin._ocrProgress = {
      current: 0,
      total: 1,
      key: "K1",
      progressPct: 62,
    };
    plugin._embedProgress = { current: 0, total: 0, key: "" };
    plugin._daemonUpdating = false;
    plugin._autoSyncRunning = false;
    plugin.getClient = () => ({
      isOperationActive: () => true,
      activeOperationId: "action.ocr",
    });

    const tasks = PaperForgePlugin.prototype.getActiveBackgroundTasks.call(
      plugin as never
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0].kind).toBe("ocr");
    expect(tasks[0].progressPct).toBe(62);
  });

  it("GAP-OCR-12: isOcrRunningForKey matches ocr/embed/index jobs & queued batch keys; QuickSwitcher never hides no_pdf & shows live indexing", () => {
    const plugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    plugin._ocrRunning = true;
    plugin._ocrProgress = { current: 1, total: 3, key: "K_ACTIVE" };
    plugin._activeIndexBatchKeys = new Set(["K_QUEUED"]);
    plugin._ocrBatch = null;
    plugin._indexStageByJob = new Map();
    plugin._daemonJobs = new Map([
      [
        "e1",
        {
          job_id: "e1",
          kind: "embed",
          status: "running",
          current: 0,
          total: 1,
          phase: "embedding",
          item_id: "K_EMBED",
          started_at: 100,
        },
      ],
      [
        "i1",
        {
          job_id: "i1",
          kind: "index.run",
          status: "running",
          current: 0,
          total: 1,
          phase: "memory",
          item_id: "K_INDEX",
          started_at: 100,
        },
      ],
    ]);
    plugin.getClient = () => ({ isOperationActive: () => false });

    const isRunning = (k: string) =>
      PaperForgePlugin.prototype.isOcrRunningForKey.call(plugin as never, k);
    expect(isRunning("K_ACTIVE")).toBe(true);
    expect(isRunning("K_QUEUED")).toBe(true);
    expect(isRunning("K_EMBED")).toBe(true);
    expect(isRunning("K_INDEX")).toBe(true);
    expect(isRunning("K_IDLE")).toBe(false);

    // QuickSwitcher: never hide no_pdf even when ocr_status is empty/"none"
    const noPdfBadge = formatQuickSwitcherStatusBadge(
      makeBaseRow({
        zotero_key: "N1",
        has_pdf: false,
        ocr_status: "",
        index_status: "no_pdf",
      }),
      true
    );
    expect(noPdfBadge).toEqual({ text: "无 PDF", variant: "muted" });

    // QuickSwitcher: shows live indexing badge when isOcrRunningForKey returns true
    const qsModal = new PaperForgeQuickSwitcherModal(
      {} as never,
      {
        getBaseSnapshotCache: () => null,
        refreshBaseSnapshot: vi.fn(async () => null),
        openPaperPdf: vi.fn(async () => undefined),
        openPaperSplitReading: vi.fn(async () => undefined),
        isOcrRunningForKey: (k) => k === "K_LIVE",
      },
      "open"
    );
    const rowEl = document.createElement("div");
    qsModal.renderSuggestion(
      makeBaseRow({
        zotero_key: "K_LIVE",
        has_pdf: true,
        index_status: "pdf_only",
        ocr_status: "pending",
      }),
      rowEl
    );
    expect(
      rowEl.querySelector('[data-pf-testid="qs-status-badge"]')?.textContent
    ).toBe("索引中");
  });

  it("GAP-OCR-14: canonical 6-state labels, diagnostic modal never labels indexed_text_only as 已索引, and empty plan shows honest toast", async () => {
    const pairs: Array<[CanonicalIndexStatus, string, string]> = [
      ["no_pdf", "无 PDF", "No PDF"],
      ["pdf_only", "仅 PDF", "PDF Only"],
      ["indexing", "索引中", "Indexing"],
      ["needs_repair", "待修复", "Needs Repair"],
      ["indexed_text_only", "已 OCR", "OCR Done"],
      ["indexed", "已索引", "Indexed"],
    ];
    for (const [st, zh, en] of pairs) {
      expect(formatCanonicalIndexStatusLabel(st, "zh")).toBe(zh);
      expect(formatCanonicalIndexStatusLabel(st, "en")).toBe(en);
    }

    // Diagnostic modal status label: bare done without vectors -> 已 OCR / OCR Done (NEVER 已索引)
    expect(resolveOcrRowCanonicalStatus({ key: "P1", status: "done" })).toBe(
      "indexed_text_only"
    );
    expect(
      formatOcrDiagnosticStatusLabel(
        { key: "P1", status: "done", index_status: "indexed_text_only" },
        true
      )
    ).toBe("已 OCR");
    expect(
      formatOcrDiagnosticStatusLabel(
        { key: "P1", status: "done", index_status: "indexed_text_only" },
        false
      )
    ).toBe("OCR Done");
    expect(
      formatOcrDiagnosticStatusLabel(
        { key: "P1", status: "done", valid_vector_count: 12 },
        true
      )
    ).toBe("已索引");

    // Modal DOM check
    const modal = new OcrPaperDiagnosticModal({} as never, {
      paperKey: "P1",
      getClient: () =>
        ({
          queryOcrPapers: vi.fn(async () => [
            {
              key: "P1",
              title: "Text Only Paper",
              status: "done",
              index_status: "indexed_text_only",
              valid_vector_count: 0,
            },
          ]),
        }) as never,
      onRerunOcr: vi.fn(),
    });
    modal.onOpen();
    await vi.waitFor(() => {
      expect(modal.contentEl.textContent).toContain("已 OCR");
    });
    expect(modal.contentEl.textContent).not.toContain("已索引");
    modal.onClose();

    // requestIndexRun with 0 needs_ocr and 0 skip_ocr keys shows honest toast & does NOT submit embed
    const submitJob = vi.fn();
    const plugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    plugin._daemonJobs = new Map();
    plugin.getClient = () => ({
      isOperationActive: () => false,
      planIndexRun: vi.fn(async () => ({
        total_selected: 1,
        needs_ocr_keys: [],
        skip_ocr_keys: [],
        needs_embed_keys: [],
        no_pdf_keys: ["P_NOPDF"],
        already_indexed_keys: [],
        needs_ocr_pages: 0,
        ocr_configured: true,
        target_label: "",
        upload_disclosure: "",
      })),
      daemonSubmitJob: submitJob,
    });

    await (
      plugin.requestIndexRun as (req: {
        kind: "papers";
        keys: string[];
      }) => Promise<void>
    )({ kind: "papers", keys: ["P_NOPDF"] });
    expect(submitJob).not.toHaveBeenCalled();
    expect(noticeCalls[noticeCalls.length - 1]).toContain("无 PDF");
  });

  it("GAP-PDF-10/13: Companion lightbox registers at LayerStack lightbox (40), applies preload decode guard, and falls back focus on detached trigger", async () => {
    const layerStack = new LayerStack();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const triggerBtn = document.createElement("button");
    container.appendChild(triggerBtn);
    triggerBtn.focus();

    let resolveDecode!: () => void;
    const decodeSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDecode = resolve;
        })
    );
    const origCreateElement = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, "createElement").mockImplementation(((
      tag: string
    ) => {
      const el = origCreateElement(tag);
      if (tag.toLowerCase() === "img") {
        Object.defineProperty(el, "complete", {
          value: false,
          configurable: true,
        });
        Object.defineProperty(el, "naturalWidth", {
          value: 0,
          configurable: true,
        });
        (el as HTMLImageElement).decode = decodeSpy;
      }
      return el;
    }) as typeof document.createElement);

    const view = Object.create(PaperForgeStatusView.prototype) as Record<
      string,
      unknown
    >;
    view.containerEl = container;
    view._contentEl = container;
    view._zh = () => true;
    view._pf = () => ({ layerStack });

    (view._openFigureLightbox as (o: Record<string, unknown>) => void)({
      imgSrc: "data:image/png;base64,AAAA",
      caption: "Fig 1",
      page: 2,
      isTable: false,
    });
    createSpy.mockRestore();

    const backdrop = document.querySelector<HTMLElement>(
      '[data-pf-testid="companion-figure-lightbox"]'
    );
    expect(backdrop).not.toBeNull();
    expect(backdrop!.classList.contains("is-preloading")).toBe(true);

    // LayerStack priority 40 beats a popover registered at priority 20
    layerStack.register("test:popover", vi.fn(), LAYER_PRIORITY.popover);
    expect(layerStack.topId()).toBe("companion:figure-lightbox");

    // Resolving img.decode removes is-preloading
    resolveDecode();
    await vi.waitFor(() => {
      expect(backdrop!.classList.contains("is-preloading")).toBe(false);
    });

    // Detach original focus trigger before closing -> fallback focus to containerEl
    triggerBtn.remove();
    layerStack.dismissTop();
    expect(
      document.querySelector('[data-pf-testid="companion-figure-lightbox"]')
    ).toBeNull();
    expect(document.activeElement).toBe(container);
  });

  it("GAP-BASE-01/04/05: lastBaseSnapshotError, expanded _sameSnapshotRow, and atomic Zotero key scope merge+rollback", async () => {
    const getBaseTableSnapshot = vi
      .fn()
      .mockRejectedValueOnce(new Error("daemon offline"))
      .mockResolvedValueOnce({ seq: 2, updated_at: "2026-12-29", rows: {} });
    const plugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    plugin._baseReadId = 0;
    plugin._baseAppliedReadId = 0;
    plugin._baseSnapshotCache = null;
    plugin._lastStateSeq = -1;
    plugin._pendingStateSeq = null;
    plugin._stateSeqRetryAttempt = 0;
    plugin._unloaded = false;
    plugin.lastBaseSnapshotError = null;
    plugin._logBackgroundError = vi.fn();
    plugin._emitStateChanged = vi.fn();
    plugin._scheduleStateSeqRetry = vi.fn();
    plugin.getClient = () => ({ getBaseTableSnapshot });

    await (plugin._runRefreshBaseSnapshot as () => Promise<unknown>)();
    expect(plugin.lastBaseSnapshotError).toBeTruthy();

    await (plugin._runRefreshBaseSnapshot as () => Promise<unknown>)();
    expect(plugin.lastBaseSnapshotError).toBeNull();

    // GAP-BASE-04: _sameSnapshotRow detects new fields
    const sameRow = (a: unknown, b: unknown) =>
      PaperForgePlugin.prototype["_sameSnapshotRow"].call(
        plugin as never,
        a,
        b
      );
    const base = makeBaseRow({
      zotero_key: "K1",
      projects: ["Alpha"],
      org_folder_ids: ["f1"],
      zotero_out_of_scope: false,
      out_of_scope_collections: [],
      inbox_collection: "pf-inbox",
      abstract: "A",
      doi: "10.1000/1",
      pmid: "12345",
      pdf_file_missing: false,
    });
    expect(sameRow(base, { ...base })).toBe(true);
    expect(sameRow(base, { ...base, projects: ["Alpha", "Beta"] })).toBe(false);
    expect(sameRow(base, { ...base, org_folder_ids: ["f2"] })).toBe(false);
    expect(sameRow(base, { ...base, zotero_out_of_scope: true })).toBe(false);
    expect(sameRow(base, { ...base, out_of_scope_collections: ["Old"] })).toBe(
      false
    );
    expect(sameRow(base, { ...base, inbox_collection: "PF-INBOX" })).toBe(
      false
    );
    expect(sameRow(base, { ...base, abstract: "B" })).toBe(false);
    expect(sameRow(base, { ...base, doi: "10.1000/2" })).toBe(false);
    expect(sameRow(base, { ...base, pmid: "99999" })).toBe(false);
    expect(sameRow(base, { ...base, pdf_file_missing: true })).toBe(false);

    // GAP-BASE-05: resolve display path -> Zotero key, merge with backend scope, rollback on sync error
    const configSet = vi.fn(async () => undefined);
    const syncMock = vi.fn(async () => {
      throw new Error("sync failed");
    });
    const saveSettings = vi.fn(async () => undefined);
    plugin.settings = {
      zotero_data_dir: "/zotero",
      zotero_selected_collections: ["LOCAL_OLD"],
    };
    plugin.saveSettings = saveSettings;
    plugin.refreshBaseSnapshot = vi.fn(async () => null);
    plugin.getClient = () => ({
      nativeZoteroCollections: vi.fn(async () => ({
        found: true,
        collections: [
          { key: "COL_NEURO", name: "神经外科", path: "临床/神经外科" },
        ],
      })),
      configList: vi.fn(async () => ({
        fields: [
          {
            key: "zotero_selected_collections",
            value: JSON.stringify(["BACKEND_EXISTING"]),
          },
        ],
      })),
      configSet,
      sync: syncMock,
    });

    await PaperForgePlugin.prototype.addZoteroCollectionToSyncScope.call(
      plugin as never,
      "临床/神经外科"
    );
    // Wrote merged backend key list with resolved key (NOT display path)
    expect(configSet).toHaveBeenNthCalledWith(
      1,
      "zotero_selected_collections",
      JSON.stringify(["BACKEND_EXISTING", "COL_NEURO"])
    );
    // Rolled back local settings and backend config on sync failure
    expect(
      (plugin.settings as { zotero_selected_collections?: string[] })
        .zotero_selected_collections
    ).toEqual(["LOCAL_OLD"]);
    expect(configSet).toHaveBeenNthCalledWith(
      2,
      "zotero_selected_collections",
      JSON.stringify(["BACKEND_EXISTING"])
    );
  });

  it("GAP-OCR-12/12b: Companion renders needs_repair diagnose/retry CTAs and reacts to live job flips even when assetsChanged is false", async () => {
    const openDiagSpy = vi.fn();
    const requestIndexSpy = vi.fn(async () => undefined);
    let runningNow = false;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const attachHelpers = (el: HTMLElement) => {
      const rec = el as unknown as Record<string, unknown>;
      rec.empty = () => {
        el.innerHTML = "";
      };
      rec.addClass = (...cls: string[]) => el.classList.add(...cls);
      rec.createEl = (
        tag: string,
        opts?: { cls?: string; text?: string; attr?: Record<string, string> }
      ) => {
        const child = document.createElement(tag);
        if (opts?.cls) child.className = opts.cls;
        if (opts?.text) child.textContent = opts.text;
        if (opts?.attr) {
          for (const [k, v] of Object.entries(opts.attr)) {
            child.setAttribute(k, v);
          }
        }
        attachHelpers(child);
        el.appendChild(child);
        return child;
      };
      rec.createDiv = (opts?: Record<string, unknown>) =>
        (rec.createEl as (t: string, o?: unknown) => HTMLElement)("div", opts);
    };
    attachHelpers(container);

    const view = Object.create(PaperForgeStatusView.prototype) as Record<
      string,
      unknown
    >;
    view.containerEl = container;
    view._contentEl = container;
    view._currentMode = "paper";
    view._currentPaperKey = "P_REP";
    view._zh = () => true;
    view._pf = () => ({
      isOcrRunningForKey: (k: string) => k === "P_REP" && runningNow,
      openOcrDiagnostic: openDiagSpy,
      requestIndexRun: requestIndexSpy,
      getActiveBackgroundTasks: () => [],
    });
    view._currentPaperEntry = {
      zotero_key: "P_REP",
      title: "Repair Me",
      has_pdf: true,
      index_status: "needs_repair",
      ocr_status: "failed",
    };
    view._hideFigureZoomPeek = vi.fn();
    view._renderPaperPulseAndLenses = vi.fn();
    view._renderGlobalActivityStrip = vi.fn();
    view._syncSidebarVectorsRow = vi.fn();
    view._renderUpgradeBanner = vi.fn();
    view._memoryCardCache = new Map();
    view._companionAnnCache = new Map();
    view._overviewTextCache = new Map();
    view._modeSubscribers = [];
    const handlers = new Map<string, (payload?: unknown) => void>();
    view.app = {
      vault: {
        adapter: { getBasePath: () => "/vault" },
        on: () => ({}),
      },
      workspace: {
        activeLeaf: null,
        on: (ev: string, cb: (payload?: unknown) => void) => {
          handlers.set(ev, cb);
          return { ev };
        },
      },
    };

    (view._renderPaperMode as () => void)();

    expect(
      container.querySelector('[data-pf-testid="paper-index-status-badge"]')
        ?.textContent
    ).toBe("待修复");
    const diagBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="sidebar-open-diagnostic"]'
    );
    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="sidebar-retry-ocr"]'
    );
    expect(diagBtn).not.toBeNull();
    expect(retryBtn).not.toBeNull();
    diagBtn!.click();
    expect(openDiagSpy).toHaveBeenCalledWith("P_REP");
    retryBtn!.click();
    expect(requestIndexSpy).toHaveBeenCalledWith({
      kind: "papers",
      keys: ["P_REP"],
      force: true,
    });

    // Live task starts -> paperforge:state-changed with assetsChanged: false MUST refresh Companion
    const refreshModeSpy = vi.fn(async () => undefined);
    view._refreshCurrentMode = refreshModeSpy;
    (view._setupEventSubscriptions as () => void)();
    const stateCb = handlers.get("paperforge:state-changed");
    expect(typeof stateCb).toBe("function");
    runningNow = true;
    stateCb!({ assetsChanged: false, changedKeys: ["P_REP"] });
    expect(refreshModeSpy).toHaveBeenCalledTimes(1);

    // Re-rendering while runningNow is true shows 索引中 badge!
    container.innerHTML = "";
    (view._renderPaperMode as () => void)();
    expect(
      container.querySelector('[data-pf-testid="paper-index-status-badge"]')
        ?.textContent
    ).toBe("索引中");
  });
});
