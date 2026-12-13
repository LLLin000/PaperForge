import "obsidian-test-mocks/jest-setup";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { PaperForgeClient } from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";
import { createUnknownEnvelope } from "../src/constants";
import { setLanguage } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";
import { VaultStateStore } from "../src/state/vault-store";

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
    function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = this.ownerDocument.createElement("div");
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text) el.textContent = opts.text;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      }
      this.appendChild(el);
      return el;
    }
  );
  polyfill(
    "createEl",
    function (
      this: HTMLElement,
      tag: string,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = this.ownerDocument.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text) el.textContent = opts.text;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      }
      this.appendChild(el);
      return el;
    }
  );
});

describe("Phase 3 convergence & anti-flicker guarantees", () => {
  it("daemonOcrUpgrades surfaces runtime_outdated instead of swallowing sync-ocr-plan error", async () => {
    const mockTransport: Transport = {
      execute: vi.fn(async () => {
        const err = new Error(
          "argument {status,sync-registry,rebuild-db}: invalid choice: 'sync-ocr-plan'"
        ) as Error & { stderr?: string };
        err.stderr = "invalid choice: 'sync-ocr-plan'";
        throw err;
      }),
      rpc: vi.fn(async () =>
        JSON.stringify({
          ok: true,
          data: {
            catalog_refresh_needed: true,
            plan_complete: false,
            target_engine_version: "0.1.5",
            evaluated_papers: 953,
            upgradeable_count: 0,
            derived_only_count: 0,
            cloud_ocr_count: 0,
          },
        })
      ),
    };
    const client = new PaperForgeClient({ transport: mockTransport });
    const report = await client.daemonOcrUpgrades();
    expect(report).not.toBeNull();
    expect(report?.plan_complete).toBe(false);
    expect(report?.refresh_error_code).toBe("runtime_outdated");
    expect(report?.refresh_error).toContain("sync-ocr-plan");
  });

  it("VaultStateStore.applyTaskUpdated tracks active Python jobs without firing storage settled notices", () => {
    const store = new VaultStateStore();
    const settledSpy = vi.fn();
    store.onSettled(settledSpy);

    store.applyTaskUpdated({
      job_id: "job_py_ocr_1",
      kind: "ocr",
      status: "running",
      current: 3,
      total: 10,
    });
    expect(store.hasActiveKind("ocr")).toBe(true);
    expect(store.getActiveByKind("ocr")?.current).toBe(3);

    store.applyTaskUpdated({
      job_id: "job_py_ocr_1",
      kind: "ocr",
      status: "succeeded",
    });
    expect(store.hasActiveKind("ocr")).toBe(false);
    expect(settledSpy).not.toHaveBeenCalled();
  });

  it("refreshIfOpen skips display() on storage tab and _refreshAllReadModels({background:true}) suppresses unchanged redraws", async () => {
    const mkReady = (mod: Parameters<typeof createUnknownEnvelope>[0]) => ({
      ...createUnknownEnvelope(mod),
      user_state: "ready" as const,
      capability_state: "ready" as const,
    });
    const app = { vault: { adapter: { basePath: "/tmp/v" } } } as never;
    const client = {
      invalidateCache: vi.fn(),
      probe: vi.fn(async (mod: Parameters<typeof createUnknownEnvelope>[0]) =>
        mkReady(mod)
      ),
      probeAll: vi.fn(async () => ({
        modules: {
          installation: mkReady("installation"),
          ocr: mkReady("ocr"),
          memory: mkReady("memory"),
        },
        orphans: { count: 0, orphans: [] },
      })),
    };
    const plugin = {
      settings: {},
      manifest: { version: "2.0.31" },
      getClient: () => client,
      getActiveBackgroundTasks: () => [],
      _capabilityStateCache: undefined,
      saveSettings: vi.fn(async () => {}),
      saveData: vi.fn(async () => {}),
    } as never;

    const tab = new PaperForgeSettingTab(app, plugin);
    const internals = tab as unknown as {
      _isOpen: boolean;
      activeTab: string;
      _capabilityState: Record<string, unknown>;
      _resolveRuntimeCommand: () => { command: string; args: string[] };
      display: () => void;
      refreshTaskProgress: () => void;
      refreshIfOpen: () => void;
      _refreshAllReadModels: (opts?: {
        background?: boolean;
        silent?: boolean;
      }) => void;
    };
    internals._isOpen = true;
    internals.activeTab = "storage";
    internals._capabilityState = {
      installation: mkReady("installation"),
      ocr: mkReady("ocr"),
      memory: mkReady("memory"),
    };
    internals._resolveRuntimeCommand = () => ({ command: "python", args: [] });
    const displaySpy = vi
      .spyOn(internals, "display")
      .mockImplementation(() => {});
    const progressSpy = vi
      .spyOn(internals, "refreshTaskProgress")
      .mockImplementation(() => {});

    internals.refreshIfOpen();
    expect(displaySpy).not.toHaveBeenCalled();
    expect(progressSpy).toHaveBeenCalledTimes(1);

    internals.activeTab = "overview";
    const refreshIfOpenSpy = vi.spyOn(internals, "refreshIfOpen");
    internals._refreshAllReadModels({ background: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(refreshIfOpenSpy).not.toHaveBeenCalled();
  });

  it("local embedding card renders calm deferred-for-ocr bar when deferred_for_ocr is true", async () => {
    setLanguage("zh");
    const app = {} as never;
    const cli = {
      getLocalEmbedStatus: vi.fn(async () => ({
        enabled: true,
        provider_type: "onnx_local",
        status: "ready",
        model_ready: true,
        model_id: "minishlab/potion-multilingual-128M",
        total_bytes: 100,
        downloaded_bytes: 100,
        progress_pct: 100,
        active_ep: "Model2Vec-CPU",
        active_job_kind: "",
        deferred_for_ocr: true,
        active_ocr_kind: "ocr",
        pending_papers: 12,
        ocr_done: 951,
        embedded_papers: 939,
        error: "",
      })),
    };
    const plugin = {
      settings: {
        local_embedding_enabled: true,
        vector_db_provider_type: "onnx_local",
      },
      getClient: () => cli,
    } as never;
    const tab = new PaperForgeSettingTab(app, plugin) as unknown as {
      _renderLocalEmbeddingCard: (host: HTMLElement, isZh: boolean) => void;
    };
    const host = document.createElement("div");
    tab._renderLocalEmbeddingCard(host, true);
    await new Promise((r) => setTimeout(r, 20));

    const deferredBar = host.querySelector(
      '[data-pf-testid="local-embed-deferred-bar"]'
    );
    expect(deferredBar).not.toBeNull();
    expect(deferredBar?.textContent).toContain("OCR");
    expect(deferredBar?.textContent).toContain("12");
  });
});
