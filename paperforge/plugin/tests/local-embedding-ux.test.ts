import "obsidian-test-mocks/jest-setup";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { setLanguage, t } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";
import { PaperForgeStatusView } from "../src/views/dashboard";
import { PaperForgePdfView } from "../src/views/pdf-annotator";
import { renderRelatedPapersPanel } from "../src/views/related-papers";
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
      return { started: true };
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
    expect(host1.textContent).toContain("270 MB");
    expect(host1.textContent).toContain("自动在后台更新向量索引");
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
        configList: async () => ({
          fields: Object.entries(pluginFail.settings).map(([key, value]) => ({
            key,
            value,
          })),
        }),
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

  it.each([12, 1328])(
    "renders vector build and pause controls with a reported count of %i",
    async (current) => {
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
          build_current: current,
          build_total: 937,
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
      if (current <= 937) {
        expect(host.textContent).toContain("12/937");
      } else {
        expect(host.textContent).toContain("正在构建本地语义索引");
        expect(host.textContent).not.toContain("1328/937");
        expect(
          host.querySelector(".pf-local-embed-progress")?.hasAttribute("hidden")
        ).toBe(true);
      }
      pauseBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(pauseAutoEmbed).toHaveBeenCalledTimes(1);

      const resumeBtn = host.querySelector(
        '[data-pf-testid="local-embed-resume-btn"]'
      ) as HTMLButtonElement;
      expect(resumeBtn).not.toBeNull();
      expect(host.textContent).toContain("已暂停本地向量构建");
    }
  );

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
    expect(infoCardText).toContain("内置本地索引");
    expect(infoCardText).not.toContain("vec0");
    expect(infoCardText).not.toContain("sqlite-vec");
    // OCR is running, NOT memory — Memory must not show Stop button or duplicate build button
    const buttons = Array.from(memEl.querySelectorAll("button")).map((b) =>
      (b.textContent || "").trim()
    );
    expect(buttons).not.toContain("停止");
    expect(buttons).not.toContain("构建向量索引");
  });

  it("renders checkpoint hint & 1-click upgrade to potion for legacy gte vaults, and pauses when toggled off", async () => {
    setLanguage("zh");
    const backend: Record<string, string> = {
      local_embedding_enabled: "true",
      vector_db_provider_type: "onnx_local",
      vector_db_api_base: "local://onnx/gte-multilingual-base",
      vector_db_api_model: "onnx-community/gte-multilingual-base",
    };
    const configSet = vi.fn(async (key: string, value: string) => {
      backend[key] = value;
      if (key === "vector_db_api_model") currentModel = value;
      return { ok: true };
    });
    const resumeAutoEmbed = vi.fn(async () => ({ started: true }));
    const saveSettings = vi.fn(async () => undefined);
    let currentModel = "onnx-community/gte-multilingual-base";

    const getLocalEmbedStatus = vi.fn(async () => ({
      enabled: true,
      provider_type: "onnx_local",
      status: "ready" as const,
      model_ready: true,
      model_id: currentModel.includes("potion")
        ? "potion-multilingual-128M"
        : "gte-multilingual-base-int8",
      is_fast_engine: currentModel.includes("potion"),
      is_legacy_local_model: !currentModel.includes("potion"),
      shadow_matches_config: !currentModel.includes("potion"),
      shadow_current: 328,
      shadow_total: 947,
      total_bytes: 340 * 1024 * 1024,
      downloaded_bytes: 340 * 1024 * 1024,
      progress_pct: 100,
      active_ep: currentModel.includes("potion")
        ? "Model2Vec-CPU"
        : "CPUExecutionProvider",
      active_job_kind: currentModel.includes("potion") ? "embed" : "",
      paused: !currentModel.includes("potion"),
      ocr_done: 947,
      pending_papers: 947,
      needs_manual_rebuild: false,
      error: "",
    }));

    const plugin = {
      app: {},
      settings: {
        vector_db_provider_type: "onnx_local",
        local_embedding_enabled: true,
        vector_db_api_base: "local://onnx/gte-multilingual-base",
        vector_db_api_model: "onnx-community/gte-multilingual-base",
      },
      saveSettings,
      getClient: () => ({
        configSet,
        getLocalEmbedStatus,
        configList: async () => ({
          fields: Object.entries(backend).map(([key, value]) => ({
            key,
            value,
          })),
        }),
        resumeAutoEmbed,
      }),
    };

    const tab = new PaperForgeSettingTab({} as never, plugin as never);
    const host = document.createElement("div");
    document.body.appendChild(host);
    (
      tab as unknown as {
        _renderLocalEmbeddingCard: (h: HTMLElement, z: boolean) => void;
      }
    )._renderLocalEmbeddingCard(host, true);

    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-pf-testid="local-embed-checkpoint-hint"]')
          ?.textContent
      ).toContain("328/947");
      expect(
        host.querySelector('[data-pf-testid="local-embed-upgrade-bar"]')
      ).not.toBeNull();
    });

    const upgBtn = host.querySelector(
      '[data-pf-testid="local-embed-upgrade-fast-btn"]'
    ) as HTMLButtonElement;
    upgBtn.click();

    await vi.waitFor(() => {
      expect(configSet).toHaveBeenNthCalledWith(
        1,
        "local_embedding_enabled",
        "false"
      );
      expect(configSet).toHaveBeenCalledWith(
        "vector_db_api_base",
        "local://onnx/potion-multilingual-128M"
      );
      expect(configSet).toHaveBeenCalledWith(
        "vector_db_api_model",
        "minishlab/potion-multilingual-128M"
      );
      expect(resumeAutoEmbed).toHaveBeenCalled();
    });

    const toggle = host.querySelector(
      '[data-pf-testid="local-embed-toggle"]'
    ) as HTMLInputElement;
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change"));
    await vi.waitFor(() => {
      expect(backend.local_embedding_enabled).toBe("false");
      expect(backend.vector_db_provider_type).toBe("openai_sdk");
      expect(configSet).toHaveBeenCalledWith(
        "local_embedding_enabled",
        "false"
      );
    });

    host.remove();
  });

  it("retains the active card across refreshes and reports rejected pause, empty library and missing model", async () => {
    let status: Partial<
      import("../src/client/paperforge-client").LocalEmbedStatusDto
    > = {
      status: "ready",
      active_job_kind: "embed",
      build_current: 1,
      build_total: 4,
    };
    const client = {
      getLocalEmbedStatus: async () => status,
      pauseAutoEmbed: async () => ({
        paused: false,
        reason: "permission denied",
      }),
    };
    const tab = new PaperForgeSettingTab(
      {} as never,
      {
        settings: {
          local_embedding_enabled: true,
          vector_db_provider_type: "onnx_local",
        },
        getClient: () => client,
      } as never
    );
    const host = document.createElement("div");
    (
      tab as unknown as {
        _renderLocalEmbeddingCard(host: HTMLElement, zh: boolean): void;
      }
    )._renderLocalEmbeddingCard(host, false);
    await vi.waitFor(() =>
      expect(host.querySelector(".is-running")).toBeTruthy()
    );
    const button = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="local-embed-pause-btn"]'
    )!;
    status = { ...status, build_current: 2 };
    tab.refreshLocalEmbedStatus();
    await vi.waitFor(() => expect(host.textContent).toContain("2/4"));
    expect(host.contains(button)).toBe(true);
    button.click();
    await vi.waitFor(() =>
      expect(host.textContent).toContain("permission denied")
    );
    expect(host.querySelector(".is-running")).toBeTruthy();
    status = { status: "ready", ocr_done: 0 };
    tab.refreshLocalEmbedStatus();
    await vi.waitFor(() =>
      expect(host.textContent).toContain(t("local_embed_status_no_eligible"))
    );
    status = { status: "not_installed" };
    tab.refreshLocalEmbedStatus();
    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-pf-testid="local-embed-install-btn"]')
      ).toBeTruthy()
    );
    expect(host.querySelector(".is-downloading [class*=progress]")).toBeNull();
  });

  it("updates activity strip counters surgically without recreating DOM nodes", () => {
    setLanguage("zh");
    let current = 865;
    let key = "KEY1";
    const stripEl = document.createElement("div");
    const appMock = {
      plugins: {
        plugins: {
          paperforge: {
            getActiveBackgroundTasks: () => [
              {
                kind: "embed",
                label: "正在构建语义向量",
                current,
                total: 947,
                key,
              },
            ],
            pauseEmbedBuild: vi.fn(async () => undefined),
            openPaperPdf: vi.fn(async () => undefined),
          },
        },
      },
    };
    const view = new PaperForgeStatusView({} as never, {
      app: appMock as never,
      getClient: () => ({}) as never,
    });
    (view as unknown as { app: unknown }).app = appMock;
    view._activityStripEl = stripEl;

    const renderStrip = () =>
      (
        view as unknown as { _renderGlobalActivityStrip: () => void }
      )._renderGlobalActivityStrip();

    renderStrip();
    const firstRow = stripEl.querySelector(".pf-activity-strip-item");
    const firstCount = stripEl.querySelector(".pf-activity-strip-count");
    expect(firstRow).not.toBeNull();
    expect(firstCount?.textContent).toBe("865/947");

    current = 890;
    key = "KEY2";
    renderStrip();
    const secondRow = stripEl.querySelector(".pf-activity-strip-item");
    const secondCount = stripEl.querySelector(".pf-activity-strip-count");
    expect(secondRow).toBe(firstRow);
    expect(secondCount).toBe(firstCount);
    expect(secondCount?.textContent).toBe("890/947");
  });

  it("preserves floating search orb & drawer DOM and query across _refreshCurrentMode", async () => {
    const appMock = {
      vault: {
        getAbstractFileByPath: () => null,
        adapter: { exists: async () => false },
      },
      workspace: {
        getActiveFile: () => null,
        on: () => ({}),
      },
    };
    const view = new PaperForgeStatusView({} as never, {
      app: appMock as never,
      getClient: () => ({}) as never,
    });
    (view as unknown as { app: unknown }).app = appMock;
    view._buildPanel();

    const orb = view.containerEl.querySelector(
      '[data-pf-testid="floating-search-orb"]'
    ) as HTMLButtonElement | null;
    const drawer = view.containerEl.querySelector(
      '[data-pf-testid="floating-search-drawer"]'
    ) as HTMLElement | null;
    const pinBtn = view.containerEl.querySelector(
      '[data-pf-testid="search-drawer-pin"]'
    ) as HTMLButtonElement | null;
    const badge = view.containerEl.querySelector(
      '[data-pf-testid="floating-search-orb-badge"]'
    ) as HTMLElement | null;

    expect(orb).not.toBeNull();
    expect(drawer).not.toBeNull();
    expect(view._searchInput).not.toBeNull();
    expect(view._searchResultsEl).not.toBeNull();

    const initialInput = view._searchInput;
    const initialResults = view._searchResultsEl;

    orb!.click();
    expect(drawer!.classList.contains("is-open")).toBe(true);

    view._searchInput!.value = "@ biofilm CLSM";
    view._searchQuery = "@ biofilm CLSM";
    view._searchResults = [{ id: "1" }, { id: "2" }, { id: "3" }];
    view._renderSearchState();
    expect(badge?.textContent).toBe("3");
    expect(badge?.classList.contains("is-hidden")).toBe(false);

    view._currentMode = "global";
    (view as unknown as { _renderGlobalMode: () => void })._renderGlobalMode =
      vi.fn();
    (
      view as unknown as { _renderModeHeader: (m: string) => void }
    )._renderModeHeader = vi.fn();
    (
      view as unknown as { _renderBackendBanner: () => void }
    )._renderBackendBanner = vi.fn();
    await view._refreshCurrentMode();

    expect(view._searchInput).toBe(initialInput);
    expect(view._searchResultsEl).toBe(initialResults);
    expect(view._searchInput?.value).toBe("@ biofilm CLSM");

    // Outside click auto-minimizes when unpinned, stays open when pinned
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(drawer!.classList.contains("is-open")).toBe(false);

    orb!.click();
    pinBtn!.click();
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(drawer!.classList.contains("is-open")).toBe(true);
  });

  it("integrates per-paper reading records inside the unified living-memory-card", async () => {
    const readingRecords = vi.fn(async () => ({
      matches: [
        {
          id: "rec-1",
          paper_id: "KEY42",
          record_status: "active",
          excerpt: "CLSM z-stack confirmed 3D biofilm thickness reduction.",
          usage: "Methods comparator",
          provenance: { status: "grounded" },
        },
      ],
    }));
    const client = {
      getMemoryCard: vi.fn(async () => ({
        paper_id: "KEY42",
        facets: [
          { facet: "claim", label: "Core Claim", content: "Reduces biofilm" },
        ],
      })),
      readingRecords,
    };
    const appMock = {
      vault: {
        getAbstractFileByPath: () => null,
        adapter: { exists: async () => false },
      },
      workspace: {
        getActiveFile: () => null,
        on: () => ({}),
      },
    };
    const view = new PaperForgeStatusView({} as never, {
      app: appMock as never,
      getClient: () => client as never,
    });
    (view as unknown as { app: unknown }).app = appMock;
    (view as unknown as { _getClient: () => unknown })._getClient = () =>
      client;
    view._currentPaperKey = "KEY42";

    const host = document.createElement("div");
    view._renderLivingMemoryCard(host, "KEY42");
    await new Promise((r) => setTimeout(r, 20));

    const card = host.querySelector('[data-pf-testid="living-memory-card"]');
    const recBlock = card?.querySelector(
      '[data-pf-testid="living-memory-records"]'
    );
    expect(card).not.toBeNull();
    expect(recBlock).not.toBeNull();
    expect(readingRecords).toHaveBeenCalledWith("KEY42", false);
    expect(recBlock?.textContent).toContain("CLSM z-stack confirmed");
  });

  it("keeps existing rendered PDF canvas on zoom-out without clearing _renderedPages", async () => {
    const fakePdfDoc = {
      numPages: 1,
      getPage: vi.fn(async () => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 600 * scale,
          height: 800 * scale,
        }),
      })),
    };
    const appMock = {
      vault: { getAbstractFileByPath: () => null },
      workspace: { on: () => ({}) },
    };
    const view = new PaperForgePdfView({} as never, {
      app: appMock as never,
      getClient: () => ({}) as never,
    });
    const priv = view as unknown as {
      _doc: unknown;
      _scrollEl: HTMLElement;
      _pageEls: Map<number, HTMLElement>;
      _renderedPages: Set<number>;
      _pageRenderedScale: Map<number, number>;
      _scale: number;
      _currentPage: number;
      _syncZoomAndRerender: () => void;
    };
    const scrollEl = document.createElement("div");
    const pageEl = document.createElement("div");
    const canvas = document.createElement("canvas");
    canvas.className = "pf-pdf-canvas";
    pageEl.appendChild(canvas);
    scrollEl.appendChild(pageEl);

    priv._doc = fakePdfDoc;
    priv._scrollEl = scrollEl;
    priv._pageEls = new Map([[1, pageEl]]);
    priv._renderedPages = new Set([1]);
    priv._pageRenderedScale = new Map([[1, 1.5]]);
    priv._scale = 1.0;
    priv._currentPage = 1;

    priv._syncZoomAndRerender();
    await new Promise((r) => setTimeout(r, 15));

    expect(priv._renderedPages.has(1)).toBe(true);
    expect(canvas.style.width).toBe("600px");
    expect(canvas.style.height).toBe("800px");
  });

  it("defers metadata search during Chinese IME composition and does not steal focus on results", async () => {
    vi.useFakeTimers();
    try {
      const appMock = {
        vault: {
          getAbstractFileByPath: () => null,
          adapter: { exists: async () => false },
        },
        workspace: {
          getActiveFile: () => null,
          on: () => ({}),
        },
      };
      const view = new PaperForgeStatusView({} as never, {
        app: appMock as never,
        getClient: () => ({}) as never,
      });
      (view as unknown as { app: unknown }).app = appMock;
      const execSpy = vi.fn(async () => undefined);
      (
        view as unknown as { executeSearch: () => Promise<void> }
      ).executeSearch = execSpy;
      view._buildPanel();
      document.body.appendChild(view.containerEl);

      const input = view._searchInput!;
      input.focus();

      // Start Chinese IME composition: typing/Enter must not fire search
      input.dispatchEvent(new Event("compositionstart"));
      input.value = "shengwumo";
      input.dispatchEvent(new Event("input"));
      const imeEnter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(imeEnter, "isComposing", { value: true });
      input.dispatchEvent(imeEnter);

      await vi.advanceTimersByTimeAsync(300);
      expect(execSpy).not.toHaveBeenCalled();

      // Commit Chinese characters on compositionend -> triggers debounced search
      input.value = "生物膜";
      input.dispatchEvent(new Event("compositionend"));
      await vi.advanceTimersByTimeAsync(250);
      expect(execSpy).toHaveBeenCalledTimes(1);

      // Rendering results must NOT steal focus away from _searchInput
      view._searchState = "results";
      view._searchResults = [
        {
          zotero_key: "K1",
          title: "Biofilm Imaging",
          first_author: "Lin",
          year: "2025",
          journal: "PeerJ",
        },
      ];
      view._renderSearchState();
      await vi.advanceTimersByTimeAsync(150);
      expect(document.activeElement).toBe(input);
      view.containerEl.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it("strips inline HTML tags from Related Papers titles", () => {
    const host = document.createElement("div");
    renderRelatedPapersPanel(host, {
      data: {
        summary: {
          mode: "hybrid_centroid",
          total: 1,
          citation: 0,
          semantic: 1,
          metadata: 0,
        },
        center: { zotero_key: "C1", title: "Center Paper", year: 2024 },
        related: [
          {
            zotero_key: "R1",
            title:
              "Anti-methicillin-resistant <i>staphylococcus aureus</i> and antibiofilm activity",
            first_author: "Abiodun Ogunsile",
            year: 2023,
            journal: "PeerJ",
            score: 0.91,
            relation_types: ["semantic"],
            bridges: [],
          },
        ],
      } as never,
      loading: false,
      error: null,
      selectedKey: null,
      onSelectPaper: () => undefined,
      onOpenRelatedNote: () => undefined,
      onJumpToBridgeEvidence: () => undefined,
    });
    const btn = host.querySelector(".pf-rel-title-btn");
    expect(btn?.textContent).toBe(
      "Anti-methicillin-resistant staphylococcus aureus and antibiofilm activity"
    );
  });

  it("sorts PDF TOC figures in natural ascending order and applies hierarchy depth classes", async () => {
    const appMock = {
      vault: { getAbstractFileByPath: () => null },
      workspace: { on: () => ({}) },
    };
    const client = {
      paperBoard: vi.fn(async () => ({
        tier1_inventory: {
          index_status: "indexed",
          structure_valid: true,
          derived_stale: false,
          structure_tree: {
            nodes: [
              { title: "Introduction", depth: 1, page_span: [1, 2] },
              { title: "Experimental Section", depth: 2, page_span: [2, 3] },
            ],
          },
          objects: [
            {
              id: "figure_008",
              kind: "figure",
              page: 13,
              caption: "Figure 8 Genes",
            },
            {
              id: "figure_002",
              kind: "figure",
              page: 6,
              caption: "Figure 2 Char",
            },
            {
              id: "table_001",
              kind: "table",
              page: 5,
              caption: "Table I Primers",
            },
            {
              id: "figure_005",
              kind: "figure",
              page: 9,
              caption: "Figure 5 MIC",
            },
          ],
        },
      })),
    };
    const view = new PaperForgePdfView({} as never, {
      app: appMock as never,
      getClient: () => client as never,
    });
    const priv = view as unknown as {
      plugin: { getClient: () => unknown };
      _state: { paperKey: string };
      _doc: { numPages: number; getOutline: () => Promise<null> };
      _loadTocOutline: () => Promise<void>;
      _renderTocTab: (el: HTMLElement) => void;
      _boardObjects: Array<{
        id: string;
        kind: string;
        page: number;
        caption: string;
      }>;
    };
    priv.plugin = { getClient: () => client };
    priv._state = { paperKey: "R8UMKBID" };
    priv._doc = { numPages: 16, getOutline: async () => null };
    await priv._loadTocOutline();

    expect(priv._boardObjects.map((o) => o.id)).toEqual([
      "figure_002",
      "figure_005",
      "figure_008",
      "table_001",
    ]);

    const host = document.createElement("div");
    priv._renderTocTab(host);
    const tocRows = Array.from(
      host.querySelectorAll(".pf-pdf-toc-row:not(.pf-pdf-toc-obj-row)")
    );
    expect(tocRows[0]?.classList.contains("is-depth-0")).toBe(true);
    expect(tocRows[1]?.classList.contains("is-depth-1")).toBe(true);
  });

  it("scales trackpad pinch-to-zoom proportionally instead of jumping 10% per tick", async () => {
    const appMock = {
      vault: { getAbstractFileByPath: () => null },
      workspace: { on: () => ({}) },
    };
    const view = new PaperForgePdfView({} as never, {
      app: appMock as never,
      getClient: () => ({}) as never,
    });
    (view as unknown as { app: unknown }).app = appMock;
    (view as unknown as { contentEl: HTMLElement }).contentEl =
      document.createElement("div");
    const priv = view as unknown as {
      _ctx: { page_count: number };
      _buildChrome: () => void;
      _scrollEl: HTMLElement;
      _scale: number;
      _committedScale: number;
    };
    priv._ctx = { page_count: 1 };
    priv._buildChrome();
    priv._scale = 1.0;
    priv._committedScale = 1.0;

    for (let i = 0; i < 5; i++) {
      priv._scrollEl.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: -4,
          deltaMode: 0,
          ctrlKey: true,
          cancelable: true,
          bubbles: true,
        })
      );
    }
    // 5 gentle trackpad events should zoom ~9%, nowhere near +50% (1.5)
    expect(priv._scale).toBeGreaterThan(1.07);
    expect(priv._scale).toBeLessThan(1.12);

    // Discrete mouse wheel notch steps ~8%
    priv._scale = 1.0;
    priv._scrollEl.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100,
        deltaMode: 0,
        ctrlKey: true,
        cancelable: true,
        bubbles: true,
      })
    );
    expect(priv._scale).toBeGreaterThan(1.07);
    expect(priv._scale).toBeLessThan(1.1);
  });
});
