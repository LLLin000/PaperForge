/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

vi.mock("../src/release-notes.json", () => ({ default: { versions: [] } }));

vi.mock("obsidian", () => {
  class Component {
    load() {}
    unload() {}
  }
  class ItemView extends Component {
    app: unknown;
    leaf: unknown;
    containerEl = document.createElement("div");
    contentEl = document.createElement("div");
    constructor(leaf?: unknown) {
      super();
      this.leaf = leaf;
      this.containerEl.appendChild(document.createElement("div"));
      this.containerEl.appendChild(document.createElement("div"));
    }
    registerEvent() {}
  }
  class PluginSettingTab extends Component {
    app: unknown;
    plugin: unknown;
    containerEl: HTMLDivElement;
    constructor(app: unknown, plugin: unknown) {
      super();
      this.app = app;
      this.plugin = plugin;
      this.containerEl = document.createElement("div");
    }
    hide() {}
  }
  class Modal {
    app: unknown;
    contentEl = document.createElement("div");
    constructor(app: unknown) {
      this.app = app;
    }
    setTitle() {
      return this;
    }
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
  class Setting {
    settingEl = document.createElement("div");
    nameEl = document.createElement("div");
    descEl = document.createElement("div");
    controlEl = document.createElement("div");
    constructor(containerEl: HTMLElement) {
      containerEl.appendChild(this.settingEl);
    }
    setName() {
      return this;
    }
    setDesc() {
      return this;
    }
    setHeading() {
      return this;
    }
    setClass() {
      return this;
    }
    addButton() {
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
  }
  return {
    PluginSettingTab,
    Plugin: class extends Component {},
    ItemView,
    SuggestModal,
    Scope: class {},
    Menu: class {},
    App: class {},
    Modal,
    Setting,
    TFile: class {},
    Notice: vi.fn(),
    setIcon: vi.fn(),
    requestUrl: vi.fn(),
  };
});

import {
  PaperForgeSettingTab,
  extractCandidateParentTag,
  formatConflictCandidateOptionLabel,
} from "../src/settings";
import { setLanguage } from "../src/i18n";

function ensureDomHelpers(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (!proto.createDiv) {
    proto.createDiv = function (
      this: HTMLElement,
      opts?:
        | string
        | { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = document.createElement("div");
      if (typeof opts === "string") el.className = opts;
      else if (opts) {
        if (opts.cls) el.className = opts.cls;
        if (opts.text) el.textContent = opts.text;
        if (opts.attr) {
          for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
        }
      }
      this.appendChild(el);
      return el;
    };
  }
  if (!proto.createEl) {
    proto.createEl = function (
      this: HTMLElement,
      tag: string,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = document.createElement(tag);
      if (opts) {
        if (opts.cls) el.className = opts.cls;
        if (opts.text) el.textContent = opts.text;
        if (opts.attr) {
          for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
        }
      }
      this.appendChild(el);
      return el;
    };
  }
  if (!proto.empty) {
    proto.empty = function (this: HTMLElement) {
      this.innerHTML = "";
    };
  }
  if (!proto.setText) {
    proto.setText = function (this: HTMLElement, text: string) {
      this.textContent = text;
    };
  }
}

function createOcrConflictHarness(ocrConflictsMock: ReturnType<typeof vi.fn>) {
  ensureDomHelpers();
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ocr-conf-"));
  const client = {
    ocrConflicts: ocrConflictsMock,
    ocrResolveConflict: vi.fn(),
    daemonOcrUpgrades: vi.fn().mockResolvedValue(null),
    isOperationActive: () => false,
    activeOperationId: "",
  };
  const plugin = {
    settings: {
      language: "zh",
      vault_path: tmpVault,
      paddleocr_job_url: "",
      paddleocr_model: "",
      ocr_tier: "cloud",
    },
    _ocrUpgradesReport: {
      paper_states: {
        FFD4HR22: { state: "source_conflict" },
        N7WEN7VA: { state: "source_conflict" },
      },
    },
    saveSettings: vi.fn().mockResolvedValue(undefined),
    checkAndMaybeAutoUpgradeOcr: vi.fn().mockResolvedValue(undefined),
    getClient: () => client,
  };
  const app = {
    vault: {
      adapter: { getBasePath: () => tmpVault },
    },
    workspace: { on: vi.fn(), offref: vi.fn() },
  };
  setLanguage(app as never, "zh");
  const tab = new PaperForgeSettingTab(
    app as never,
    plugin as never
  ) as unknown as {
    _capabilityState: Record<string, unknown>;
    _renderOcrDetail: (el: HTMLElement, opts?: { inline?: boolean }) => void;
    _refreshAllModules: ReturnType<typeof vi.fn>;
    getClient: () => typeof client;
  };
  tab.getClient = () => client;
  tab._refreshAllModules = vi.fn();
  tab._capabilityState = {
    ocr: {
      capability: "ocr",
      user_state: "action_required",
      activity_state: "idle",
      reason: { code: "ocr.source_conflict", text: "Source conflict" },
      ocr_counts: {
        done: 946,
        total_with_pdf: 953,
        source_conflict: 2,
      },
      paper_state_keys: {
        source_conflict: ["FFD4HR22", "N7WEN7VA"],
      },
    },
  };
  return { tab, plugin, client };
}

describe("OCR conflict resolver fast-path, retry, and stale heal", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("passes conflictKeys to ocrConflicts() and renders retry button on timeout/error", async () => {
    const ocrConflicts = vi
      .fn()
      .mockRejectedValueOnce(new Error("Command timed out after 20000ms"))
      .mockResolvedValueOnce({
        total: 1,
        stale_reconciled: [],
        conflicts: [
          {
            zotero_key: "FFD4HR22",
            title: "Pulsed electromagnetic fields",
            conflict_kind: "fingerprint_drift",
            current_pdf_name: "Stefani.pdf",
            current_pdf_path: "D:/tmp/Stefani.pdf",
            current_pages: 13,
            recorded_pdf_name: "Stefani.pdf",
            recorded_pages: 13,
            note_path: "",
            recommended_action: "accept_existing",
            candidates: [],
          },
        ],
      });

    const { tab } = createOcrConflictHarness(ocrConflicts);
    const host = document.createElement("div");
    document.body.appendChild(host);
    tab._renderOcrDetail(host, { inline: true });

    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-pf-testid="ocr-conflict-retry"]')
      ).not.toBeNull();
    });
    expect(ocrConflicts).toHaveBeenNthCalledWith(1, ["FFD4HR22", "N7WEN7VA"]);

    const retryBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="ocr-conflict-retry"]'
    )!;
    retryBtn.click();

    await vi.waitFor(() => {
      expect(host.querySelectorAll(".pf-ocr-conflict-row")).toHaveLength(1);
    });
    expect(ocrConflicts).toHaveBeenNthCalledWith(2, ["FFD4HR22", "N7WEN7VA"]);
  });

  it("removes resolver card and refreshes modules once when stale conflicts were reconciled", async () => {
    const ocrConflicts = vi.fn().mockResolvedValue({
      total: 0,
      conflicts: [],
      stale_reconciled: ["FFD4HR22", "N7WEN7VA"],
    });
    const { tab, plugin } = createOcrConflictHarness(ocrConflicts);
    const host = document.createElement("div");
    document.body.appendChild(host);
    tab._renderOcrDetail(host, { inline: true });

    await vi.waitFor(() => {
      expect(tab._refreshAllModules).toHaveBeenCalledTimes(1);
    });
    expect(
      host.querySelector('[data-pf-testid="ocr-conflict-resolver"]')
    ).toBeNull();
    expect(plugin._ocrUpgradesReport.paper_states).toEqual({});
  });

  it("disambiguates duplicate candidate filenames with parent folder tag", () => {
    const tagA = extractCandidateParentTag({
      path: "D:/Zotero/storage/ATTAAA11/paper.pdf",
    });
    const tagB = extractCandidateParentTag({
      locator: "D:/Zotero/storage/ATTBBB22/paper.pdf",
    });
    expect(tagA).toBe("ATTAAA11");
    expect(tagB).toBe("ATTBBB22");
    expect(
      formatConflictCandidateOptionLabel(
        { filename: "paper.pdf", pages: 12, pdf_role: "main_candidate" },
        true,
        tagA
      )
    ).toBe("[推荐主稿] paper.pdf (12p) · [ATTAAA11]");
    expect(
      formatConflictCandidateOptionLabel(
        { filename: "paper.pdf", pages: 12, pdf_role: "main_candidate" },
        false,
        tagB
      )
    ).toBe("[Recommended main] paper.pdf (12p) · [ATTBBB22]");
  });

  it("Settings Overview never flashes 0/943 parsed when ocr_counts is absent", () => {
    const { tab, plugin } = createOcrConflictHarness(vi.fn());
    plugin.settings._paddleocr_configured = true;
    plugin.settings.ocr_provider = "paddleocr";
    plugin._ocrUpgradesReport = {
      ocr_atoms: { total: 943 },
      paper_states: {},
    };
    plugin.getBaseSnapshotCache = () => null;
    (
      tab as unknown as {
        _capabilityState: Record<string, unknown>;
      }
    )._capabilityState = {
      installation: {
        capability: "installation",
        capability_state: "ready",
        user_state: "ready",
        reason: { code: "installation.native_rust_ready", text: "Ready" },
        updated_at: new Date().toISOString(),
      },
      library: {
        capability: "library",
        capability_state: "ready",
        user_state: "ready",
        reason: { code: "library.ready", text: "Ready" },
        updated_at: new Date().toISOString(),
      },
      ocr: {
        capability: "ocr",
        capability_state: "ready",
        user_state: "ready",
        reason: { code: "ocr.native_ready", text: "OCR 服务已就绪" },
        updated_at: new Date().toISOString(),
      },
      memory: {
        capability: "memory",
        capability_state: "ready",
        user_state: "ready",
        reason: { code: "memory.native_ready", text: "语义检索已就绪" },
        updated_at: new Date().toISOString(),
      },
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    (
      tab as unknown as { _renderControlCenter: (el: HTMLElement) => void }
    )._renderControlCenter(host);
    expect(host.textContent).not.toContain("0/943");
    expect(host.textContent).not.toContain("0/943 parsed");
  });
});
