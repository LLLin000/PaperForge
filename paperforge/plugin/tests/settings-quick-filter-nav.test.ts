/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const { noticeCalls } = vi.hoisted(() => ({
  noticeCalls: [] as string[],
}));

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
    Plugin: class extends Component {
      app: unknown;
      manifest: unknown;
      constructor(app: unknown, manifest: unknown) {
        super();
        this.app = app;
        this.manifest = manifest;
      }
    },
    ItemView,
    SuggestModal,
    Scope: class {},
    Menu: class {},
    App: class {},
    Modal,
    Setting,
    TFile: class {},
    Notice: vi.fn((msg: string) => {
      noticeCalls.push(msg);
    }),
    setTooltip: vi.fn(),
    setIcon: vi.fn(),
    MarkdownRenderer: { render: vi.fn() },
    Component,
    requestUrl: vi.fn(),
    Platform: { isDesktopApp: true, isMobile: false },
  };
});

import type { AgentPresenceSnapshotDto } from "../src/client";
import { DEFAULT_SETTINGS, createUnknownEnvelope } from "../src/constants";
import { setLanguage } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";

function ensureObsidianDomHelpers(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (typeof proto.createEl !== "function") {
    proto.createEl = function (
      tag: string,
      opts?: {
        cls?: string;
        text?: string;
        type?: string;
        placeholder?: string;
        attr?: Record<string, string>;
      }
    ) {
      const el = document.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.type && "type" in el) {
        (el as HTMLInputElement).type = opts.type;
      }
      if (opts?.placeholder && "placeholder" in el) {
        (el as HTMLInputElement).placeholder = opts.placeholder;
      }
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) {
          el.setAttribute(k, v);
        }
      }
      this.appendChild(el);
      return el;
    };
  }
  if (typeof proto.createDiv !== "function") {
    proto.createDiv = function (opts?: {
      cls?: string;
      text?: string;
      attr?: Record<string, string>;
    }) {
      return (this as unknown as { createEl: Function }).createEl("div", opts);
    };
  }
  if (typeof proto.empty !== "function") {
    proto.empty = function () {
      this.textContent = "";
    };
  }
  if (typeof proto.setText !== "function") {
    proto.setText = function (txt: string) {
      this.textContent = txt;
    };
  }
  if (typeof proto.setAttr !== "function") {
    proto.setAttr = function (name: string, val: string) {
      this.setAttribute(name, val);
    };
  }
  if (typeof proto.addClass !== "function") {
    proto.addClass = function (...classes: string[]) {
      for (const c of classes) {
        for (const part of String(c).split(/\s+/)) {
          if (part) this.classList.add(part);
        }
      }
    };
  }
  if (typeof proto.appendText !== "function") {
    proto.appendText = function (txt: string) {
      this.appendChild(document.createTextNode(txt));
    };
  }
}

function createHarness(opts?: { lang?: "zh" | "en" }) {
  const lang = opts?.lang ?? "zh";
  const workspace = {
    on: vi.fn(() => ({ event: "", cb: () => {} })),
    offref: vi.fn(),
    off: vi.fn(),
  };
  const app = {
    vault: {
      adapter: { basePath: "/tmp/nonexistent-pf-vault" },
      getConfig: (k: string) => (k === "language" ? lang : undefined),
    },
    workspace,
  };
  setLanguage(app as never, lang);

  const currentPresence: AgentPresenceSnapshotDto = {
    state: "unconnected",
    active_sessions: [],
    total_active: 0,
    configured_platforms: [],
    setup_checklist: {
      connected: false,
      instructions_injected: false,
      vault_reconciled: false,
      tools_ready: false,
    },
  };

  const client = {
    invalidateCache: vi.fn(),
    probeAll: vi.fn().mockResolvedValue({
      modules: {
        installation: {
          ...createUnknownEnvelope("installation"),
          user_state: "ready",
          capability_state: "ready",
          severity: "ok",
        },
        library: {
          ...createUnknownEnvelope("library"),
          user_state: "ready",
          capability_state: "ready",
          severity: "ok",
        },
      },
    }),
    probe: vi.fn().mockResolvedValue(createUnknownEnvelope("installation")),
    getAgentSessions: vi.fn(async () => currentPresence),
    memoryStatus: vi.fn(async () => ({})),
    embedStatus: vi.fn(async () => ({})),
    isOperationActive: () => false,
  };

  const plugin = {
    settings: {
      ...DEFAULT_SETTINGS,
      language: lang,
      agent_platform: "opencode",
      _setup_complete: true,
    },
    manifest: { version: "2.0.11" },
    agentPlatformChoices: ["opencode", "claude", "cursor", "codex"],
    saveSettings: vi.fn().mockResolvedValue(undefined),
    loadSettings: vi.fn().mockResolvedValue(undefined),
    getClient: () => client,
    getAgentPresence: () => currentPresence,
    refreshAgentPresence: vi.fn(async () => currentPresence),
  };

  const tab = new PaperForgeSettingTab(app as never, plugin as never);
  return { app, plugin, client, tab };
}

function rowFor(tab: PaperForgeSettingTab, mod: string): HTMLElement {
  const row = tab.containerEl.querySelector<HTMLElement>(
    `.pf-cc-module-card[data-module="${mod}"]`
  );
  expect(row, `module row ${mod}`).not.toBeNull();
  return row!;
}

function typeInFilter(
  tab: PaperForgeSettingTab,
  value: string
): HTMLInputElement {
  const input = tab.containerEl.querySelector<HTMLInputElement>(
    '[data-pf-testid="cc-quick-filter"]'
  );
  expect(input, "quick filter input").not.toBeNull();
  input!.value = value;
  input!.dispatchEvent(new Event("input", { bubbles: true }));
  return input!;
}

describe("Control center quick filter (audit #15)", () => {
  beforeEach(() => {
    ensureObsidianDomHelpers();
    noticeCalls.length = 0;
  });

  it("alias search: 「向量」/「Embedding」reach Smart Retrieval, 「Python」reaches Foundation", () => {
    const { tab } = createHarness({ lang: "zh" });
    tab.display();

    typeInFilter(tab, "向量");
    expect(rowFor(tab, "memory").classList.contains("pf-filter-hidden")).toBe(
      false
    );
    expect(
      rowFor(tab, "installation").classList.contains("pf-filter-hidden")
    ).toBe(true);

    typeInFilter(tab, "Embedding");
    expect(rowFor(tab, "memory").classList.contains("pf-filter-hidden")).toBe(
      false
    );

    typeInFilter(tab, "Python");
    expect(
      rowFor(tab, "installation").classList.contains("pf-filter-hidden")
    ).toBe(false);
  });

  it("empty filter result explains itself and offers a clear entry", () => {
    const { tab } = createHarness({ lang: "zh" });
    tab.display();

    const input = typeInFilter(tab, "zzzz-nomatch");
    const empty = tab.containerEl.querySelector<HTMLElement>(
      '[data-pf-testid="cc-filter-empty"]'
    );
    expect(empty, "empty state").not.toBeNull();
    expect(empty!.classList.contains("pf-is-hidden")).toBe(false);
    expect(empty!.textContent).toContain("zzzz-nomatch");

    const clearBtn = empty!.querySelector<HTMLButtonElement>("button");
    expect(clearBtn, "clear entry").not.toBeNull();
    clearBtn!.click();

    expect(input.value).toBe("");
    expect(empty!.classList.contains("pf-is-hidden")).toBe(true);
    expect(rowFor(tab, "memory").classList.contains("pf-filter-hidden")).toBe(
      false
    );
  });
});

describe("Navigation memory save/restore (audit #15)", () => {
  beforeEach(() => {
    ensureObsidianDomHelpers();
    noticeCalls.length = 0;
  });

  it("persists module-detail with its module and restores it on a fresh tab", () => {
    const saved = createHarness({ lang: "zh" });
    saved.tab.activeTab = "module-detail";
    saved.tab._selectedDetailModule = "memory";
    saved.tab._persistNavMemory();
    expect(
      (saved.plugin.settings as unknown as Record<string, unknown>)._navMemory
    ).toEqual({ destination: "module-detail", module: "memory" });

    const reopened = createHarness({ lang: "zh" });
    (
      reopened.plugin.settings as unknown as Record<string, unknown>
    )._navMemory = (
      saved.plugin.settings as unknown as Record<string, unknown>
    )._navMemory;
    reopened.tab._restoreNavMemory();
    expect(reopened.tab.activeTab).toBe("module-detail");
    expect(reopened.tab._selectedDetailModule).toBe("memory");
  });

  it("persists appearance (previously saved but never restored)", () => {
    const { tab, plugin } = createHarness({ lang: "en" });
    tab.activeTab = "appearance";
    tab._persistNavMemory();
    expect(
      (plugin.settings as unknown as Record<string, unknown>)._navMemory
    ).toEqual({ destination: "appearance" });

    const reopened = createHarness({ lang: "en" });
    (
      reopened.plugin.settings as unknown as Record<string, unknown>
    )._navMemory = (
      plugin.settings as unknown as Record<string, unknown>
    )._navMemory;
    reopened.tab._restoreNavMemory();
    expect(reopened.tab.activeTab).toBe("appearance");
  });

  it("drops invalid destinations and never clobbers an explicit navigation", () => {
    const { tab, plugin } = createHarness({ lang: "en" });
    const settings = plugin.settings as unknown as Record<string, unknown>;

    settings._navMemory = { destination: "bogus" };
    tab._restoreNavMemory();
    expect(tab.activeTab).toBe("overview");

    settings._navMemory = { destination: "module-detail", module: "bogus" };
    tab._restoreNavMemory();
    expect(tab.activeTab).toBe("overview");

    // Explicit navigation wins: a queued focus target means the caller
    // already decided where to land.
    settings._navMemory = { destination: "storage" };
    tab.activeTab = "module-detail";
    tab._focusTargetId = "#pf-memory-detail-heading";
    tab._restoreNavMemory();
    expect(tab.activeTab).toBe("module-detail");
  });

  it("degrades an unpersistable module detail to the overview on save", () => {
    const { tab, plugin } = createHarness({ lang: "en" });
    tab.activeTab = "module-detail";
    tab._selectedDetailModule = "bogus";
    tab._persistNavMemory();
    expect(
      (plugin.settings as unknown as Record<string, unknown>)._navMemory
    ).toEqual({ destination: "overview" });
  });

  it("first click on the OCR & Search tab lands on ocr_embed, and programmatic module-detail defaults to Foundation", () => {
    const { tab } = createHarness({ lang: "en" });
    tab._selectedDetailModule = "";
    tab.display();
    const btn = tab.containerEl.querySelector<HTMLButtonElement>(
      '[data-pf-tab="ocr_embed"]'
    );
    expect(btn, "ocr_embed tab").not.toBeNull();
    btn!.click();
    expect(tab.activeTab).toBe("ocr_embed");

    tab._handleCardNavigation("installation");
    expect(tab.activeTab).toBe("module-detail");
    expect(tab._selectedDetailModule).toBe("installation");
  });

  it("deep module detail shows the current-position breadcrumb", () => {
    const { tab } = createHarness({ lang: "zh" });
    tab.activeTab = "module-detail";
    tab._selectedDetailModule = "memory";
    tab.display();
    const crumb = tab.containerEl.querySelector<HTMLElement>(
      '[data-pf-testid="module-detail-breadcrumb"]'
    );
    expect(crumb, "breadcrumb").not.toBeNull();
    expect(crumb!.textContent).toContain("控制中心");
    expect(crumb!.textContent).toContain("语义检索服务");
  });
});
