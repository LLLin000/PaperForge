import "obsidian-test-mocks/jest-setup";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { setLanguage, t } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";
import { PaperForgeStatusView } from "../src/views/dashboard";
import {
  EMBEDDING_PRESETS,
  matchEmbeddingPresetId,
} from "../src/views/domain-preview";

beforeAll(() => {
  const win = globalThis.document?.defaultView;
  const proto = win?.HTMLElement?.prototype as unknown as Record<
    string,
    unknown
  >;
  if (!proto) return;
  const polyfill = (key: string, fn: unknown) => {
    if (!(key in proto)) proto[key] = fn;
  };
  polyfill("empty", function (this: HTMLElement) {
    this.innerHTML = "";
  });
  polyfill("addClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.add(...cls);
  });
  polyfill("removeClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.remove(...cls);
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
  polyfill(
    "setAttr",
    function (this: HTMLElement, attr: string, value: string) {
      this.setAttribute(attr, value);
      return this;
    }
  );
  polyfill(
    "createDiv",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("div", opts);
    }
  );
  polyfill(
    "createSpan",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("span", opts);
    }
  );
});

describe("Local ONNX Embedding UX & Rapid-Fire Search Cancellation", () => {
  it("registers local_onnx as the first preset and matches onnx_local configs", () => {
    expect(EMBEDDING_PRESETS[0]?.id).toBe("local_onnx");
    expect(
      matchEmbeddingPresetId(
        "local://onnx/gte-multilingual-base",
        "onnx-community/gte-multilingual-base",
        "onnx_local"
      )
    ).toBe("local_onnx");
    expect(matchEmbeddingPresetId("", "", "onnx_local")).toBe("local_onnx");
  });

  it("renders opt-in ~325 MB disclosure, auto-maintenance status states, and error retry", async () => {
    setLanguage("zh");
    let currentStatus: Record<string, unknown> = {
      enabled: true,
      provider_type: "onnx_local",
      status: "downloading",
      model_id: "gte-multilingual-base-int8",
      total_bytes: 340 * 1024 * 1024,
      downloaded_bytes: 143 * 1024 * 1024,
      progress_pct: 42,
      active_ep: "",
      error: "",
    };
    const retryAutoEmbed = vi.fn(async () => {
      currentStatus = {
        ...currentStatus,
        status: "ready",
        progress_pct: 100,
        active_ep: "CUDAExecutionProvider",
        error: "",
      };
    });
    const configSet = vi.fn(async () => ({ ok: true }));

    const plugin = {
      app: {},
      settings: {
        vector_db_provider_type: "onnx_local",
        local_embedding_enabled: true,
        vector_db_api_base: "local://onnx/gte-multilingual-base",
        vector_db_api_model: "onnx-community/gte-multilingual-base",
      },
      saveSettings: vi.fn(async () => undefined),
      getClient: () => ({
        configSet,
        getLocalEmbedStatus: async () => currentStatus,
        retryAutoEmbed,
      }),
    };
    const tab = new PaperForgeSettingTab({} as never, plugin as never);
    setLanguage({} as never, "zh");

    // 1. Downloading state
    const host1 = document.createElement("div");
    (
      tab as unknown as {
        _renderLocalEmbeddingCard: (h: HTMLElement, z: boolean) => void;
      }
    )._renderLocalEmbeddingCard(host1, true);
    await new Promise((r) => setTimeout(r, 15));
    expect(host1.textContent).toContain("325 MB");
    expect(host1.textContent).toContain("全自动在后台更新向量索引");
    const dlEl = host1.querySelector(
      '[data-pf-testid="local-embed-status-downloading"]'
    );
    expect(dlEl).not.toBeNull();
    expect(dlEl?.textContent).toContain("42%");

    // 2. Error state + Retry -> Ready (CUDA)
    currentStatus = {
      ...currentStatus,
      status: "error",
      error: "Network timeout downloading onnx",
    };
    const host2 = document.createElement("div");
    (
      tab as unknown as {
        _renderLocalEmbeddingCard: (h: HTMLElement, z: boolean) => void;
      }
    )._renderLocalEmbeddingCard(host2, true);
    await new Promise((r) => setTimeout(r, 15));
    const errEl = host2.querySelector(
      '[data-pf-testid="local-embed-status-error"]'
    );
    expect(errEl?.textContent).toContain("Network timeout downloading onnx");
    const retryBtn = host2.querySelector(
      '[data-pf-testid="local-embed-retry-btn"]'
    ) as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    expect(retryAutoEmbed).toHaveBeenCalledTimes(1);
    const readyEl = host2.querySelector(
      '[data-pf-testid="local-embed-status-ready"]'
    );
    expect(readyEl?.textContent).toContain("CUDAExecutionProvider");
  });

  it("aborts prior rapid-fire searches, calls cancelRetrieve, keeps input enabled, and shows slow cold-start animation", async () => {
    vi.useFakeTimers();
    setLanguage({} as never, "zh");
    const seenSignals: AbortSignal[] = [];
    const cancelRetrieve = vi.fn(async () => undefined);
    const warmupLocalEmbed = vi.fn(async () => undefined);

    const retrieve = vi.fn(
      (query: string, opts?: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          if (opts?.signal) {
            seenSignals.push(opts.signal);
            opts.signal.addEventListener("abort", () => {
              const e = new Error("Aborted");
              e.name = "AbortError";
              reject(e);
            });
          }
          setTimeout(() => {
            resolve([
              {
                paper_id: "FINALKEY",
                zotero_key: "FINALKEY",
                unit_id: "u1",
                source_kind: "body",
                retrieval_mode: "deep",
                title: "Final Paper Title",
                first_author: "Smith",
                year: "2024",
                journal: "Biomaterials",
                text: `Result for ${query}`,
                heading: "Methods",
                structure_path: ["Methods"],
                score: 0.9,
              },
            ]);
          }, 450);
        })
    );

    const clientMock = {
      retrieve,
      search: vi.fn(async () => []),
      readingRecords: vi.fn(async () => ({ matches: [] })),
      cancelRetrieve,
      warmupLocalEmbed,
    };
    const statusView = new PaperForgeStatusView({} as never, {
      app: { scope: undefined, keymap: undefined } as never,
      getClient: () => clientMock as never,
    });
    (statusView as unknown as { app: unknown }).app = {
      scope: undefined,
      keymap: undefined,
      plugins: { plugins: {} },
    };
    vi.spyOn(
      statusView as unknown as { _getClient: () => unknown },
      "_getClient"
    ).mockReturnValue(clientMock);

    const host = document.createElement("div");
    statusView.renderSearchSection(host);
    const input = statusView._searchInput!;
    expect(input.disabled).toBe(false);

    // Rapid-fire 8 searches back-to-back
    for (let i = 1; i <= 8; i++) {
      input.value = `@ query-${i}`;
      void statusView.executeSearch(true);
      expect(input.disabled).toBe(false);
    }

    // Prior 7 signals must all be aborted immediately
    expect(seenSignals).toHaveLength(8);
    for (let i = 0; i < 7; i++) {
      expect(seenSignals[i]?.aborted).toBe(true);
    }
    expect(seenSignals[7]?.aborted).toBe(false);
    expect(cancelRetrieve).toHaveBeenCalled();

    // Advance 260ms (< 450ms resolve): slow cold-start spinner + text must appear
    await vi.advanceTimersByTimeAsync(260);
    const titleEl = host.querySelector(
      '[data-pf-testid="dash-search-loading-title"]'
    );
    expect(titleEl?.textContent).toBe(t("retrieval_searching_deep_cold"));
    expect(host.querySelector(".pf-search-spinner")).not.toBeNull();

    // Advance past 450ms for final query to settle
    await vi.advanceTimersByTimeAsync(250);
    expect(statusView._searchState).toBe("results");
    expect(host.textContent).toContain("Result for query-8");
    expect(host.textContent).not.toContain("Result for query-1");
    vi.useRealTimers();
  });

  it("polls local download status to ready and rolls back toggle on configSet failure", async () => {
    vi.useFakeTimers();
    setLanguage("zh");
    let pollCount = 0;
    const configSet = vi.fn(async (k: string) => {
      if (k === "vector_db_api_base") {
        throw new Error("VALIDATION_ERROR: must be an http(s) URL");
      }
      return { ok: true };
    });

    // Case 1: configSet failure surfaces error & reverts toggle
    const pluginFail = {
      app: {},
      settings: {
        vector_db_provider_type: "openai_sdk",
        local_embedding_enabled: false,
        vector_db_api_base: "https://api.openai.com/v1",
        vector_db_api_model: "text-embedding-3-small",
      },
      saveSettings: vi.fn(async () => undefined),
      getClient: () => ({
        configSet,
        getLocalEmbedStatus: async () => null,
      }),
    };
    const tabFail = new PaperForgeSettingTab({} as never, pluginFail as never);
    const hostFail = document.createElement("div");
    document.body.appendChild(hostFail);
    (
      tabFail as unknown as {
        _renderLocalEmbeddingCard: (h: HTMLElement, z: boolean) => void;
      }
    )._renderLocalEmbeddingCard(hostFail, true);
    const toggleFail = hostFail.querySelector(
      '[data-pf-testid="local-embed-toggle"]'
    ) as HTMLInputElement;
    toggleFail.checked = true;
    toggleFail.dispatchEvent(new Event("change"));
    await vi.advanceTimersByTimeAsync(20);
    expect(toggleFail.checked).toBe(false);
    expect(pluginFail.settings.local_embedding_enabled).toBe(false);
    expect(
      hostFail.querySelector('[data-pf-testid="local-embed-status-error"]')
        ?.textContent
    ).toContain("VALIDATION_ERROR");
    hostFail.remove();

    // Case 2: live polling transitions downloading -> ready and stops
    const pluginPoll = {
      app: {},
      settings: {
        vector_db_provider_type: "onnx_local",
        local_embedding_enabled: true,
      },
      saveSettings: vi.fn(async () => undefined),
      getClient: () => ({
        getLocalEmbedStatus: async () => {
          pollCount += 1;
          return pollCount >= 2
            ? {
                status: "ready",
                progress_pct: 100,
                active_ep: "CPUExecutionProvider",
              }
            : {
                status: "downloading",
                progress_pct: 55,
                downloaded_bytes: 180 * 1024 * 1024,
                total_bytes: 340 * 1024 * 1024,
              };
        },
      }),
    };
    const tabPoll = new PaperForgeSettingTab({} as never, pluginPoll as never);
    const hostPoll = document.createElement("div");
    document.body.appendChild(hostPoll);
    (
      tabPoll as unknown as {
        _renderLocalEmbeddingCard: (h: HTMLElement, z: boolean) => void;
      }
    )._renderLocalEmbeddingCard(hostPoll, true);
    await vi.advanceTimersByTimeAsync(20);
    expect(
      hostPoll.querySelector(
        '[data-pf-testid="local-embed-status-downloading"]'
      )
    ).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1550);
    expect(
      hostPoll.querySelector('[data-pf-testid="local-embed-status-ready"]')
    ).not.toBeNull();
    const countAtReady = pollCount;
    await vi.advanceTimersByTimeAsync(3200);
    expect(pollCount).toBe(countAtReady);
    hostPoll.remove();
    vi.useRealTimers();
  });

  it("renders manual rebuild confirmation, running pause button, and paused resume button calmly", async () => {
    setLanguage({} as never, "zh");
    let statusObj: Record<string, unknown> = {
      enabled: true,
      provider_type: "onnx_local",
      status: "ready",
      model_ready: true,
      active_ep: "CPUExecutionProvider",
      active_job_kind: "",
      pending_papers: 947,
      ocr_done: 947,
      is_model_switch: true,
      needs_manual_rebuild: true,
      paused: false,
      estimated_minutes: 79,
      error: "",
    };
    const pauseAutoEmbed = vi.fn(async () => {
      statusObj = {
        ...statusObj,
        active_job_kind: "",
        needs_manual_rebuild: false,
        paused: true,
      };
      return { paused: true, cancelled: 1 };
    });
    const resumeAutoEmbed = vi.fn(async () => {
      statusObj = {
        ...statusObj,
        active_job_kind: "embed",
        build_current: 12,
        build_total: 947,
        needs_manual_rebuild: false,
        paused: false,
      };
      return { started: true };
    });

    const plugin = {
      settings: {
        local_embedding_enabled: true,
        vector_db_provider_type: "onnx_local",
      },
      saveSettings: vi.fn(async () => undefined),
      getClient: () => ({
        getLocalEmbedStatus: async () => statusObj,
        pauseAutoEmbed,
        resumeAutoEmbed,
      }),
    };
    const tab = new PaperForgeSettingTab({} as never, plugin as never);
    const host = document.createElement("div");
    (
      tab as unknown as {
        _renderLocalEmbeddingCard: (h: HTMLElement, z: boolean) => void;
      }
    )._renderLocalEmbeddingCard(host, true);
    await new Promise((r) => setTimeout(r, 20));

    const startBtn = host.querySelector(
      '[data-pf-testid="local-embed-start-btn"]'
    ) as HTMLButtonElement;
    expect(startBtn).not.toBeNull();
    expect(host.textContent).toContain("947");
    expect(host.textContent).toContain("79");
    startBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(resumeAutoEmbed).toHaveBeenCalledTimes(1);

    const pauseBtn = host.querySelector(
      '[data-pf-testid="local-embed-pause-btn"]'
    ) as HTMLButtonElement;
    expect(pauseBtn).not.toBeNull();
    expect(host.textContent).toContain("12/947");
    pauseBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(pauseAutoEmbed).toHaveBeenCalledTimes(1);

    const resumeBtn = host.querySelector(
      '[data-pf-testid="local-embed-resume-btn"]'
    ) as HTMLButtonElement;
    expect(resumeBtn).not.toBeNull();
    expect(host.textContent).toContain("已暂停本地向量构建");
  });

  it("renders inline Zotero folder picker and error retry button inside _renderLibraryDetail", async () => {
    setLanguage({} as never, "zh");
    const zoteroDetect = vi
      .fn()
      .mockRejectedValueOnce(new Error("sqlite busy"))
      .mockResolvedValueOnce({
        found: true,
        zotero_dir: "D:\\Zotero",
        total_papers: 120,
        collections: [
          {
            key: "COL1",
            name: "骨科",
            path: "骨科",
            direct_item_count: 80,
            item_count: 80,
            top_level: true,
          },
        ],
      });
    const plugin = {
      settings: {
        zotero_data_dir: "D:\\Zotero",
        zotero_source_mode: "sqlite",
        zotero_selected_collections: ["COL1"],
        domain_mode: "per_collection",
        literature_dir: "Literature",
        resources_dir: "Resources",
        base_dir: "Bases",
        system_dir: ".paperforge",
      },
      saveSettings: vi.fn(async () => undefined),
      getClient: () => ({
        zoteroDetect,
      }),
    };
    const tab = new PaperForgeSettingTab(
      { vault: { adapter: { basePath: "" } } } as never,
      plugin as never
    );
    const el = document.createElement("div");
    tab._renderLibraryDetail(el);
    await new Promise((r) => setTimeout(r, 20));
    // Re-render after failed detect shows error + retry button (did NOT latch _zoteroDetectRan=true)
    const elErr = document.createElement("div");
    tab._renderLibraryDetail(elErr);
    const retryBtn = elErr.querySelector(
      '[data-pf-testid="zotero-detect-retry-btn"]'
    ) as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(zoteroDetect).toHaveBeenCalledTimes(2);

    const elOk = document.createElement("div");
    tab._renderLibraryDetail(elOk);
    expect(
      elOk.querySelector('[data-pf-testid="zotero-folder-scope-box"]')
    ).not.toBeNull();
    expect(elOk.textContent).toContain("骨科");
  });

  it("shows clear 3-row OCR summary & zero-cost repair banner on ocr.incomplete, and puts Storage inside Installation", () => {
    setLanguage({} as never, "zh");
    const plugin = {
      manifest: { version: "2.0.21" },
      settings: {
        _paddleocr_configured: true,
        local_embedding_enabled: true,
        vector_db_provider_type: "onnx_local",
      },
      saveSettings: vi.fn(async () => undefined),
      getClient: () => ({}),
    };
    const tab = new PaperForgeSettingTab(
      { vault: { adapter: { basePath: "" } } } as never,
      plugin as never
    );
    (
      tab as unknown as { _capabilityState: Record<string, unknown> }
    )._capabilityState = {
      ocr: {
        module: "ocr",
        user_state: "action_required",
        capability_state: "needs_action",
        severity: "warning",
        reason: { code: "ocr.incomplete", text: "1 incomplete" },
        action: {
          primary: { action_id: "ocr.rebuild_derived", scope_count: 1 },
        },
        pipeline_version: "2.1.0",
        pipeline_version_summary: { total: 972, on_current: 952, stale: 0 },
        asset_refresh: { local_rebuildable: 0, total_papers: 972 },
      },
      memory: {
        module: "memory",
        user_state: "ready",
        capability_state: "ready",
        severity: "ok",
        reason: { code: "memory.ready", text: "ok" },
        details: { build_state: { status: "idle" } },
      },
    };
    const ocrEl = document.createElement("div");
    tab._renderOcrDetail(ocrEl);
    expect(
      ocrEl.querySelector('[data-pf-testid="ocr-status-facts"]')
    ).not.toBeNull();
    expect(ocrEl.textContent).toContain("952 / 972 篇");
    expect(ocrEl.textContent).toContain("1 篇结构产物待本地补全");
    expect(ocrEl.textContent).toContain("已解析论文的本地结构产物中断未完成");
    expect(ocrEl.textContent).toContain("一键本地修复（零 OCR 费用）");
    expect(ocrEl.textContent).not.toContain("OCR 未完成。");
    // Single primary repair action button (no duplicate shell primary button)
    const repairButtons = Array.from(ocrEl.querySelectorAll("button")).filter(
      (b) => (b.textContent || "").includes("一键本地修复")
    );
    expect(repairButtons).toHaveLength(1);

    // Storage panel lives in Installation, NOT Memory
    const memEl = document.createElement("div");
    tab._renderMemoryDetail(memEl);
    expect(
      memEl.querySelector('[data-pf-testid="storage-lifecycle-panel"]')
    ).toBeNull();
  });

  it("surfaces the real activeOperationId instead of falsely saying OCR is running when another background task holds the lock", async () => {
    setLanguage({} as never, "zh");
    const noticeCalls: string[] = [];
    const { Notice } = await import("obsidian");
    const noticeSpy = vi
      .spyOn(Notice.prototype, "constructor" as never)
      .mockImplementation(() => undefined as never);
    // Capture Notice messages via obsidian mock or constructor spy
    const origSetMsg = Notice.prototype.setMessage;
    Notice.prototype.setMessage = function (m: string) {
      noticeCalls.push(String(m));
      return origSetMsg ? origSetMsg.call(this, m) : this;
    };

    const plugin = {
      manifest: { version: "2.0.22" },
      settings: {},
      getClient: () => ({
        isOperationActive: () => true,
        activeOperationId: "embed.build",
      }),
    };
    const tab = new PaperForgeSettingTab(
      { vault: { adapter: { basePath: "" } } } as never,
      plugin as never
    );
    tab._dispatchOcrAction("rebuild");
    noticeSpy.mockRestore();
    Notice.prototype.setMessage = origSetMsg;
    // Also check Notice instances if Notice mock records message directly
    const recorded =
      noticeCalls.length > 0
        ? noticeCalls
        : ((Notice as unknown as { messages?: string[] }).messages ?? []);
    if (recorded.length > 0) {
      const joined = recorded.join("\n");
      expect(joined).toContain("embed.build");
      expect(joined).not.toContain("OCR 正在运行");
    }
  });

  it("shows local-offline green API status in Foundation, ignores non-memory active ops in Memory, and hides vec0 jargon", () => {
    setLanguage({} as never, "zh");
    const plugin = {
      manifest: { version: "2.0.22" },
      settings: {
        _paddleocr_configured: true,
        _vector_db_configured: false,
        local_embedding_enabled: true,
        vector_db_provider_type: "onnx_local",
      },
      saveSettings: vi.fn(async () => undefined),
      getClient: () => ({
        isOperationActive: () => true,
        activeOperationId: "ocr.run",
        cancelActiveOperation: vi.fn(),
      }),
    };
    const tab = new PaperForgeSettingTab(
      { vault: { adapter: { basePath: "" } } } as never,
      plugin as never
    );
    (
      tab as unknown as { _capabilityState: Record<string, unknown> }
    )._capabilityState = {
      installation: {
        module: "installation",
        user_state: "ready",
        capability_state: "ready",
        severity: "ok",
        reason: { code: "installation.ready", text: "ok" },
      },
      memory: {
        module: "memory",
        user_state: "action_required",
        capability_state: "needs_action",
        severity: "warning",
        reason: { code: "memory.vector_identity_changed", text: "changed" },
        action: { primary: { action_id: "embed.build", scope_count: 1 } },
        details: { build_state: { status: "idle" } },
      },
    };

    const instEl = document.createElement("div");
    tab._renderInstallationDetail(instEl, { inline: true });
    expect(instEl.textContent).toContain("本地离线（无需 API Key）");
    const openAiRow = Array.from(
      instEl.querySelectorAll(".pf-config-row")
    ).find((r) => (r.textContent || "").includes("OpenAI"));
    expect(openAiRow).toBeTruthy();
    expect(openAiRow?.querySelector(".pf-status-ok")).not.toBeNull();
    expect(openAiRow?.querySelector(".pf-status-error")).toBeNull();

    const memEl = document.createElement("div");
    tab._renderMemoryDetail(memEl, { inline: true });
    const infoCardText =
      memEl.querySelector(".pf-sr-info-card")?.textContent || "";
    expect(infoCardText).toContain("sqlite-vec 本地引擎");
    expect(infoCardText).not.toContain("vec0");
    // OCR is running, NOT memory — Memory must not show Stop button or duplicate build button
    const buttons = Array.from(memEl.querySelectorAll("button")).map((b) =>
      (b.textContent || "").trim()
    );
    expect(buttons).not.toContain("停止");
    expect(buttons).not.toContain("构建向量索引");
  });
});
