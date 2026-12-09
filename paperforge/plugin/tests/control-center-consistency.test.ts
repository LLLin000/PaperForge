// @vitest-environment jsdom
import { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, createUnknownEnvelope } from "../src/constants";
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
});
