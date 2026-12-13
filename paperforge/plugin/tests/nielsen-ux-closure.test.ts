import { describe, it, expect, vi } from "vitest";
import { App } from "obsidian";
import { PaperForgeSettingTab } from "../src/settings";
import { DEFAULT_SETTINGS, setLanguage } from "../src/i18n";
import {
  normalizeAgentPresenceSnapshot,
  type ProbeEnvelope,
} from "../src/client/paperforge-client";

function createReadyEnvelope(
  module: ProbeEnvelope["module"],
  text = "Ready"
): ProbeEnvelope {
  return {
    schema_version: 2,
    module,
    capability_state: "ready",
    activity_state: "idle",
    activity_label: null,
    activity_progress: null,
    severity: "ok",
    reason: { code: `${module}.ready`, text },
    action: { primary: null },
    notices: [],
    user_state: "ready",
    capability_kind:
      module === "installation" || module === "library"
        ? "required"
        : "optional",
    maintenance_eligible: false,
    user_visible_failure: false,
    user_impact: null,
    updated_at: new Date().toISOString(),
    ttl_seconds: 300,
    pipeline_version: null,
  };
}

function attachObsidianDom<T extends HTMLElement>(el: T): T {
  const rec = el as unknown as {
    createDiv: (opts?: Record<string, unknown>) => HTMLElement;
    createEl: (tag: string, opts?: Record<string, unknown>) => HTMLElement;
    empty: () => void;
    addClass: (...cls: string[]) => void;
    removeClass: (...cls: string[]) => void;
    setText: (txt: string) => void;
  };
  rec.empty = () => el.replaceChildren();
  rec.addClass = (...cls: string[]) =>
    cls
      .flatMap((c) => c.split(/\s+/))
      .filter(Boolean)
      .forEach((c) => el.classList.add(c));
  rec.removeClass = (...cls: string[]) =>
    cls
      .flatMap((c) => c.split(/\s+/))
      .filter(Boolean)
      .forEach((c) => el.classList.remove(c));
  rec.setText = (txt: string) => {
    el.textContent = txt;
  };
  rec.createEl = (tag: string, opts: Record<string, unknown> = {}) => {
    const child = document.createElement(tag);
    if (typeof opts.cls === "string") {
      child.className = opts.cls;
    }
    if (typeof opts.text === "string") {
      child.textContent = opts.text;
    }
    if (opts.attr && typeof opts.attr === "object") {
      for (const [k, v] of Object.entries(
        opts.attr as Record<string, string | number | boolean>
      )) {
        if (v !== undefined && v !== null) {
          child.setAttribute(k, String(v));
        }
      }
    }
    attachObsidianDom(child);
    el.appendChild(child);
    return child;
  };
  rec.createDiv = (opts: Record<string, unknown> = {}) =>
    rec.createEl("div", opts);
  return el;
}

(globalThis as unknown as { createDiv?: () => HTMLElement }).createDiv = () =>
  attachObsidianDom(document.createElement("div"));

describe("Nielsen heuristics UX & state consistency closure", () => {
  it("H2: filters synthetic benchmark/test agent names such as 'bench' from presence standby badge", () => {
    const snap = normalizeAgentPresenceSnapshot(
      {
        state: "configured_idle",
        has_connected_before: true,
        last_client_name: "bench",
        historical_clients: [
          { client_name: "bench", last_seen_at: "2026-12-13T00:00:00Z" },
        ],
        configured_platforms: ["claude"],
      },
      "/tmp/vault"
    );
    expect(snap.last_client_name).toBe("");
    expect(snap.historical_clients).toEqual([]);
    expect(snap.has_connected_before).toBe(false);
    expect(snap.state).toBe("configured_idle");
  });

  it("H1/H5/H6/H8: hides onboarding pricing caption when configured, disables refresh while syncing, and exposes OCR conflict count", () => {
    setLanguage("zh");
    const app = {
      vault: { adapter: { basePath: "/tmp/v" } },
    } as unknown as App;
    const plugin = {
      settings: {
        ...DEFAULT_SETTINGS,
        language: "zh",
        _setup_complete: true,
        _paddleocr_configured: true,
        _vector_db_configured: true,
        local_embedding_enabled: true,
        vector_db_provider_type: "onnx_local",
        vector_db_api_model: "minishlab/potion-multilingual-128M",
        zotero_data_dir: "D:/Zotero",
      },
      manifest: { version: "2.0.31" },
      saveSettings: vi.fn().mockResolvedValue(undefined),
      getClient: vi.fn().mockReturnValue(null),
      getRuntimeStatus: vi.fn().mockReturnValue(null),
      isHealing: vi.fn().mockReturnValue(false),
      isRuntimeUpdating: vi.fn().mockReturnValue(false),
      isDaemonUpdating: vi.fn().mockReturnValue(false),
      getUpgradePlanCache: vi.fn().mockReturnValue(null),
      getBackgroundTaskSummary: vi.fn((kind: string) =>
        kind === "sync"
          ? {
              phaseText: "正在收口更新工作区与面板数据…",
              current: 5,
              total: 5,
              startedAt: Date.now(),
            }
          : null
      ),
      hasActiveKind: vi.fn((kind: string) => kind === "sync"),
      _autoSyncRunning: true,
      isSyncing: vi.fn().mockReturnValue(true),
      getAgentPresence: vi.fn().mockReturnValue({
        state: "configured_idle",
        active_sessions: [],
        total_active: 0,
        configured_platforms: ["claude"],
        historical_clients: [],
        has_connected_before: false,
        last_client_name: "",
        setup_checklist: {
          connected: false,
          instructions_injected: false,
          vault_reconciled: false,
          tools_ready: false,
        },
      }),
    };

    const tab = new PaperForgeSettingTab(app, plugin as never);
    (
      tab as unknown as { _capabilityState: Record<string, ProbeEnvelope> }
    )._capabilityState = {
      installation: createReadyEnvelope("installation", "OK"),
      library: {
        ...createReadyEnvelope("library", "OK"),
        details: { paper_count: 972 },
      },
      ocr: {
        ...createReadyEnvelope("ocr", "Conflict"),
        capability_state: "needs_action",
        user_state: "action_required",
        reason: { code: "ocr.source_conflict", text: "Source conflict" },
        action: {
          primary: {
            action_id: "ocr.report_issue",
            verb: "investigate",
            label: "Report OCR issue",
            scope_count: 9,
          },
        },
        ocr_counts: {
          with_pdf: 943,
          parsed: 943,
          no_pdf: 20,
          source_conflict: 9,
          local_rebuildable: 0,
        },
      },
      memory: createReadyEnvelope("memory", "OK"),
      maintenance: createReadyEnvelope("maintenance", "OK"),
      help: createReadyEnvelope("help", "OK"),
    };

    const host = attachObsidianDom(document.createElement("div"));
    (
      tab as unknown as { _renderControlCenter: (el: HTMLElement) => void }
    )._renderControlCenter(host);

    // H8: onboarding pricing caption hidden once both OCR & Embedding are configured
    expect(host.textContent).not.toContain("PaperForge 本身不收费");
    // H1/H5: Hero refresh button is disabled during active sync
    const refreshBtn = host.querySelector(
      ".pf-cc-summary-refresh"
    ) as HTMLButtonElement | null;
    expect(refreshBtn?.disabled).toBe(true);
    expect(refreshBtn?.textContent).toContain("同步中");
    // H6: OCR overview row surfaces conflict reason directly
    const ocrRow = host.querySelector('[data-module="ocr"]');
    expect(ocrRow?.textContent).toContain("9 篇源文件冲突待核对");
  });

  it("H1/H9: _renderMemoryDetail exposes metadata index refresh button for local ONNX on memory.index_stale", () => {
    setLanguage("zh");
    const app = {
      vault: { adapter: { basePath: "/tmp/v" } },
    } as unknown as App;
    const plugin = {
      settings: {
        ...DEFAULT_SETTINGS,
        language: "zh",
        local_embedding_enabled: true,
        vector_db_provider_type: "onnx_local",
        vector_db_api_model: "minishlab/potion-multilingual-128M",
      },
      manifest: { version: "2.0.31" },
      getClient: vi.fn().mockReturnValue({
        memoryStatus: vi.fn().mockResolvedValue({ paper_count_db: 972 }),
        embedStatus: vi.fn().mockResolvedValue({ model: "potion" }),
      }),
      saveSettings: vi.fn().mockResolvedValue(undefined),
    };
    const tab = new PaperForgeSettingTab(app, plugin as never);
    (
      tab as unknown as { _capabilityState: Record<string, ProbeEnvelope> }
    )._capabilityState = {
      memory: {
        ...createReadyEnvelope("memory", "Stale"),
        reason: { code: "memory.index_stale", text: "Index stale" },
        details: {
          build_state: { status: "completed", current: 946, total: 946 },
        },
      },
    };
    const host = attachObsidianDom(document.createElement("div"));
    tab._renderMemoryDetail(host, { inline: true });
    expect(host.textContent).toMatch(/刷新元数据索引|Refresh metadata index/);
  });

  it("H3/H7/H9: _renderOcrDetail renders inline source_conflict resolver with direct 1-click actions", async () => {
    setLanguage("zh");
    const app = {
      vault: { adapter: { basePath: "/tmp/v" } },
    } as unknown as App;
    const ocrConflicts = vi.fn().mockResolvedValue({
      total: 1,
      conflicts: [
        {
          zotero_key: "2ZBAK9VY",
          title: "Predictors of Death or Severe Impairment",
          conflict_kind: "content_mismatch",
          current_pdf_name: "Glass_2024.pdf",
          current_pdf_path: "D:/Zotero/Glass_2024.pdf",
          current_pages: 15,
          recorded_pdf_name: "Supplemental Online Content.pdf",
          recorded_pages: 15,
          note_path: "",
          recommended_action: "re_ocr",
          candidates: [],
        },
      ],
    });
    const ocrResolveConflict = vi.fn().mockResolvedValue({
      zotero_key: "2ZBAK9VY",
      action: "accept_existing",
      resolved: true,
      source_issue: "",
    });
    const plugin = {
      settings: {
        ...DEFAULT_SETTINGS,
        language: "zh",
        _paddleocr_configured: true,
      },
      manifest: { version: "2.0.31" },
      getClient: vi.fn().mockReturnValue({ ocrConflicts, ocrResolveConflict }),
      _ocrUpgradesReport: {
        plan_complete: true,
        paper_states: {
          "2ZBAK9VY": { state: "source_conflict" },
        },
      },
    };
    const tab = new PaperForgeSettingTab(app, plugin as never);
    (
      tab as unknown as { _capabilityState: Record<string, ProbeEnvelope> }
    )._capabilityState = {
      ocr: {
        ...createReadyEnvelope("ocr", "Conflict"),
        capability_state: "needs_action",
        user_state: "action_required",
        reason: { code: "ocr.source_conflict", text: "Source conflict" },
        action: {
          primary: {
            action_id: "ocr.report_issue",
            verb: "investigate",
            label: "Report OCR issue",
            scope_count: 1,
          },
        },
        ocr_counts: {
          with_pdf: 943,
          parsed: 943,
          no_pdf: 20,
          source_conflict: 1,
          local_rebuildable: 0,
        },
      },
    };
    const host = attachObsidianDom(document.createElement("div"));
    document.body.appendChild(host);
    try {
      tab._renderOcrDetail(host, { inline: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(ocrConflicts).toHaveBeenCalledTimes(1);
      const resolver = host.querySelector(
        '[data-pf-testid="ocr-conflict-resolver"]'
      );
      expect(resolver).not.toBeNull();
      expect(resolver?.textContent).toContain(
        "Predictors of Death or Severe Impairment"
      );
      expect(resolver?.textContent).toMatch(/按正文重新解析|Re-OCR main PDF/);
      expect(resolver?.textContent).toMatch(/保留现有 OCR|Keep existing OCR/);

      // Clicking "Re-OCR" clears stale source_conflict state and dispatches mode="run"
      const runSpy = vi
        .spyOn(
          tab as unknown as {
            _runOcrForKeys: (keys: string[], opts?: { mode?: string }) => void;
          },
          "_runOcrForKeys"
        )
        .mockImplementation(() => {});
      const reOcrBtn = Array.from(
        resolver?.querySelectorAll("button") ?? []
      ).find((b) => /按正文重新解析|Re-OCR main PDF/.test(b.textContent ?? ""));
      expect(reOcrBtn).toBeDefined();
      reOcrBtn?.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(ocrResolveConflict).toHaveBeenCalledWith("2ZBAK9VY", "re_ocr", "");
      expect(
        plugin._ocrUpgradesReport.paper_states["2ZBAK9VY"]
      ).toBeUndefined();
      expect(runSpy).toHaveBeenCalledWith(["2ZBAK9VY"], { mode: "run" });
    } finally {
      host.remove();
    }
  });
});
