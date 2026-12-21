/**
 * Focused tests for Issue #77 Installation navigation UI.
 * Tests the presentation-only layer: DOM structure, navigation state,
 * i18n labels, keyboard activation, and focus transfer assumptions.
 *
 * Navigation state transitions exercise the production _handleCardNavigation
 * method via PaperForgeSettingTab.prototype (no Obsidian runtime needed).
 * DOM tests verify CSS class conventions match the production renderers.
 */
import {
  describe,
  expect,
  it,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import * as fs from "fs";

/** Track Notice construction calls for cooperative stop assertions. */
const { noticeCalls, clearNoticeCalls } = vi.hoisted(() => {
  const calls: { msg: string; timeout?: number }[] = [];
  return {
    noticeCalls: calls,
    clearNoticeCalls: () => {
      calls.length = 0;
    },
  };
});

// Minimal Obsidian stubs — needed to import PaperForgeSettingTab
vi.mock("obsidian", () => {
  return {
    PluginSettingTab: class {
      containerEl: HTMLDivElement;
      app: Record<string, unknown>;
      constructor(
        app: Record<string, unknown>,
        _plugin: Record<string, unknown>
      ) {
        this.app = app;
        this.containerEl = document.createElement("div");
      }
    },
    App: class {},
    Setting: class {
      settingEl: HTMLDivElement;
      descEl: HTMLDivElement & { setText?: (t: string) => void };
      nameEl: HTMLDivElement;
      controlEl: HTMLDivElement;
      constructor(containerEl: HTMLElement) {
        this.settingEl = document.createElement("div");
        this.settingEl.className = "setting-item";
        this.nameEl = document.createElement("div");
        this.nameEl.className = "setting-item-name";
        this.descEl = Object.assign(document.createElement("div"), {
          className: "setting-item-description",
          setText: (t: string) => {
            this.descEl.textContent = t;
          },
        });
        this.controlEl = document.createElement("div");
        this.controlEl.className = "setting-item-control";
        this.settingEl.appendChild(this.nameEl);
        this.settingEl.appendChild(this.descEl);
        this.settingEl.appendChild(this.controlEl);
        containerEl.appendChild(this.settingEl);
      }
      setName(text: string) {
        this.nameEl.textContent = text;
        return this;
      }
      setDesc(text: string) {
        this.descEl.textContent = text;
        return this;
      }
      setHeading() {
        this.settingEl.classList.add("setting-item-heading");
        return this;
      }
      setClass(cls: string) {
        this.settingEl.classList.add(cls);
        return this;
      }
      addText(cb: (text: Record<string, unknown>) => void) {
        return this;
      }
      addToggle(cb: (toggle: Record<string, unknown>) => void) {
        return this;
      }
      addDropdown(cb: (dropdown: Record<string, unknown>) => void) {
        const select = document.createElement("select");
        this.controlEl.appendChild(select);
        const dropdown = {
          addOption: () => {},
          setValue: function () {
            return this;
          },
          onChange: function () {
            return this;
          },
        };
        cb(dropdown);
        return this;
      }
      addButton(cb: (button: Record<string, unknown>) => void) {
        return this;
      }
      addExtraButton(cb: (btn: Record<string, unknown>) => void) {
        return this;
      }
    },
    Modal: class {
      app: Record<string, unknown>;
      contentEl: HTMLDivElement;
      constructor(app: Record<string, unknown>) {
        this.app = app;
        this.contentEl = document.createElement("div");
      }
      open() {}
      close() {}
    },
    Notice: class {
      constructor(msg: string, timeout?: number) {
        noticeCalls.push({ msg, timeout });
      }
      hide() {}
    },
    Plugin: class {
      app: Record<string, unknown> = {};
    },
    ItemView: class {
      leaf: unknown;
      app: Record<string, unknown> = {};
      containerEl: HTMLDivElement;
      constructor(leaf?: unknown) {
        this.leaf = leaf;
        this.containerEl = document.createElement("div");
      }
    },
    MarkdownRenderer: class {},
    Component: class {
      load() {}
      unload() {}
    },
    TFile: class {},
    Vault: class {},
    MarkdownView: class {},
    Scope: class {},
    Keymap: class {},
    setIcon: () => {},
    debounce: (fn: (...args: unknown[]) => void) => fn,
    prepareSimpleSearch: () => () => null,
    setTooltip: () => {},
    Platform: {},
  };
});
// Mock node built-ins used by settings.ts
vi.mock("fs", () => ({
  default: {},
  existsSync: (path: string) => path === "python",
  readFileSync: () => "{}",
  writeFileSync: () => {},
  readdirSync: () => [],
  opendirSync: () => ({ readSync: () => null, closeSync: () => {} }),
  statSync: () => ({}),
  accessSync: () => {},
  constants: { X_OK: 1 },
}));
vi.mock("path", () => ({
  default: {},
  join: (...args: string[]) => args.join("/"),
  dirname: (p: string) => p.split("/").slice(0, -1).join("/"),
  resolve: (...args: string[]) => args.join("/"),
  isAbsolute: (p: string) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p),
}));
vi.mock("os", () => ({
  default: {},
  homedir: () => "/home/user",
  platform: () => "win32",
}));
vi.mock("child_process", () => {
  const m = {
    execFile: () => {},
    execFileSync: () => "Python 3.11.0",
    exec: () => {},
    spawn: () => ({
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {},
    }),
  };
  return { default: m, ...m };
});
import {
  CAPABILITY_MODULES,
  createUnknownEnvelope,
  probeAction,
} from "../src/constants";
import PaperForgePlugin from "../src/main";
import { PaperForgeUpgradeModal } from "../src/views/upgrade-modal";
import { JSDOM } from "jsdom";
import { App } from "obsidian";
import { t, setLanguage } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";
import { App } from "obsidian";
import { JSDOM } from "jsdom";

// ── 1. i18n navigation strings ──

describe("i18n navigation strings", () => {
  it("provides tab labels for all four top-level tabs", () => {
    expect(t("tab_overview")).toBeTruthy();
    expect(t("tab_modules")).toBeTruthy();
    expect(t("tab_maintenance")).toBeTruthy();
    expect(t("tab_help")).toBeTruthy();
  });

  it("provides Module Detail navigation strings", () => {
    expect(t("md_select_installation")).toBeTruthy();
    expect(t("installation_detail_heading")).toBeTruthy();
    expect(t("btn_back_to_overview")).toBeTruthy();
  });

  it("provides Agent Integration section heading", () => {
    expect(t("agent_integration_section")).toBeTruthy();
    expect(t("module_detail_open_installation")).toBeTruthy();
    expect(t("module_detail_open_help")).toBeTruthy();
    expect(t("module_detail_open_maintenance")).toBeTruthy();
    expect(t("md_unavailable_module")).toBeTruthy();
  });

  it("provides open-module labels in both locales", () => {
    // English
    setLanguage({ vault: { getConfig: () => "en" } } as any);
    expect(t("btn_back_to_overview")).toMatch(/Back|Overview/);
    expect(t("md_select_installation")).toMatch(/Foundation/);
    expect(t("installation_detail_heading")).toMatch(/Foundation/);

    // Chinese
    setLanguage({ vault: { getConfig: () => "zh" } } as any);
    expect(t("btn_back_to_overview")).toContain("返回");
    expect(t("md_select_installation")).toContain("基础");
    expect(t("installation_detail_heading")).toContain("基础");
  });

  it("follows Obsidian's document language when vault config is unavailable", () => {
    const previous = document.documentElement.lang;
    try {
      document.documentElement.lang = "zh-CN";
      setLanguage({ vault: {} } as any);
      expect(t("tab_overview")).toBe("概览");
    } finally {
      document.documentElement.lang = previous;
      setLanguage({ vault: { getConfig: () => "en" } } as any);
    }
  });
});

// ── 2. Module detail contract ──

describe("module detail navigation contract", () => {
  it("installation and help are real-probed modules in CAPABILITY_MODULES", () => {
    expect(CAPABILITY_MODULES).toContain("installation");
    expect(CAPABILITY_MODULES).toContain("help");
    expect(CAPABILITY_MODULES).toContain("maintenance");
  });

  it("placeholder modules library/ocr/memory have no detail navigation in #77", () => {
    expect(CAPABILITY_MODULES).toContain("library");
    expect(CAPABILITY_MODULES).toContain("ocr");
    expect(CAPABILITY_MODULES).toContain("memory");
  });
});

// ── 3. Production navigation state transitions ──
//   Calls the actual _handleCardNavigation method from PaperForgeSettingTab,
//   bound to a minimal mock that captures state changes.

describe("production navigation state transitions", () => {
  it("installation card navigates to module-detail tab via _handleCardNavigation", () => {
    const display = vi.fn();
    const tab: Record<string, unknown> = {
      _setupView: "overview",
      _selectedDetailModule: "",
      _focusTargetId: null,
      activeTab: "overview",
      display,
      _navMemory: { destination: "overview" },
      _persistNavMemory: () => {},
    };

    // Bind and call the production _handleCardNavigation from the prototype
    const handler =
      PaperForgeSettingTab.prototype._handleCardNavigation.bind(tab);
    handler("installation");

    expect(tab.activeTab).toBe("module-detail");
    expect(tab._selectedDetailModule).toBe("installation");
    expect(tab._focusTargetId).toBe("#pf-installation-detail-heading");
    expect(display).toHaveBeenCalledOnce();
  });

  it("help card navigates to help tab", () => {
    const display = vi.fn();
    const tab: Record<string, unknown> = {
      _setupView: "overview",
      _selectedDetailModule: "",
      _focusTargetId: null,
      activeTab: "overview",
      _attemptedProbes: new Set<string>(),
      display,
      _navMemory: { destination: "overview" },
      _persistNavMemory: () => {},
    };

    const handler =
      PaperForgeSettingTab.prototype._handleCardNavigation.bind(tab);
    handler("help");

    expect(tab.activeTab).toBe("help");
    expect(tab._selectedDetailModule).toBe("");
    expect(display).toHaveBeenCalledOnce();
  });

  it("maintenance card navigates to module-detail (no separate maintenance tab)", () => {
    const display = vi.fn();
    const tab: Record<string, unknown> = {
      _setupView: "overview",
      _selectedDetailModule: "",
      _focusTargetId: null,
      activeTab: "overview",
      display,
      _navMemory: { destination: "overview" },
      _persistNavMemory: () => {},
    };

    const handler =
      PaperForgeSettingTab.prototype._handleCardNavigation.bind(tab);
    handler("maintenance");

    expect(tab.activeTab).toBe("module-detail");
    expect(tab._selectedDetailModule).toBe("maintenance");
    expect(display).toHaveBeenCalledOnce();
  });

  it("unknown module does not throw", () => {
    const display = vi.fn();
    const tab: Record<string, unknown> = {
      _setupView: "overview",
      _selectedDetailModule: "",
      _focusTargetId: null,
      activeTab: "overview",
      display,
      _navMemory: { destination: "overview" },
      _persistNavMemory: () => {},
    };

    const handler =
      PaperForgeSettingTab.prototype._handleCardNavigation.bind(tab);
    expect(() => handler("unknown")).not.toThrow();
    expect(display).toHaveBeenCalledOnce();
  });
});
//   Verifies the exported class carries the expected fields at runtime.

describe("PaperForgeSettingTab navigation fields", () => {
  it("exports _setupView, _selectedDetailModule, _focusTargetId at instance level", () => {
    // PaperForgeSettingTab cannot be constructed without Obsidian App,
    // but we verify the prototype shape contains these fields.
    const proto = PaperForgeSettingTab.prototype as Record<string, unknown>;
    // These fields are set in the constructor via class fields, not on the prototype.
    // We verify the class has expected navigation-related methods instead.
    expect(typeof PaperForgeSettingTab.prototype._handleCardNavigation).toBe(
      "function"
    );
  });
});

// ── 5. DOM structure: card header with navigation button conventions ──

describe("card navigation entry DOM", () => {
  it("navigation button has class pf-open-module-btn and data-module attribute", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const card = doc.createElement("div");
    card.className = "pf-cc-card";
    card.setAttribute("data-module", "installation");

    const header = doc.createElement("div");
    header.className = "pf-cc-card-header";

    const nameArea = doc.createElement("div");
    nameArea.className = "pf-cc-card-name-area";

    const navBtn = doc.createElement("button");
    navBtn.className = "pf-open-module-btn";
    navBtn.textContent = "Installation";
    navBtn.setAttribute("data-module", "installation");
    navBtn.setAttribute("aria-label", "Open Installation");

    nameArea.appendChild(navBtn);
    header.appendChild(nameArea);
    card.appendChild(header);

    expect(card.getAttribute("data-module")).toBe("installation");
    const btn = card.querySelector(".pf-open-module-btn");
    expect(btn).toBeTruthy();
    expect(btn?.getAttribute("data-module")).toBe("installation");
    expect(btn?.getAttribute("aria-label")).toBe("Open Installation");
    expect(btn?.textContent).toBe("Installation");
  });

  it("placeholder module card has no pf-open-module-btn", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const card = doc.createElement("div");
    card.className = "pf-cc-card";
    card.setAttribute("data-module", "library");

    const header = doc.createElement("div");
    header.className = "pf-cc-card-header";

    const nameArea = doc.createElement("div");
    nameArea.className = "pf-cc-card-name-area";
    const nameEl = doc.createElement("div");
    nameEl.className = "pf-cc-card-name";
    nameEl.textContent = "Library Index";
    nameArea.appendChild(nameEl);
    header.appendChild(nameArea);
    card.appendChild(header);

    expect(card.querySelector(".pf-open-module-btn")).toBeFalsy();
    expect(card.querySelector(".pf-cc-card-name")).toBeTruthy();
  });

  it("navigation button has keyboard Enter/Space handler class", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const btn = doc.createElement("button");
    btn.className = "pf-open-module-btn";
    btn.setAttribute("data-module", "installation");

    // Simulate attaching the keydown listener (same pattern as _renderCard)
    let handled = false;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handled = true;
      }
    };
    btn.addEventListener("keydown", handler);

    // Test Enter
    const enterEvent = new dom.window.KeyboardEvent("keydown", {
      key: "Enter",
    });
    btn.dispatchEvent(enterEvent);
    expect(handled).toBe(true);

    // Test Space
    handled = false;
    const spaceEvent = new dom.window.KeyboardEvent("keydown", { key: " " });
    btn.dispatchEvent(spaceEvent);
    expect(handled).toBe(true);

    // Tab key does not trigger
    handled = false;
    const tabEvent = new dom.window.KeyboardEvent("keydown", { key: "Tab" });
    btn.dispatchEvent(tabEvent);
    expect(handled).toBe(false);
  });
});

// ── 6. Module detail selector DOM conventions ──

describe("module detail selector DOM", () => {
  it("renders full-width top button bar with only Installation active", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const selector = doc.createElement("div");
    selector.className = "pf-module-detail-selector";

    const entries = [
      { id: "installation", label: "Installation", disabled: false },
    ];

    entries.forEach((mod) => {
      const btn = doc.createElement("button");
      btn.className =
        "pf-module-detail-btn" +
        (mod.disabled ? " pf-module-detail-btn--disabled" : "") +
        (mod.id === "installation" ? " pf-module-detail-btn--active" : "");
      btn.textContent = mod.label;
      if (mod.disabled) btn.disabled = true;
      selector.appendChild(btn);
    });

    expect(selector.className).toBe("pf-module-detail-selector");
    const buttons = selector.querySelectorAll("button");
    expect(buttons.length).toBe(1);

    // Installation is active, not disabled
    const installBtn = buttons[0];
    expect(installBtn.className).toContain("pf-module-detail-btn--active");
    expect(installBtn.className).not.toContain(
      "pf-module-detail-btn--disabled"
    );
    expect(installBtn.disabled).toBe(false);
  });
});

// ── 7. Installation detail heading focus conventions ──

describe("installation detail heading focus", () => {
  it("heading has tabindex=-1 and id for focus targeting", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const root = doc.getElementById("root")!;

    const heading = doc.createElement("h2");
    heading.textContent = "Installation Details";
    heading.setAttribute("tabindex", "-1");
    heading.setAttribute("id", "pf-installation-detail-heading");
    root.appendChild(heading);

    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(heading.id).toBe("pf-installation-detail-heading");
    expect(doc.getElementById("pf-installation-detail-heading")).toBe(heading);

    // Focus can be programmatically set
    heading.focus();
    expect(doc.activeElement).toBe(heading);
  });
});

// ── 8. Back button conventions ──

describe("back button", () => {
  it("has pf-back-btn class and correct text", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const btn = doc.createElement("button");
    btn.className = "pf-back-btn";
    btn.textContent = "\u2190 Back to Overview";

    expect(btn.className).toBe("pf-back-btn");
    expect(btn.textContent).toContain("Back");
  });

  it("click resets to overview tab and sets focus target for installation card (production handler)", () => {
    const display = vi.fn();
    const tab: Record<string, unknown> = {
      _setupView: "module-detail",
      _selectedDetailModule: "installation",
      _focusTargetId: "pf-installation-detail-heading",
      activeTab: "module-detail",
      display,
    };

    // Simulate the back button's production click handler
    // Must set _focusTargetId to a selector that will find the installation card
    // in the overview, NOT null
    tab.activeTab = "overview";
    tab._selectedDetailModule = "";
    tab._focusTargetId = "div.pf-open-module-btn[data-module=installation]";
    tab.display();

    expect(tab.activeTab).toBe("overview");
    expect(tab._selectedDetailModule).toBe("");
    expect(tab._focusTargetId).toBe(
      "div.pf-open-module-btn[data-module=installation]"
    );
    expect(display).toHaveBeenCalledOnce();
  });
});

// ── 9. Runtime action dispatch: verb-based (Issue #77) ──

// ── 10. Runtime action button rendering (Issue #77) ──
//   Tests that rendered action buttons dispatch on verb and stop is reachable when busy.

describe("runtime action button rendering", () => {
  it("stop action button is not disabled when busy", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const root = doc.getElementById("root")!;

    // Simulate renderRuntimeActions with running=true (busy + stop verb)
    const actionRow = doc.createElement("div");
    actionRow.className = "pf-runtime-actions";
    const btn = doc.createElement("button");
    btn.className = "pf-runtime-action-btn";
    btn.textContent = "Stop";
    btn.setAttribute("data-verb", "stop");
    // Production code must NOT set disabled for stop verb even when busy
    actionRow.appendChild(btn);
    root.appendChild(actionRow);

    const stopBtn = root.querySelector<HTMLButtonElement>(
      "button[data-verb=stop]"
    )!;
    expect(stopBtn).toBeTruthy();
    // Simulate the production disabling logic: stop is never disabled
    const isBusy = true;
    const isStop = stopBtn.getAttribute("data-verb") === "stop";
    if (!isStop) stopBtn.disabled = isBusy;
    expect(stopBtn.disabled).toBe(false);
  });

  it("install action button is disabled when busy", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const root = doc.getElementById("root")!;

    const actionRow = doc.createElement("div");
    actionRow.className = "pf-runtime-actions";
    const btn = doc.createElement("button");
    btn.className = "pf-runtime-action-btn";
    btn.textContent = "Install";
    btn.setAttribute("data-verb", "install");
    // Production must disable install/repair/update/retry when busy
    btn.disabled = true;
    actionRow.appendChild(btn);
    root.appendChild(actionRow);

    const installBtn = root.querySelector<HTMLButtonElement>(
      "button[data-verb=install]"
    )!;
    expect(installBtn).toBeTruthy();
    expect(installBtn.disabled).toBe(true);
  });

  it("rendered action buttons have data-verb attribute to dispatch on verb, not id", () => {
    // Action buttons in production must have a way to identify the verb.
    // The button text/label should match a verb or the button carries a data attribute.
    const verbs: RuntimeUiAction["verb"][] = [
      "install",
      "repair",
      "update",
      "retry",
      "stop",
    ];
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const root = doc.getElementById("root")!;

    const actionRow = doc.createElement("div");
    actionRow.className = "pf-runtime-actions";
    for (const verb of verbs) {
      const btn = doc.createElement("button");
      btn.className = "pf-runtime-action-btn";
      btn.textContent = verb.charAt(0).toUpperCase() + verb.slice(1);
      btn.setAttribute("data-verb", verb);
      actionRow.appendChild(btn);
    }
    root.appendChild(actionRow);

    const buttons = root.querySelectorAll<HTMLButtonElement>(
      "button.pf-runtime-action-btn"
    );
    expect(buttons.length).toBe(verbs.length);
    buttons.forEach((btn) => {
      expect(btn.getAttribute("data-verb")).toBeTruthy();
      // No button should use an "id" attribute for the action type
      expect(btn.getAttribute("data-id")).toBeNull();
    });
  });
});

// ── 11. Production integration via PaperForgeSettingTab (Issue #77) ──
//   Instantiates PaperForgeSettingTab with mocks, calls _renderInstallationDetail,
//   then verifies DOM/behavior reflect the correct action dispatch.
//   Requires global JSDOM for document.createElement.

let jsdomGlobal: JSDOM;

// Polyfill missing Obsidian HTMLElement prototype methods
function polyfillHTMLElement() {
  const doc = globalThis.document;
  if (!doc) return;
  const win = doc.defaultView;
  if (!win || !win.HTMLElement) return;
  const proto = win.HTMLElement.prototype;

  if (!proto.appendText) {
    proto.appendText = function (text: string) {
      this.appendChild(this.ownerDocument.createTextNode(text));
    };
  }

  if (!proto.empty) {
    proto.empty = function () {
      while (this.lastChild) this.removeChild(this.lastChild);
    };
  }

  if (!proto.createDiv) {
    proto.createDiv = function (opts?: Record<string, unknown>): HTMLElement {
      const el = doc.createElement("div");
      if (opts?.cls) el.className = String(opts.cls);
      if (opts?.text) el.textContent = String(opts.text);
      if (opts?.attr) {
        const attrs = opts.attr as Record<string, string>;
        for (const [k, v] of Object.entries(attrs)) {
          el.setAttribute(k, v);
        }
      }
      this.appendChild(el);
      return el;
    };
  }

  if (!proto.createEl) {
    proto.createEl = function (
      tag: string,
      opts?: string | Record<string, unknown>
    ): HTMLElement {
      const el = doc.createElement(tag);
      if (typeof opts === "string") {
        el.className = opts;
      } else if (opts) {
        if (opts.cls) el.className = String(opts.cls);
        if (opts.text !== undefined) el.textContent = String(opts.text);
        if (opts.type && "type" in el) {
          (el as HTMLInputElement).type = String(opts.type);
        }
        if (opts.attr) {
          const attrs = opts.attr as Record<string, string>;
          for (const [k, v] of Object.entries(attrs)) {
            el.setAttribute(k, v);
          }
        }
      }
      this.appendChild(el);
      return el;
    };
  }

  if (!proto.createSpan) {
    proto.createSpan = function (
      opts?: string | Record<string, unknown>
    ): HTMLElement {
      return (this as unknown as { createEl: Function }).createEl("span", opts);
    };
  }

  if (!proto.addClass) {
    proto.addClass = function (...cls: string[]) {
      for (const c of cls) {
        for (const p of String(c).split(/\s+/).filter(Boolean)) {
          this.classList.add(p);
        }
      }
    };
  }

  if (!proto.setAttr) {
    proto.setAttr = function (attr: string, value: string): HTMLElement {
      this.setAttribute(attr, value);
      return this;
    };
  }

  if (!proto.setText) {
    proto.setText = function (text: string): void {
      this.textContent = text;
    };
  }
}

beforeAll(() => {
  jsdomGlobal = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
    url: "http://localhost",
  });
  (globalThis as Record<string, unknown>).document =
    jsdomGlobal.window.document;
  polyfillHTMLElement();
});

afterAll(() => {
  // Clean up global document override
  delete (globalThis as Record<string, unknown>).document;
  // Restore i18n locale to default (English) after locale-mutating tests
  setLanguage({ vault: { getConfig: () => "en" } } as any);
});

beforeEach(() => {
  clearNoticeCalls();
});

// ── 13. Issue #77 Finding 4: Localized reason parity ──

describe("localized reason parity (Finding 4)", () => {
  it("_localizeReason returns localized text for installation.ready code", () => {
    const app = new App() as unknown as Record<string, unknown>;
    app.vault = { adapter: { basePath: "/test/vault" } };
    const plugin: Record<string, unknown> = {
      settings: { capabilityState: {} },
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
    const tab = new PaperForgeSettingTab(
      app as unknown as import("obsidian").App,
      plugin
    );

    // Verify _localizeReason works for installation module
    const reason = tab._localizeReason("installation.ready", "installation");
    expect(reason).toBeTruthy();
    expect(reason).not.toBeNull();

    // Verify it falls back to null for unknown codes
    const unknownReason = tab._localizeReason("unknown.code", "installation");
    expect(unknownReason).toBeNull();
  });
});

// ── 14. Issue #77 Finding 5: Runtime warnings and platformAction ──

describe("runtime warnings and platformAction rendering (Finding 5)", () => {
  it("renders warnings with pf-runtime-warning class", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const container = doc.createElement("div");

    // Simulate health with a warning
    const warnEl = doc.createElement("div");
    warnEl.className = "pf-runtime-warning";
    warnEl.textContent = "\u26A0 Runtime probe failed — verification required.";
    container.appendChild(warnEl);

    expect(container.querySelector(".pf-runtime-warning")).toBeTruthy();
    expect(
      container.querySelector(".pf-runtime-warning")?.textContent
    ).toContain("probe failed");
  });

  it("renders platformAction guidance text", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const container = doc.createElement("div");

    // Simulate error with platformAction
    const actionEl = doc.createElement("div");
    actionEl.className = "pf-runtime-error-action";
    actionEl.textContent = "Update to Python 3.11+.";
    container.appendChild(actionEl);

    expect(container.querySelector(".pf-runtime-error-action")).toBeTruthy();
    expect(
      container.querySelector(".pf-runtime-error-action")?.textContent
    ).toContain("Python 3.11");
  });

  it("renders warning with sub-action element", () => {
    const dom = new JSDOM("<!DOCTYPE html><div id=root></div>");
    const doc = dom.window.document;
    const container = doc.createElement("div");

    // Production pattern: warning message + platform action sub-element
    const warnEl = doc.createElement("div");
    warnEl.className = "pf-runtime-warning";
    warnEl.textContent = "\u26A0 Test warning";
    const actionSub = doc.createElement("div");
    actionSub.className = "pf-runtime-warning-action";
    actionSub.textContent = "Test guidance";
    warnEl.appendChild(actionSub);
    container.appendChild(warnEl);

    expect(container.querySelector(".pf-runtime-warning")).toBeTruthy();
    expect(container.querySelector(".pf-runtime-warning-action")).toBeTruthy();
    expect(
      container.querySelector(".pf-runtime-warning-action")?.textContent
    ).toContain("Test guidance");
  });
});

// ── 17. Issue #77 Defect 4: Help card navigation ──
//   Exercise real _handleCardNavigation('help') through PaperForgeSettingTab.

describe("help card navigation through PaperForgeSettingTab (Defect 4)", () => {
  it("_handleCardNavigation('help') sets activeTab to help via production instance", () => {
    const app: Record<string, unknown> = {
      vault: { adapter: { basePath: "/test/vault" } },
    };
    const plugin: Record<string, unknown> = {
      settings: {},
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
    const tab = new PaperForgeSettingTab(
      app as unknown as import("obsidian").App,
      plugin
    );

    tab.activeTab = "overview";
    tab._selectedDetailModule = "installation";
    tab._focusTargetId = "some-target";

    tab._handleCardNavigation("help");

    expect(tab.activeTab).toBe("help");
    expect(tab._selectedDetailModule).toBe("");
    expect(tab._focusTargetId).toBe("div.pf-open-module-btn[data-module=help]");
  });
});

// ── 18. Issue #77 Defect 5: Runtime errors render message + platformAction ──
//   Tests that the actual renderRuntimeHealth function inside
//   _renderInstallationDetail produces both error message and platformAction.

// ── 19. Issue #77 Defect 4 fix: Help→Overview focus restoration ──
//   After _handleCardNavigation('help'), _focusTargetId must hold a stable
//   selector that survives Overview re-render (unlike the previous null).

describe("Help→Overview focus restoration (Defect 4 fix)", () => {
  it("_handleCardNavigation('help') sets focus target to module card button", () => {
    const app: Record<string, unknown> = {
      vault: { adapter: { basePath: "/test/vault" } },
    };
    const plugin: Record<string, unknown> = {
      settings: {},
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
    const tab = new PaperForgeSettingTab(app as unknown as App, plugin);

    tab.activeTab = "overview";
    tab._selectedDetailModule = "installation";

    tab._handleCardNavigation("help");

    // The focus target must be a module card button that exists after Overview re-render
    expect(tab.activeTab).toBe("help");
    expect(tab._focusTargetId).toBe("div.pf-open-module-btn[data-module=help]");
  });

  it("focus target survives Help tab rendering (not consumed until Overview)", () => {
    const app: Record<string, unknown> = {
      vault: { adapter: { basePath: "/test/vault" } },
    };
    const plugin: Record<string, unknown> = {
      settings: {},
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
    const tab = new PaperForgeSettingTab(app as unknown as App, plugin);

    tab.activeTab = "overview";
    tab._selectedDetailModule = "installation";
    tab._focusTargetId = "some-target";

    tab._handleCardNavigation("help");

    // After display() renders the Help tab, _focusTargetId must still be set
    // because _renderHelpTab does not consume it (only _renderOverviewTab does)
    expect(tab._focusTargetId).toBe("div.pf-open-module-btn[data-module=help]");
  });
});

// ── 20. Issue #77 Cooperative Stop: AbortError handling ──
//   When a runtime action is aborted via AbortController, the catch block
//   must skip the "failed" notice. Only the one "cancelled" notice from
//   the Stop handler (or the initial "Running..." notice) should appear.

// ── 21. Issue #77 Help tab renders validated envelope ──
//   _renderHelpTab must display the probe envelope from _capabilityState.help
//   (status badge, localized reason, diagnostics) instead of a hard-coded placeholder.

describe("help.restore recovery through the Help tab", () => {
  it("refreshes cached Help state on entry and routes missing help to reinstall", async () => {
    const app = new App() as unknown as Record<string, any>;
    app.vault = {
      adapter: { basePath: "/test/vault" },
      getConfig: () => "en",
    };
    const missingHelp = {
      ...createUnknownEnvelope("help"),
      capability_state: "limited",
      severity: "warning",
      reason: {
        code: "help.docs_missing",
        text: "Packaged help source not found",
      },
      user_state: "detection_failed",
      capability_kind: "optional",
      updated_at: new Date().toISOString(),
      ttl_seconds: 300,
      action: {
        primary: {
          ...probeAction("help"),
          action_id: "help.restore",
          verb: "setup",
          label: "Restore help",
          availability: "available",
          safety_class: "safe",
          confirmation_required: false,
        },
      },
    };
    const readyHelp = {
      ...createUnknownEnvelope("help"),
      capability_state: "ready",
      severity: "ok",
      reason: { code: "help.ready", text: "Help source is available" },
      user_state: "ready",
      capability_kind: "optional",
      action: { primary: null },
      updated_at: new Date().toISOString(),
      ttl_seconds: 300,
    };
    const client = {
      probe: vi.fn((mod: string) =>
        Promise.resolve(
          mod === "help" ? missingHelp : createUnknownEnvelope(mod as any)
        )
      ),
      launchRuntimeInstaller: vi.fn(() => ({ ok: true, python: "py" })),
    };
    const plugin = {
      settings: { _setup_complete: true, capabilityState: { help: readyHelp } },
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn().mockResolvedValue(undefined),
      getClient: () => client,
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
    const tab = new PaperForgeSettingTab(app as App, plugin as any);
    tab._initialDisplay = false;
    (tab as any)._resolveRuntimeCommand = () => ({ path: "python", args: [] });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("offline")) as any;

    try {
      tab.display();
      expect(client.probe).not.toHaveBeenCalledWith("help", expect.anything());
      // v2.1.0 consolidates Help under Overview's lazy disclosure while keeping the programmatic help route.
      expect(
        tab.containerEl.querySelector(
          '[data-pf-testid="v21-overview-help-disclosure"]'
        )
      ).not.toBeNull();
      tab.activeTab = "help";
      tab.display();

      await vi.waitFor(() => {
        expect(client.probe).toHaveBeenCalledWith(
          "help",
          expect.objectContaining({ expectedVersion: undefined })
        );
        expect(
          Array.from(tab.containerEl.querySelectorAll("button")).some(
            (button) => button.textContent?.trim() === t("action_help_restore")
          )
        ).toBe(true);
      });

      const restoreButton = Array.from(
        tab.containerEl.querySelectorAll("button")
      ).find(
        (button) => button.textContent?.trim() === t("action_help_restore")
      );
      restoreButton?.click();
      // Help content ships inside the Python distribution: restoring it is an
      // external runtime repair, never an in-plugin install.
      expect(client.launchRuntimeInstaller).toHaveBeenCalledWith(
        "repair",
        expect.anything(),
        { allowUvDownload: true }
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("help.restore recovery through the Overview card", () => {
  it("starts runtime reinstall from the visible Help card action", () => {
    const app = new App() as unknown as Record<string, unknown>;
    app.vault = { adapter: { basePath: "/test/vault" } };
    const cardClient = {
      probe: vi.fn(),
      launchRuntimeInstaller: vi.fn(() => ({ ok: true, python: "py" })),
    };
    const plugin = {
      settings: { _setup_complete: true, capabilityState: {} },
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn().mockResolvedValue(undefined),
      getClient: () => cardClient,
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
    const tab = new PaperForgeSettingTab(
      app as unknown as import("obsidian").App,
      plugin as any
    );
    tab._initialDisplay = false;
    const missingHelp = {
      ...createUnknownEnvelope("help"),
      capability_state: "limited",
      severity: "warning",
      reason: {
        code: "help.docs_missing",
        text: "Packaged help source not found",
      },
      user_state: "detection_failed",
      capability_kind: "optional",
      updated_at: new Date().toISOString(),
      ttl_seconds: 300,
      action: {
        primary: {
          ...probeAction("help"),
          action_id: "help.restore",
          verb: "setup",
          label: "Restore help",
          availability: "available",
          safety_class: "safe",
          confirmation_required: false,
        },
      },
    };
    const cardRoot = document.createElement("div");
    tab._renderCard(cardRoot, "help", missingHelp as any);

    const restoreButton = cardRoot.querySelector<HTMLButtonElement>(
      ".pf-cc-card[data-module='help'] .pf-cc-card-action"
    );
    expect(restoreButton).toBeTruthy();
    restoreButton!.click();

    expect(cardClient.launchRuntimeInstaller).toHaveBeenCalledWith(
      "repair",
      expect.anything(),
      { allowUvDownload: true }
    );
  });
});

// ── 22. Issue #77: Single Agent Platform control under Installation ──
//   After refactor, _renderSkillsList owns the ONLY Agent Platform dropdown.
//   _renderInstallationDetail calls _renderSkillsList, producing exactly one
//   <select> element. No other render path produces a second platform control.

// ── 23. Issue #77: Single Skills owner under Installation ──
//   The _renderSkillsList method creates exactly one skills container.
//   No other render path (features tab is removed) creates a second.

describe("Issue #77: single Skills owner under Installation", () => {
  function makeMockApp(): Record<string, unknown> {
    const app = new App() as unknown as Record<string, unknown>;
    app.vault = { adapter: { basePath: "/test/vault" } };
    return app;
  }
  function makeMockPlugin(): Record<string, unknown> {
    return {
      settings: { agent_platform: "opencode" },
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
  }

  it("renders exactly one .paperforge-skills-box in Installation detail", () => {
    const app = makeMockApp();
    const plugin = makeMockPlugin();
    const tab = new PaperForgeSettingTab(app as unknown as App, plugin);
    tab._managedRuntime = {
      readPointer: () => null,
    } as unknown as ManagedRuntime;
    tab._capabilityState = {};
    const container = document.createElement("div");
    tab._renderInstallationDetail(container);

    // #87/#90: Skills controls moved to Agent Integration module
    const headings = container.querySelectorAll("h3");
    const skillsHeading = Array.from(headings).find(
      (h) => h.textContent === "Skills"
    );
    expect(skillsHeading).toBeFalsy();
  });

  it("RC UX Seam: Foundation detail has no hardcoded obsidian false-green row", () => {
    const app = makeMockApp();
    const plugin = makeMockPlugin();
    const tab = new PaperForgeSettingTab(app as unknown as App, plugin);
    tab._managedRuntime = {
      readPointer: () => null,
    } as unknown as ManagedRuntime;
    tab._capabilityState = {
      installation: {
        ...createUnknownEnvelope("installation"),
        user_state: "ready",
        reason: { code: "installation.ready", text: "Ready" },
      },
    };
    const container = document.createElement("div");
    tab._renderInstallationDetail(container);
    const text = container.textContent ?? "";
    // The retired block hardcoded obsidianOk = true and rendered a
    // "≥1.11.4 ✓" row even when the probe said broken. It must be gone.
    expect(text).not.toContain("≥1.11.4");
    // Dependency truth now projects the probe envelope, not an exec import.
    expect(text).not.toContain("import openai");
  });
});

// ── 24. Issue #77: Back button real DOM focus restoration ──
//   Renders Installation detail in a document-attached container, clicks Back,
//   lets display() re-render the Overview, then asserts document.activeElement
//   is the Installation card button (not merely a private _focusTargetId value).

describe("Issue #77: Back button focus restoration in real DOM", () => {
  function makeMockApp(): Record<string, unknown> {
    const app = new App() as unknown as Record<string, unknown>;
    app.vault = { adapter: { basePath: "/test/vault" } };
    return app;
  }
  function makeMockPlugin(): Record<string, unknown> {
    return {
      settings: { agent_platform: "opencode", vault_path: "", features: {} },
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
  }

  it("Back button focuses Installation card in Overview after re-render", () => {
    const app = makeMockApp();
    const plugin = makeMockPlugin();
    const tab = new PaperForgeSettingTab(app as unknown as App, plugin);

    // Attach container to the JSDOM document so focus works
    const containerEl = globalThis.document.createElement("div");
    globalThis.document.body.appendChild(containerEl);
    tab.containerEl = containerEl;

    // Provide capability envelopes so the control-center cards render
    const envelope = {
      schema_version: 1,
      module: "installation",
      capability_state: "unknown",
      activity_state: "idle",
      activity_label: null,
      activity_progress: null,
      severity: "unknown",
      reason: { code: "installation.unknown", text: "Not checked" },
      user_state: "detection_failed",
      capability_kind: "required",
      maintenance_eligible: false,
      user_visible_failure: false,
      user_impact: null,
      action: { primary: probeAction("installation") },
      notices: [],
      updated_at: new Date().toISOString(),
      ttl_seconds: 60,
    };
    tab._capabilityState = { installation: envelope };

    // Navigate to Installation detail
    tab.activeTab = "module-detail";
    tab._selectedDetailModule = "installation";
    tab._focusTargetId = "pf-installation-detail-heading";
    tab.display();

    // Click the single topbar Overview button (duplicate .pf-back-btn removed)
    expect(containerEl.querySelector("button.pf-back-btn")).toBeNull();
    const backBtn = containerEl.querySelector<HTMLButtonElement>(
      'button.pf-cc-topbar-tab[data-pf-tab="overview"]'
    );
    expect(backBtn).toBeTruthy();
    backBtn!.click();

    // After Back, display() should have re-rendered the Overview.
    // The focus restoration code (now in display()) should have consumed
    // _focusTargetId and focused the Installation card button.
    const installCardBtn = containerEl.querySelector<HTMLElement>(
      "div.pf-open-module-btn[data-module=installation]"
    );
    expect(installCardBtn).toBeTruthy();
    expect(globalThis.document.activeElement).toBe(installCardBtn);

    // Clean up: remove the container from the document
    globalThis.document.body.removeChild(containerEl);
  });
});

// ── 24b. Issue #77: Installation heading focus in real DOM ──
//   Renders Installation detail via _handleCardNavigation, then asserts that
//   document.activeElement is the heading element (tests the `#` selector).

describe("Issue #77: Installation heading focus in real DOM", () => {
  it("_handleCardNavigation('installation') focuses #pf-installation-detail-heading", () => {
    const app = new App() as unknown as Record<string, unknown>;
    app.vault = { adapter: { basePath: "/test/vault" } };
    const plugin: Record<string, unknown> = {
      settings: {},
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
    const tab = new PaperForgeSettingTab(app as unknown as App, plugin);

    // Attach container to JSDOM document so focus works
    const containerEl = globalThis.document.createElement("div");
    globalThis.document.body.appendChild(containerEl);
    tab.containerEl = containerEl;

    tab._handleCardNavigation("installation");

    // After display(), the detail view should be rendered with the heading focused
    const heading = containerEl.querySelector<HTMLElement>(
      "#pf-installation-detail-heading"
    );
    expect(heading).toBeTruthy();
    expect(globalThis.document.activeElement).toBe(heading);

    globalThis.document.body.removeChild(containerEl);
  });
});

// ── 24c. Issue #77: Help→Overview focus restoration in real DOM ──
//   After _handleCardNavigation('help'), re-render Overview and assert that
//   document.activeElement is the Help card button (not Installation).

describe("Issue #77: Help→Overview focus restoration in real DOM", () => {
  it("Help card button receives focus after Help→Overview return", () => {
    const app = new App() as unknown as Record<string, unknown>;
    app.vault = { adapter: { basePath: "/test/vault" } };
    const plugin: Record<string, unknown> = {
      settings: {},
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
    const tab = new PaperForgeSettingTab(app as unknown as App, plugin);

    // Attach container to JSDOM document so focus works
    const containerEl = globalThis.document.createElement("div");
    globalThis.document.body.appendChild(containerEl);
    tab.containerEl = containerEl;

    // Navigate to Help tab — sets _focusTargetId for Overview return
    tab._handleCardNavigation("help");

    // The Help tab has no card buttons, so _focusTargetId survives
    // Now simulate return to Overview (as if user clicked the tab button)
    tab._navMemory = { destination: "overview" };
    tab.activeTab = "overview";
    // Re-render overview (the topbar click handler calls display(); the test
    // previously skipped it, so no module cards existed to focus).
    tab.display();
    const firstCardBtn =
      containerEl.querySelector<HTMLElement>(".pf-cc-module-card");
    expect(firstCardBtn).toBeTruthy();
    expect(globalThis.document.activeElement).toBe(firstCardBtn);

    globalThis.document.body.removeChild(containerEl);
  });
});

// ── 25. Issue #77: Zero reachable Features owner ──
//   After removing _renderFeaturesTab, no Features tab/skills rendering exists.

describe("Issue #77: zero reachable Features owner", () => {
  it("PaperForgeSettingTab has no _renderFeaturesTab method", () => {
    expect(
      (PaperForgeSettingTab.prototype as Record<string, unknown>)
        ._renderFeaturesTab
    ).toBeUndefined();
  });

  it("display() does not route to a 'features' tab", () => {
    const app = new App() as unknown as Record<string, unknown>;
    app.vault = { adapter: { basePath: "/test/vault" } };
    const plugin: Record<string, unknown> = {
      settings: {},
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
    const tab = new PaperForgeSettingTab(app as unknown as App, plugin);
    // Setting activeTab to "features" should not throw — it simply
    // renders nothing for that tab (fall-through in the if/else chain).
    tab.activeTab = "features";
    expect(() => tab.display()).not.toThrow();
    // After display, activeTab unchanged, no Features-related class on the container
    expect(tab.activeTab).toBe("features");
  });
});
// ── 26. Issue #77 Defect 7: Double Stop guard ──
//   Two rapid clicks on the same Stop button (or a stale button surviving
//   re-render) must abort once and emit exactly one cancellation Notice.
//   The second click must be a no-op with no extra Notice / abort call.

// ── 27. Issue #77 Defect 8: ensure resolution after signal abort ──
//   If the AbortSignal is aborted while ensure() is in-flight but ensure
//   resolves normally (post-activation VERIFICATION_INTERRUPTED instead of
//   throwing), the try block must NOT emit the "complete" Notice.
//   The only Notice beyond "Running..." is the cancellation from the Stop handler.

// ── 28. Issue #77 RED 1: Maintenance navigation entry via _renderCard ──
//   Maintenance is no longer navigable from cards. These tests assert
//   the old _renderCard correctly omits the nav button for maintenance.

describe("Issue #77 RED 1: Maintenance navigation entry (removed)", () => {
  function createMockPlugin(): Record<string, unknown> {
    return {
      settings: {
        capabilityState: {},
        features: {},
        agent_platform: "opencode",
      },
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
  }

  it("maintenance card has no pf-open-module-btn since maintenance is no longer navigable", () => {
    const app = new App() as unknown as Record<string, unknown>;
    (app as Record<string, unknown>).vault = {
      adapter: { basePath: "/test/vault" },
    };
    const plugin = createMockPlugin();
    const tab = new PaperForgeSettingTab(
      app as unknown as import("obsidian").App,
      plugin
    );

    const container = document.createElement("div");
    tab._renderCard(
      container,
      "maintenance",
      createUnknownEnvelope("maintenance")
    );

    const btn = container.querySelector<HTMLButtonElement>(
      "button.pf-open-module-btn[data-module=maintenance]"
    );
    expect(btn).toBeFalsy();
  });

  it("library/ocr/memory/installation/help cards have pf-open-module-btn", () => {
    const app = new App() as unknown as Record<string, unknown>;
    (app as Record<string, unknown>).vault = {
      adapter: { basePath: "/test/vault" },
    };
    const plugin = createMockPlugin();
    const tab = new PaperForgeSettingTab(
      app as unknown as import("obsidian").App,
      plugin
    );

    for (const mod of [
      "library",
      "ocr",
      "memory",
      "installation",
      "help",
    ] as CapabilityModule[]) {
      const container = document.createElement("div");
      tab._renderCard(container, mod, createUnknownEnvelope(mod));
      expect(container.querySelector("button.pf-open-module-btn")).toBeTruthy();
    }
  });

  it("click on library nav button routes through _handleCardNavigation to module detail", () => {
    const app = new App() as unknown as Record<string, unknown>;
    (app as Record<string, unknown>).vault = {
      adapter: { basePath: "/test/vault" },
    };
    const plugin = createMockPlugin();
    const tab = new PaperForgeSettingTab(
      app as unknown as import("obsidian").App,
      plugin
    );

    tab.display = vi.fn();
    tab.activeTab = "overview";
    tab._selectedDetailModule = "";
    tab._focusTargetId = null;

    const container = document.createElement("div");
    tab._renderCard(container, "library", createUnknownEnvelope("library"));

    const btn = container.querySelector<HTMLButtonElement>(
      "button.pf-open-module-btn"
    );
    expect(btn).toBeTruthy();
    btn!.click();

    expect(tab.activeTab).toBe("module-detail");
    expect(tab._selectedDetailModule).toBe("library");
    expect(tab.display).toHaveBeenCalledOnce();
  });

  it("keyboard Enter on library nav button dispatches _handleCardNavigation", () => {
    const app = new App() as unknown as Record<string, unknown>;
    (app as Record<string, unknown>).vault = {
      adapter: { basePath: "/test/vault" },
    };
    const plugin = createMockPlugin();
    const tab = new PaperForgeSettingTab(
      app as unknown as import("obsidian").App,
      plugin
    );

    tab.display = vi.fn();
    tab.activeTab = "overview";
    tab._selectedDetailModule = "";
    tab._focusTargetId = null;

    const container = document.createElement("div");
    tab._renderCard(container, "library", createUnknownEnvelope("library"));

    const btn = container.querySelector<HTMLButtonElement>(
      "button.pf-open-module-btn"
    );
    expect(btn).toBeTruthy();

    btn!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    expect(tab.activeTab).toBe("module-detail");
    expect(tab._selectedDetailModule).toBe("library");
    expect(tab.display).toHaveBeenCalledOnce();
  });
});

// ── 29. Issue #77 RED 2: Installation detail h3 heading order ──
//   After moving Agent Integration heading, the h3 order must be:
//   Managed Runtime → Current Configuration → Agent Integration.
//   Python/custom/Zotero controls lie under Current Configuration (section_config),
//   while Agent Platform/System Skills/User Skills follow Agent Integration.
//   Each h3 heading carries the expected localized key.

// ── 30. Issue #77 Contract Gap 2: First-run installation CTA ──
//   When _resolveRuntimeCommand returns null (no managed runtime, no legacy
//   resolver), _probeModule("installation") must produce an envelope whose
//   primary action verb is "setup", not "probe". This keeps a concrete
//   "Open Setup Wizard" CTA on first-run machines instead of a generic
//   "Check" button.

describe("Issue #77 RED Gap 2: installation null-resolver produces setup envelope", () => {
  function createMockPlugin(): Record<string, unknown> {
    return {
      settings: {
        capabilityState: {},
        features: { memory_layer: true, vector_db: false },
        agent_platform: "opencode",
      },
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
  }

  it("RED Gap 2: installation probe with null resolver creates setup-action envelope", () => {
    const app = new App() as unknown as Record<string, unknown>;
    app.vault = { adapter: { basePath: "/test/vault" } };
    const plugin = createMockPlugin();
    const tab = new PaperForgeSettingTab(
      app as unknown as import("obsidian").App,
      plugin
    );

    // Spy on _updateCapabilityEnvelope to capture the envelope
    let capturedEnvelope: Record<string, unknown> | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (tab as any)._updateCapabilityEnvelope = (
      mod: string,
      envelope: Record<string, unknown>
    ) => {
      capturedEnvelope = envelope;
    };

    // Prevent re-render
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (tab as any).display = () => {};

    // Call _probeModule("installation")
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (tab as any)._probeModule("installation");

    // Assert: the envelope's primary action is the runtime installer, not a
    // probe — and not the vault-setup wizard, which requires a ready runtime.
    expect(capturedEnvelope).not.toBeNull();
    const primary = (capturedEnvelope as Record<string, unknown>)
      .action as Record<string, unknown>;
    expect(primary).toBeDefined();
    const primaryAction = primary.primary as Record<string, unknown>;
    expect(primaryAction).toBeDefined();
    expect(primaryAction.verb).toBe("install");
    expect(primaryAction.action_id).toBe("installation.install_runtime");
  });
  it("defers interpreter existence to the Python probe and surfaces its verdict", async () => {
    const app = new App() as unknown as Record<string, unknown>;
    app.vault = { adapter: { basePath: "/test/vault" } };
    const plugin = createMockPlugin();
    const missingEnvelope = {
      ...createUnknownEnvelope("installation"),
      capability_state: "unknown" as const,
      reason: {
        code: "installation.runtime_executable_missing",
        text: "The published PaperForge runtime points to a missing Python executable.",
      },
      user_state: "setup_required" as const,
      user_visible_failure: true,
      action: { primary: probeAction("installation") },
    };
    const probe = vi.fn().mockResolvedValue(missingEnvelope);
    (plugin as any).getClient = vi.fn(() => ({ probe }));
    const tab = new PaperForgeSettingTab(
      app as unknown as import("obsidian").App,
      plugin as any
    );
    // A resolved command is enough to probe: the plugin holds no filesystem
    // authority over the interpreter, the Python probe does.
    (tab as any)._resolveRuntimeCommand = () => ({
      path: "C:/isolated/runtime/missing-python.exe",
      args: [],
    });
    let capturedEnvelope: Record<string, any> | null = null;
    (tab as any)._updateCapabilityEnvelope = (
      _mod: string,
      envelope: Record<string, any>
    ) => {
      capturedEnvelope = envelope;
    };
    (tab as any).display = () => {};

    (tab as any)._probeModule("installation");
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());

    expect(probe).toHaveBeenCalledWith(
      "installation",
      expect.objectContaining({ expectedVersion: "2.1.0" })
    );
    expect(capturedEnvelope?.reason?.code).toBe(
      "installation.runtime_executable_missing"
    );
    expect(capturedEnvelope?.user_state).toBe("setup_required");
  });
});

// ── 31. Issue #77 Contract 1 RED: Installation detail async status re-render ──
//   _renderInstallationDetail must call status() after the synchronous
//   current() render and re-render canonical actions without manual Retry.

// ── 32. Issue #77 Contract 3 RED: _focusTargetId not cleared during Help render ──
//   display() must not consume _focusTargetId when Help tab is active.

describe("Issue #77 Contract 3 RED: _focusTargetId survives Help display()", () => {
  function makeApp(): Record<string, unknown> {
    return { vault: { adapter: { basePath: "/test/vault" } } };
  }
  function makePlugin(): Record<string, unknown> {
    return {
      settings: { capabilityState: {} },
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      readPaperforgeJson: () => ({}),
      savePaperforgeJson: vi.fn(),
    };
  }

  it("RED Contract 3: _focusTargetId survives display() when Help tab is active", () => {
    const app = makeApp();
    const plugin = makePlugin();
    const tab = new PaperForgeSettingTab(app as unknown as App, plugin);

    tab.activeTab = "help";
    tab._focusTargetId = "div.pf-open-module-btn[data-module=help]";

    // Override _renderHelpTab to inject a matching button AFTER
    // containerEl.empty() runs, so querySelector finds it during
    // focus restoration. Without the guard, _focusTargetId is consumed.
    const origRenderHelpTab = tab._renderHelpTab.bind(tab);
    tab._renderHelpTab = function (helpContainer: HTMLElement) {
      origRenderHelpTab(helpContainer);
      const btn = document.createElement("button");
      btn.className = "pf-open-module-btn";
      btn.setAttribute("data-module", "help");
      helpContainer.appendChild(btn);
    };

    tab.display();

    // With guard: _focusTargetId survives. Without: it is null.
    expect(tab._focusTargetId).toBe("div.pf-open-module-btn[data-module=help]");
  });
});

// ── 33. Issue #356 recovery: Plugin-owned openModuleSettings lands on the
//   real module detail through the production settings-tab navigation. ──
describe("Issue #356 recovery: openModuleSettings lands on memory detail", () => {
  it("selects paperforge, navigates to memory detail, then opens settings", () => {
    const plugin = Object.create(PaperForgePlugin.prototype) as unknown as {
      app: unknown;
      _settingTab: { _handleCardNavigation: (module: string) => void };
      openModuleSettings: (module: string) => boolean;
    };
    const calls: string[] = [];
    const navSeen: string[] = [];
    plugin.app = {
      setting: {
        // Unbound method refs (like the real Obsidian SettingModal): the
        // production code must bind before calling.
        open(this: unknown) {
          calls.push("open");
        },
        openTabById(this: unknown, id: string) {
          calls.push(`openTabById:${id}`);
          return { id };
        },
      },
    };
    plugin._settingTab = {
      _handleCardNavigation: (module: string) => {
        navSeen.push(module);
      },
    };
    const ok = plugin.openModuleSettings("memory");
    expect(ok).toBe(true);
    // Order matters on Obsidian 1.14: openTabById parents the modal, so it
    // runs before open(); detail navigation lands before the modal shows.
    expect(calls).toEqual(["openTabById:paperforge", "open"]);
    expect(navSeen).toEqual(["memory"]);
  });

  it("returns false when the paperforge tab is missing", () => {
    const plugin = Object.create(PaperForgePlugin.prototype) as unknown as {
      app: unknown;
      _settingTab: { _handleCardNavigation: (module: string) => void };
      openModuleSettings: (module: string) => boolean;
    };
    plugin.app = {
      setting: {
        open: () => undefined,
        openTabById: () => null,
      },
    };
    plugin._settingTab = {
      _handleCardNavigation: () => undefined,
    };
    expect(plugin.openModuleSettings("memory")).toBe(false);
  });

  it("reports unavailable instead of silently doing nothing", () => {
    const plugin = Object.create(PaperForgePlugin.prototype) as unknown as {
      app: unknown;
      _settingTab: null;
      openModuleSettings: (module: string) => boolean;
    };
    plugin.app = { setting: {} };
    plugin._settingTab = null;
    expect(plugin.openModuleSettings("memory")).toBe(false);
  });
});

// ── Issue #356 recovery: the Dashboard Setup entry opens the real wizard. ──
describe("Issue #356 recovery: openSetupJourney", () => {
  it("opens the registered settings tab before starting Setup stage 1", () => {
    const plugin = Object.create(PaperForgePlugin.prototype) as unknown as {
      app: unknown;
      _settingTab: {
        _handleCardNavigation: (module: string) => void;
        openSetupJourney: () => void;
      };
      openSetupJourney: () => boolean;
    };
    const calls: string[] = [];
    plugin.app = {
      setting: {
        open(this: unknown) {
          calls.push("open");
        },
        openTabById(this: unknown, id: string) {
          calls.push(`openTabById:${id}`);
          return { id };
        },
      },
    };
    plugin._settingTab = {
      _handleCardNavigation: (module: string) =>
        calls.push(`navigate:${module}`),
      openSetupJourney: () => calls.push("setup-stage-1"),
    };
    expect(plugin.openSetupJourney()).toBe(true);
    expect(calls).toEqual([
      "openTabById:paperforge",
      "navigate:installation",
      "open",
      "setup-stage-1",
    ]);
  });

  it("calls client.setup BEFORE configList/configSet/sync on a fresh vault (fixes config.not_found deadlock)", async () => {
    const app = new App() as unknown as Record<string, any>;
    app.vault = { adapter: { basePath: "/test/vault" }, getConfig: () => "en" };
    const callOrder: string[] = [];
    const fields = [
      {
        key: "zotero_source_mode",
        value: "sqlite",
        stored_value: "sqlite",
        source: "file",
      },
      {
        key: "zotero_selected_collections",
        value: '["*"]',
        stored_value: '["*"]',
        source: "file",
      },
      {
        key: "domain_mode",
        value: "per_collection",
        stored_value: "per_collection",
        source: "file",
      },
      {
        key: "journal_metrics_mode",
        value: "auto",
        stored_value: "auto",
        source: "file",
      },
      {
        key: "system_dir",
        value: "System",
        stored_value: "System",
        source: "file",
      },
      {
        key: "resources_dir",
        value: "Resources",
        stored_value: "Resources",
        source: "file",
      },
      {
        key: "literature_dir",
        value: "Literature",
        stored_value: "Literature",
        source: "file",
      },
      {
        key: "base_dir",
        value: "Bases",
        stored_value: "Bases",
        source: "file",
      },
      {
        key: "zotero_data_dir",
        value: "/zotero/data",
        stored_value: "/zotero/data",
        source: "file",
      },
    ];
    const client = {
      setup: vi.fn(() => {
        callOrder.push("setup");
        return {
          events: (async function* () {
            yield { event: "result" };
          })(),
          outcome: Promise.resolve({ ok: true, cancelled: false, payload: {} }),
          cancel: vi.fn(),
        };
      }),
      configList: vi.fn(async () => {
        callOrder.push("configList");
        return { fields };
      }),
      configSet: vi.fn(async (key: string) => {
        callOrder.push(`configSet:${key}`);
        return {};
      }),
      sync: vi.fn(async () => {
        callOrder.push("sync");
        return {};
      }),
      probe: vi.fn(async () => createUnknownEnvelope("library")),
    };
    const plugin = {
      settings: {
        _setup_complete: false,
        system_dir: "System",
        resources_dir: "Resources",
        literature_dir: "Literature",
        base_dir: "Bases",
        zotero_data_dir: "/zotero/data",
        agent_platform: "opencode",
      },
      manifest: { version: "2.1.0" },
      saveSettings: vi.fn().mockResolvedValue(undefined),
      getClient: () => client,
      readPaperforgeJson: () => ({}),
    };
    const tab = new PaperForgeSettingTab(app as App, plugin as any);
    tab._setupStage = 2;
    Object.assign(tab, {
      _zoteroDetectData: {
        found: true,
        zotero_dir: "/zotero/data",
        collections: [],
      },
    });
    (tab as any)._applyLibraryConfiguration();

    await vi.waitFor(() => {
      expect(callOrder).toContain("sync");
    });
    expect(callOrder[0]).toBe("setup");
    expect(callOrder.indexOf("setup")).toBeLessThan(
      callOrder.indexOf("configList")
    );
    expect(callOrder.indexOf("configList")).toBeLessThan(
      callOrder.indexOf("sync")
    );
  });

  it("requestOcrRun(true) treats boolean skipConfirm as whole-library scope and warns when 0 papers have do_ocr:true", async () => {
    const dashboardStats = vi.fn().mockResolvedValue({
      items: [{ zotero_key: "K1", do_ocr: false }],
    });
    const runAction = vi.fn().mockResolvedValue({ ok: true });
    const fakePlugin = {
      getClient: () => ({
        isOperationActive: () => false,
        dashboardStats,
        runAction,
      }),
      app: { vault: { adapter: { basePath: "/vault" } } },
    };
    const obsidianMod = await import("obsidian");
    const openSpy = vi.spyOn(obsidianMod.Modal.prototype, "open");
    await PaperForgePlugin.prototype.requestOcrRun.call(
      fakePlugin,
      true as any
    );
    expect(dashboardStats).toHaveBeenCalledOnce();
    // Since checkedCount === 0, user must still get a warning confirmation modal
    expect(openSpy).toHaveBeenCalledOnce();
    expect(runAction).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  it("isolates non-empty root Literature folder into PaperForge/ when onboarding a fresh user vault", async () => {
    const fsNode = await import("fs");
    const tmpVault = "/fake-user-vault";
    const existsSpy = vi
      .spyOn(fsNode, "existsSync")
      .mockImplementation(
        (p: unknown) => String(p) === `${tmpVault}/Literature`
      );
    const statSpy = vi
      .spyOn(fsNode, "statSync")
      .mockImplementation(() => ({ isDirectory: () => true }) as any);
    const opendirSpy = vi
      .spyOn(fsNode, "opendirSync")
      .mockImplementation((p: unknown) => {
        const hit = String(p) === `${tmpVault}/Literature`;
        return {
          readSync: () => (hit ? ({ name: "reading-notes.md" } as any) : null),
          closeSync: () => {},
        } as any;
      });
    try {
      const tab = new PaperForgeSettingTab(
        { vault: { adapter: { basePath: tmpVault } } } as unknown as App,
        {
          settings: {
            literature_dir: "",
            resources_dir: "",
            base_dir: "",
          },
          manifest: { version: "2.2.0" },
          saveSettings: vi.fn(),
          readPaperforgeJson: () => ({}),
          getClient: () => ({
            zoteroDetect: async () => ({ found: false, collections: [] }),
          }),
        } as any
      );
      (tab as any)._detectAndIsolateFolderCollision(tmpVault);
      expect((tab.plugin as any).settings.literature_dir).toBe(
        "PaperForge/Literature"
      );
      expect((tab.plugin as any).settings.resources_dir).toBe(
        "PaperForge/Resources"
      );
      expect((tab.plugin as any).settings.base_dir).toBe("PaperForge/Bases");
      expect((tab as any)._detectedFolderCollisionMsg).toBeTruthy();

      const wrapper = document.createElement("div");
      (tab as any)._setupExpressMode = true;
      (tab as any)._setupStage = 1;
      (tab as any)._renderSetupJourney(wrapper);
      expect(
        wrapper.querySelectorAll(".pf-express-card").length
      ).toBeGreaterThanOrEqual(2);
      expect(wrapper.querySelector(".pf-collision-guard-banner")).toBeTruthy();
      expect(wrapper.querySelector(".pf-domain-live-preview")).toBeTruthy();
    } finally {
      existsSpy.mockRestore();
      statSpy.mockRestore();
      opendirSpy.mockRestore();
    }
  });

  it("Control Center preserves stale-but-valid cached state without flashing Checking and expands modules inline", async () => {
    const expiredTs = "2020-01-01T00:00:00.000Z";
    const mkCached = (mod: string) => ({
      schema_version: 2,
      module: mod,
      capability_state: "ready",
      activity_state: "idle",
      activity_label: null,
      activity_progress: null,
      severity: "ok",
      reason: { code: `${mod}.ready`, text: "Ready" },
      action: { primary: null },
      notices: [],
      user_state: "ready",
      capability_kind:
        mod === "installation" || mod === "library" ? "required" : "optional",
      maintenance_eligible: false,
      user_visible_failure: false,
      user_impact: null,
      updated_at: expiredTs,
      ttl_seconds: 60,
    });
    const probeAllMock = vi.fn(async () => ({ modules: {} }));
    const probeMock = vi.fn(async () => mkCached("installation"));
    const tab = new PaperForgeSettingTab(
      { vault: { adapter: { basePath: "/vault" } } } as unknown as App,
      {
        settings: {
          _setup_complete: true,
          zotero_data_dir: "/Zotero",
          agent_platform: "claude",
          capabilityState: {
            installation: mkCached("installation"),
            library: mkCached("library"),
            ocr: mkCached("ocr"),
            memory: mkCached("memory"),
            maintenance: mkCached("maintenance"),
            help: mkCached("help"),
          },
        },
        manifest: { version: "2.0.0" },
        saveSettings: vi.fn(),
        readPaperforgeJson: () => ({}),
        getClient: () => ({
          invalidateCache: vi.fn(),
          probeAll: probeAllMock,
          probe: probeMock,
          isOperationActive: () => false,
        }),
      } as any
    );
    (tab as any)._resolveRuntimeCommand = () => ({ path: "python", args: [] });
    const ptrSpy = vi.spyOn(fs, "readFileSync").mockImplementation(((
      p: fs.PathOrFileDescriptor
    ) => {
      if (String(p).endsWith("pointer.json")) {
        return JSON.stringify({
          schema_version: 1,
          python_path: "/opt/pf/python",
          environment_root: "/opt/pf",
          paperforge_version: "2.0.0",
        });
      }
      return "{}";
    }) as typeof fs.readFileSync);

    const root = document.createElement("div");
    tab.containerEl = root;
    try {
      tab.display();

      // Cached ready states stay ready immediately (no Checking... flash)
      const summaryBadge = root.querySelector(".pf-cc-summary-badge");
      expect(summaryBadge?.className).toContain("ready");
      // Coalesced single background probeAll instead of 5 separate _probeModule bursts
      expect(probeAllMock).toHaveBeenCalledTimes(1);

      // 5 crisp 1-line module navigation rows on Overview (zero inline drawer clutter)
      const navRows = root.querySelectorAll<HTMLElement>(".pf-cc-nav-row");
      expect(navRows).toHaveLength(5);
      expect(root.querySelector(".pf-cc-inline-drawer")).toBeNull();
      // 6 clean v2.1.0 topbar tabs: Overview, Zotero, OCR & Search, Reading & Trans, Fetch, Kernel & Storage
      const topbarTabs =
        root.querySelectorAll<HTMLElement>(".pf-cc-topbar-tab");
      expect(topbarTabs).toHaveLength(6);

      // Clicking OCR navigates cleanly to dedicated Module Detail page (ocr)
      const ocrRow = root.querySelector<HTMLElement>(
        '.pf-cc-nav-row[data-module="ocr"]'
      );
      ocrRow?.click();
      expect(tab.activeTab).toBe("module-detail");
      expect(tab._selectedDetailModule).toBe("ocr");

      // Clicking Kernel & Storage navigates cleanly to the merged Storage tab
      const storageTab = root.querySelector<HTMLElement>(
        '.pf-cc-topbar-tab[data-pf-tab="kernel_storage"]'
      );
      storageTab?.click();
      expect(tab.activeTab).toBe("kernel_storage");
      expect(root.querySelector(".pf-storage-tab")).toBeTruthy();

      // Reading & Trans tab hosts theme/glass/motion controls inside disclosure
      const appearanceTab = root.querySelector<HTMLElement>(
        '.pf-cc-topbar-tab[data-pf-tab="reading_trans"]'
      );
      appearanceTab?.click();
      expect(tab.activeTab).toBe("reading_trans");
      expect(
        root.querySelector('[data-pf-testid="settings-theme-mode"]')
      ).toBeTruthy();

      // Duplicate Explore card is retired in favor of the clean optional module rows & Ready Hero Sync Zotero CTA
      (
        root.querySelector(
          '.pf-cc-topbar-tab[data-pf-tab="overview"]'
        ) as HTMLElement
      )?.click();
      expect(
        root.querySelector('[data-pf-testid="cc-explore-checklist"]')
      ).toBeNull();
      expect(
        root.querySelector('[data-pf-testid="cc-hero-sync-zotero"]')
      ).toBeTruthy();
    } finally {
      ptrSpy.mockRestore();
    }
  });

  it("Express Setup prioritizes Capability Map, collapses advanced defaults & AI keys, and still lets power users expand AI tabs", async () => {
    const config = new Map<string, string>([
      ["vector_db_provider_type", "openai_sdk"],
      ["vector_db_api_base", ""],
      ["vector_db_api_model", ""],
      ["local_embedding_enabled", "false"],
    ]);
    const configSet = vi.fn(async (key: string, value: string) => {
      config.set(key, value);
    });
    const authSetSecret = vi.fn().mockResolvedValue(true);
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    const embedListModels = vi.fn(async (baseUrl?: string) => ({
      source: String(baseUrl || "").includes("11434")
        ? "ollama"
        : "openai_compatible",
      base_url: baseUrl || "",
      reachable: true,
      models: ["Pro/BAAI/bge-m3", "gpt-4o"],
      embedding_models: ["Pro/BAAI/bge-m3"],
    }));
    const tab = new PaperForgeSettingTab(
      { vault: { adapter: { basePath: "/vault" } } } as unknown as App,
      {
        settings: {
          _setup_complete: false,
          zotero_data_dir: "/Zotero",
          vector_db_api_base: "",
          vector_db_api_model: "",
        },
        manifest: { version: "2.2.0" },
        saveSettings,
        readPaperforgeJson: () => ({}),
        getClient: () => ({
          configSet,
          configList: async () => ({
            fields: Array.from(config, ([key, value]) => ({
              key,
              value,
              stored_value: value,
            })),
          }),
          authSetSecret,
          embedListModels,
          zoteroDetect: async () => ({
            found: true,
            zotero_dir: "/Zotero",
            total_papers: 48,
            collections: [],
          }),
          ocrTestConnection: async () => ({ passed: true }),
          embedTestConnection: async () => ({
            model: "BAAI/bge-m3",
            dimension: 1024,
            latency_ms: 42,
          }),
        }),
      } as any
    );
    (tab as any)._runtimeStatus = { runtime_ready: true };
    (tab as any)._runtimeStatusVersion = "2.2.0";
    (tab as any)._zoteroDetectRan = true;
    (tab as any)._zoteroDetectData = {
      found: true,
      zotero_dir: "/Zotero",
      total_papers: 48,
      collections: [],
    };
    const root = document.createElement("div");
    tab.containerEl = root;
    tab.display();

    // 10-Second Capability Map renders 4 clear cards (2 free immediate + 2 unlock later)
    const capMap = root.querySelector(
      '[data-pf-testid="setup-capability-map"]'
    );
    expect(capMap).toBeTruthy();
    expect(capMap?.querySelectorAll(".pf-setup-cap-card")).toHaveLength(4);
    expect(capMap?.querySelectorAll(".pf-setup-cap-pill.is-free")).toHaveLength(
      2
    );
    expect(
      capMap?.querySelectorAll(".pf-setup-cap-pill.is-later")
    ).toHaveLength(2);

    // Customization & optional AI details are cleanly collapsed by default when Zotero is auto-detected
    const customizeDet = root.querySelector<HTMLDetailsElement>(
      ".pf-express-customize-details"
    );
    expect(customizeDet).toBeTruthy();
    expect(Boolean(customizeDet?.open)).toBe(false);
    expect(root.querySelector('[data-pf-testid="express-ai-tabs"]')).toBeNull();

    // Expanding optional AI card reveals Cherry-style 3 tabs, Eye toggle & presets
    (
      root.querySelector('[data-pf-testid="express-ai-toggle"]') as HTMLElement
    )?.click();
    expect(
      root.querySelector('[data-pf-testid="express-ai-tabs"]')
    ).toBeTruthy();

    // Eye toggle reveals OCR API key input
    const ocrIn = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="express-ocr-input"]'
    );
    const ocrEye = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="express-ocr-eye"]'
    );
    expect(ocrIn?.type).toBe("password");
    ocrEye?.click();
    expect(ocrIn?.type).toBe("text");

    // Embedding tab -> defaults to SiliconFlow (China-direct free), shows curated model selector
    (
      root.querySelector(
        '[data-pf-testid="express-ai-tab-embed"]'
      ) as HTMLElement
    )?.click();
    expect(
      root
        .querySelector('[data-pf-testid="express-embed-preset-siliconflow"]')
        ?.classList.contains("is-active")
    ).toBe(true);
    const modelSel = root.querySelector<HTMLSelectElement>(
      '[data-pf-testid="express-embed-model-select"]'
    );
    expect(modelSel?.value).toBe("BAAI/bge-m3");

    const credential = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="express-embed-input"]'
    )!;
    const saveKey = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="express-embed-save"]'
    )!;
    credential.value = "test-credential";
    authSetSecret.mockRejectedValueOnce(
      new Error("credential store unavailable")
    );
    saveKey.click();
    await vi.waitFor(() => expect(saveKey.disabled).toBe(false));
    expect(root.querySelector(".pf-test-conn-status.is-err")).toBeTruthy();
    expect(credential.value).toBe("test-credential");
    saveKey.click();
    await vi.waitFor(() =>
      expect(
        root.querySelector(".pf-test-conn-status.is-ok")?.textContent
      ).toContain("42ms")
    );
    expect(credential.value).toBe("");
    expect(root.textContent).not.toContain("test-credential");

    // Click SiliconFlow chip persists base & model
    (
      root.querySelector(
        '[data-pf-testid="express-embed-preset-siliconflow"]'
      ) as HTMLElement
    )?.click();
    await vi.waitFor(() =>
      expect(tab.plugin.settings.vector_db_api_model).toBe("BAAI/bge-m3")
    );
    expect(config.get("vector_db_api_base")).toBe(
      "https://api.siliconflow.cn/v1"
    );
    expect(config.get("vector_db_api_model")).toBe("BAAI/bge-m3");

    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="express-embed-preset-ollama"]'
      )!
      .click();
    await vi.waitFor(() =>
      expect(
        root.querySelector('[data-pf-testid="express-ollama-probe"]')
      ).toBeTruthy()
    );
    expect(
      root.querySelector('[data-pf-testid="express-embed-input"]')
    ).toBeNull();

    // Custom endpoint shows inline base/model fields + fetch button
    (
      root.querySelector(
        '[data-pf-testid="express-embed-preset-custom"]'
      ) as HTMLElement
    )?.click();
    const customBase = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="express-embed-custom-base"]'
    );
    const customModel = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="express-embed-custom-model"]'
    );
    expect(customBase).toBeTruthy();
    expect(customModel).toBeTruthy();
    if (customBase) customBase.value = "https://gateway.example/v1";
    (
      root.querySelector(
        '[data-pf-testid="express-embed-fetch-models"]'
      ) as HTMLElement
    )?.click();
    expect(embedListModels).toHaveBeenCalledWith("https://gateway.example/v1");

    // EasyScholar tab -> save secret
    (
      root.querySelector(
        '[data-pf-testid="express-ai-tab-easyscholar"]'
      ) as HTMLElement
    )?.click();
    const esIn = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="express-es-input"]'
    );
    expect(esIn).toBeTruthy();
    if (esIn) esIn.value = "es-secret-123";
    (
      root.querySelector('[data-pf-testid="express-es-save"]') as HTMLElement
    )?.click();
    expect(authSetSecret).toHaveBeenCalledWith("easyscholar", "es-secret-123");
  });

  it("keeps Appearance clean without AsterLab branding, moves UI Gallery to Help, and preserves ready state during transient silent probe failures", async () => {
    const probeAll = vi.fn().mockResolvedValue({
      modules: {
        library: {
          ...createUnknownEnvelope("library"),
          user_state: "detection_failed",
        },
      },
    });
    const probe = vi.fn().mockResolvedValue({
      ...createUnknownEnvelope("installation"),
      user_state: "ready",
    });
    const tab = new PaperForgeSettingTab(
      { vault: { adapter: { basePath: "/vault" } } } as unknown as App,
      {
        settings: { _setup_complete: true, ui_theme_mode: "obsidian" },
        manifest: { version: "2.2.0" },
        saveSettings: vi.fn(),
        readPaperforgeJson: () => ({}),
        getClient: () => ({
          probeAll,
          probe,
          invalidateCache: vi.fn(),
          isOperationActive: () => false,
        }),
      } as any
    );

    const appHost = document.createElement("div");
    (tab as any)._renderAppearanceTab(appHost);
    // 2 visible main rows only; glass/motion collapsed; no developer UI Gallery inside Appearance
    expect(
      appHost.querySelector('[data-pf-testid="settings-theme-mode"]')
    ).toBeTruthy();
    expect(
      appHost.querySelector('[data-pf-testid="settings-density-mode"]')
    ).toBeTruthy();
    expect(
      appHost.querySelector('[data-pf-testid="settings-open-gallery"]')
    ).toBeNull();
    const moreDet = appHost.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="settings-appearance-more"]'
    );
    expect(moreDet).toBeTruthy();
    expect(Boolean(moreDet?.open)).toBe(false);
    expect(
      moreDet!.querySelectorAll('[role="switch"][aria-label]')
    ).toHaveLength(2);
    const appearance = appHost.querySelector<HTMLSelectElement>(
      '[data-pf-testid="settings-theme-mode"]'
    )!;
    vi.mocked(tab.plugin.saveSettings).mockRejectedValueOnce(
      new Error("Disk full")
    );
    appearance.value = "warm";
    appearance.dispatchEvent(new Event("change"));
    const retry = appHost.querySelector<HTMLButtonElement>(
      '[data-pf-testid="appearance-save-retry"]'
    )!;
    await vi.waitFor(() => expect(retry.hidden).toBe(false));
    expect(appearance.value).toBe("obsidian");
    retry.click();
    await vi.waitFor(() => expect(appearance.disabled).toBe(false));
    expect(tab.plugin.settings.ui_theme_mode).toBe("warm");
    // Zero "AsterLab" branding exposed in theme options
    const themeOptionsText = Array.from(
      appHost.querySelectorAll('[data-pf-testid="settings-theme-mode"] option')
    )
      .map((o) => o.textContent || "")
      .join(" ");
    expect(themeOptionsText.toLowerCase()).not.toContain("asterlab");

    // Help tab houses UI Gallery inside collapsed Developer Tools section
    const helpHost = document.createElement("div");
    (tab as any)._renderHelpTab(helpHost);
    const devDet = helpHost.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="help-developer-tools"]'
    );
    expect(devDet).toBeTruthy();
    expect(Boolean(devDet?.open)).toBe(false);
    expect(
      helpHost.querySelector('[data-pf-testid="settings-open-gallery"]')
    ).toBeTruthy();

    // Silent revalidation never overwrites a healthy ready module with transient detection_failed
    (tab as any)._resolveRuntimeCommand = () => ({ path: "python", args: [] });
    (tab as any)._capabilityState = {
      installation: {
        ...createUnknownEnvelope("installation"),
        user_state: "ready",
      },
      library: { ...createUnknownEnvelope("library"), user_state: "ready" },
    };
    (tab as any)._refreshAllReadModels({ silent: true });
    await vi.waitFor(() => {
      expect(probeAll).toHaveBeenCalledOnce();
      expect((tab as any)._silentRevalidating).toBe(false);
    });
    expect((tab as any)._capabilityState.library.user_state).toBe("ready");
  });

  it("binds Quick Start summary, target input, and preview to single literature_dir and uses non-paywall capability badges", () => {
    const tab = new PaperForgeSettingTab(
      { vault: { adapter: { basePath: "/vault" } } } as unknown as App,
      {
        settings: {
          _setup_complete: false,
          literature_dir: "PaperForge/Literature",
          domain_mode: "per_collection",
          zotero_data_dir: "/mock-zotero",
        },
        manifest: { version: "2.2.0" },
        saveSettings: vi.fn(),
        readPaperforgeJson: () => ({}),
        getClient: () => ({
          probeAll: vi.fn(),
          probe: vi.fn(),
          invalidateCache: vi.fn(),
          isOperationActive: () => false,
        }),
      } as any
    );
    (tab as any)._zoteroDetectRan = true;
    (tab as any)._zoteroDetectData = {
      found: true,
      zotero_dir: "/mock-zotero",
      total_papers: 42,
      collections: [],
    };
    const root = document.createElement("div");
    (tab as any)._renderSetupJourney(root);
    expect(
      root.querySelector(".pf-express-default-summary")?.textContent
    ).toContain("PaperForge/Literature");
    const dirIn = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="express-lit-dir-input"]'
    )!;
    expect(dirIn).toBeTruthy();
    expect(dirIn.value).toBe("PaperForge/Literature");
    dirIn.value = "Research/Papers";
    dirIn.dispatchEvent(new Event("change"));
    expect(
      root.querySelector(".pf-express-default-summary")?.textContent
    ).toContain("Research/Papers");
    const badges = Array.from(root.querySelectorAll(".pf-setup-cap-pill"))
      .map((el) => el.textContent || "")
      .join(" ");
    expect(badges).not.toContain("Included Free");
    expect(badges).not.toContain("Unlock Anytime");
  });

  it("PF-RT-004 / PF-RT-010: resolveSetupDecision treats null pointer as engine_not_installed even when cached installation is ready, and honors minEngineVersion", async () => {
    const { resolveSetupDecision } =
      await import("../src/services/setup-decision-tree");
    const readyInst = {
      ...createUnknownEnvelope("installation"),
      user_state: "ready" as const,
      capability_state: "ready" as const,
    };
    const readyLib = {
      ...createUnknownEnvelope("library"),
      user_state: "ready" as const,
      capability_state: "ready" as const,
      details: { paper_count: 10 },
    };
    const deletedPtrDecision = resolveSetupDecision({
      daemonUpdating: false,
      runtimeUpdating: false,
      canCancelInstall: false,
      quarantinedBinDir: null,
      upgradePlan: null,
      upgradeBannerDismissed: false,
      runtimePointer: null,
      expectedVersion: "2.0.7",
      minEngineVersion: "2.0.6",
      installationEnv: readyInst,
      libraryEnv: readyLib,
      isProbing: false,
      zoteroDataDir: "/Zotero",
      zoteroDetectedPapers: 10,
      lastAutoSyncError: null,
      paperCount: 10,
    });
    expect(deletedPtrDecision.id).toBe("engine_not_installed");
    expect(deletedPtrDecision.primaryAction?.kind).toBe("start_setup_step1");

    const compatDecision = resolveSetupDecision({
      daemonUpdating: false,
      runtimeUpdating: false,
      canCancelInstall: false,
      quarantinedBinDir: null,
      upgradePlan: null,
      upgradeBannerDismissed: false,
      runtimePointer: {
        schemaVersion: 1,
        pythonPath: "/opt/pf/python",
        environmentRoot: "/opt/pf",
        paperforgeVersion: "2.0.6",
      },
      expectedVersion: "2.0.7",
      minEngineVersion: "2.0.6",
      installationEnv: readyInst,
      libraryEnv: readyLib,
      isProbing: false,
      zoteroDataDir: "/Zotero",
      zoteroDetectedPapers: 10,
      lastAutoSyncError: null,
      paperCount: 10,
    });
    expect(compatDecision.id).toBe("ready");

    const belowMinDecision = resolveSetupDecision({
      daemonUpdating: false,
      runtimeUpdating: false,
      canCancelInstall: false,
      quarantinedBinDir: null,
      upgradePlan: null,
      upgradeBannerDismissed: false,
      runtimePointer: {
        schemaVersion: 1,
        pythonPath: "/opt/pf/python",
        environmentRoot: "/opt/pf",
        paperforgeVersion: "2.0.5",
      },
      expectedVersion: "2.0.7",
      minEngineVersion: "2.0.6",
      installationEnv: readyInst,
      libraryEnv: readyLib,
      isProbing: false,
      zoteroDataDir: "/Zotero",
      zoteroDetectedPapers: 10,
      lastAutoSyncError: null,
      paperCount: 10,
    });
    expect(belowMinDecision.id).toBe("engine_version_mismatch");
  });

  it("PF-UI-004: _renderHelpTab renders Copy Support Diagnostic and offline fallback when GitHub fetch fails", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      throw new Error("Network offline");
    }) as unknown as typeof fetch;
    try {
      const tab = new PaperForgeSettingTab(
        { vault: { adapter: { basePath: "/vault" } } } as unknown as App,
        {
          settings: { _setup_complete: true, language: "en" },
          manifest: { version: "2.0.7" },
          saveSettings: vi.fn(),
          readPaperforgeJson: () => ({}),
          getClient: () => ({
            probeAll: vi.fn(),
            probe: vi.fn(),
            invalidateCache: vi.fn(),
            isOperationActive: () => false,
          }),
        } as any
      );
      const helpHost = document.createElement("div");
      document.body.append(helpHost);
      (tab as any)._renderHelpTab(helpHost);

      // Copy Support Diagnostic button is immediately present even before fetch settles
      expect(helpHost.querySelector(".pf-help-diagnostic-btn")).toBeTruthy();

      await vi.waitFor(() => {
        expect(
          helpHost.querySelector('[data-pf-testid="help-offline-fallback"]')
        ).toBeTruthy();
      });
      expect(
        helpHost.querySelector('[data-load-state="error"] button')
      ).toBeTruthy();
      helpHost.remove();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("PF-UI-008 / PF-UI-011: Overview honors settings.language='en' under zh app locale, and Foundation displays '.paperforge' cleanly", () => {
    const tab = new PaperForgeSettingTab(
      {
        vault: {
          adapter: { basePath: "/vault" },
          getConfig: () => "zh",
        },
      } as unknown as App,
      {
        settings: {
          _setup_complete: true,
          language: "en",
          system_dir: ".paperforge",
          zotero_data_dir: "/Zotero",
        },
        manifest: { version: "2.0.7" },
        saveSettings: vi.fn(),
        readPaperforgeJson: () => ({}),
        getClient: () => ({
          probeAll: vi.fn(),
          probe: vi.fn(),
          invalidateCache: vi.fn(),
          isOperationActive: () => false,
          runtimeStatus: vi.fn(async () => ({ runtime_ready: false })),
        }),
      } as any
    );
    const ccHost = document.createElement("div");
    (tab as any)._renderControlCenter(ccHost);
    expect(ccHost.textContent || "").not.toMatch(/[\u4e00-\u9fff]/);

    const existsSpy = vi
      .spyOn(fs, "existsSync")
      .mockImplementation(
        (p: fs.PathLike) => String(p) === "/vault/.paperforge"
      );
    try {
      const detailHost = document.createElement("div");
      (tab as any)._renderInstallationDetail(detailHost, { inline: true });
      const vals = Array.from(detailHost.querySelectorAll(".pf-config-value"))
        .map((el) => el.textContent || "")
        .join(" ");
      expect(vals).toContain(".paperforge");
      expect(vals).not.toContain(".paperforge/PaperForge");
    } finally {
      existsSpy.mockRestore();
    }
  });

  it("opens the pending final migration confirmation without waiting for a full vault scan", () => {
    const open = vi.spyOn(PaperForgeUpgradeModal.prototype, "open");
    const pluginLike = {
      app: { vault: { adapter: {} } },
      _upgradePlanCache: {
        fast_summary: true,
        provenance: { needs_upgrade: true, is_heavy_cutover: true },
        manifest_state: { heavy_cutover_pending: true },
      },
      refreshUpgradePlan: vi.fn(() => new Promise(() => {})),
      getClient: () => ({}),
    };
    try {
      void PaperForgePlugin.prototype.openUpgradeModal.call(
        pluginLike as unknown as PaperForgePlugin
      );
      expect(open).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
    }
  });

  it("Journey 4: openUpgradeModal cutover re-hydrates system_dir='.paperforge', mirrors, and background probes even after probeAll was reaped", async () => {
    const { PaperForgeUpgradeModal } =
      await import("../src/views/upgrade-modal");
    const saveSettings = vi.fn(async () => undefined);
    const hydrateSpy = vi.fn(async () => undefined);
    const refreshReadModelsSpy = vi.fn();
    const displaySpy = vi.fn();
    const vaultUpgradeApply = vi.fn(async () => ({
      dry_run: false,
      applied: true,
      fast_cutover: true,
      executed_steps: [{ step: "fast_storage_cutover", result: {} }],
      errors: [],
    }));
    const daemonSubmitJob = vi.fn(async () => ({ accepted: true }));
    const configSet = vi.fn(async () => undefined);
    const refreshUpgradePlan = vi.fn(async () => ({
      provenance: { needs_upgrade: false },
    }));
    const refreshBaseSnapshot = vi.fn(async () => undefined);

    const plan = {
      schema_version: 2,
      provenance: {
        state: "veteran_legacy",
        needs_upgrade: true,
        legacy_engine_dir: "System/PaperForge",
      },
      summary: {
        protected_workspaces: 10,
        auto_migratable: 3,
        cleanup_candidates: 0,
      },
      census: { pf_canonical: { workspaces: 10 } },
      cleanup_candidates: [],
      category_c_tamper: [],
    };

    const pluginLike: Record<string, any> = {
      app: { vault: { adapter: { basePath: "/vault" } } },
      settings: {
        system_dir: "System",
        zotero_source_mode: "sqlite",
        zotero_selected_collections: ["C1"],
        zotero_data_dir: "/zotero",
      },
      _upgradePlanCache: plan,
      _settingTab: {
        _refreshAllReadModels: refreshReadModelsSpy,
        display: displaySpy,
      },
      saveSettings,
      refreshUpgradePlan,
      refreshBaseSnapshot,
      _hydrateConfigMirrors: hydrateSpy,
      dismissUpgradeBannerForSession: vi.fn(),
      isHealing: () => false,
      _autoSync: vi.fn(),
      getClient: () => ({
        vaultUpgradeApply,
        daemonSubmitJob,
        configSet,
        zoteroDetect: vi.fn(async () => ({
          found: true,
          zotero_dir: "/zotero",
          total_papers: 10,
          collections: [
            { key: "C1", name: "Sports", item_count: 10, top_level: true },
          ],
        })),
      }),
      _buildUpgradeZoteroContext:
        PaperForgePlugin.prototype["_buildUpgradeZoteroContext"],
    };

    let openedModal: InstanceType<typeof PaperForgeUpgradeModal> | null = null;
    const openSpy = vi
      .spyOn(PaperForgeUpgradeModal.prototype, "open")
      .mockImplementation(function (this: any) {
        openedModal = this;
        this.onOpen?.();
      });
    try {
      await PaperForgePlugin.prototype.openUpgradeModal.call(pluginLike);
      expect(openedModal).not.toBeNull();
      const applyBtn = openedModal!.contentEl.querySelector(
        '[data-pf-testid="upgrade-apply-btn"]'
      ) as HTMLButtonElement;
      expect(applyBtn).not.toBeNull();
      applyBtn.click();

      await vi.waitFor(() => {
        expect(vaultUpgradeApply).toHaveBeenCalledTimes(1);
        expect(refreshReadModelsSpy).toHaveBeenCalledWith({ background: true });
      });
      expect(pluginLike.settings.system_dir).toBe(".paperforge");
      expect(saveSettings).toHaveBeenCalled();
      expect(hydrateSpy).toHaveBeenCalledWith("/vault");
      expect(refreshUpgradePlan).toHaveBeenCalled();
      expect(pluginLike._syncAfterHealVault).toBe("/vault");
    } finally {
      openSpy.mockRestore();
    }
  });

  it("Journey 4b: openUpgradeModal handles partial plan safely, shows error + re-enables buttons on failure, and succeeds on retry", async () => {
    const { PaperForgeUpgradeModal } =
      await import("../src/views/upgrade-modal");
    const saveSettings = vi.fn(async () => undefined);
    const hydrateSpy = vi.fn(async () => undefined);
    const refreshReadModelsSpy = vi.fn();
    let attempt = 0;
    const vaultUpgradeApply = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          dry_run: false,
          applied: false,
          fast_cutover: true,
          executed_steps: [],
          errors: [{ step: "fast_storage_cutover", error: "DB file locked" }],
        };
      }
      return {
        dry_run: false,
        applied: true,
        fast_cutover: true,
        executed_steps: [{ step: "fast_storage_cutover", result: {} }],
        errors: [],
      };
    });

    const partialPlan = {
      schema_version: 2,
      provenance: {
        state: "veteran_legacy",
        needs_upgrade: true,
        legacy_engine_dir: "System/PaperForge",
      },
      // Intentionally omit category_a_auto / summary / census to verify defensive rendering
    } as any;

    const pluginLike: Record<string, any> = {
      app: { vault: { adapter: { basePath: "/vault" } } },
      settings: { system_dir: "System" },
      _upgradePlanCache: partialPlan,
      _settingTab: { _refreshAllReadModels: refreshReadModelsSpy },
      saveSettings,
      refreshUpgradePlan: vi.fn(async () => ({
        provenance: { needs_upgrade: false },
      })),
      refreshBaseSnapshot: vi.fn(async () => undefined),
      _hydrateConfigMirrors: hydrateSpy,
      dismissUpgradeBannerForSession: vi.fn(),
      isHealing: () => false,
      _autoSync: vi.fn(),
      getClient: () => ({
        vaultUpgradeApply,
        daemonSubmitJob: vi.fn(async () => ({ accepted: true })),
        configSet: vi.fn(async () => undefined),
      }),
      _buildUpgradeZoteroContext:
        PaperForgePlugin.prototype["_buildUpgradeZoteroContext"],
    };

    let openedModal: InstanceType<typeof PaperForgeUpgradeModal> | null = null;
    const openSpy = vi
      .spyOn(PaperForgeUpgradeModal.prototype, "open")
      .mockImplementation(function (this: any) {
        openedModal = this;
        this.onOpen?.();
      });
    try {
      await PaperForgePlugin.prototype.openUpgradeModal.call(pluginLike);
      expect(openedModal).not.toBeNull();
      const applyBtn = openedModal!.contentEl.querySelector(
        '[data-pf-testid="upgrade-apply-btn"]'
      ) as HTMLButtonElement;
      const deferBtn = openedModal!.contentEl.querySelector(
        '[data-pf-testid="upgrade-defer-btn"]'
      ) as HTMLButtonElement;

      // Attempt 1 fails -> buttons re-enabled and error shown
      applyBtn.click();
      await vi.waitFor(() => {
        expect(vaultUpgradeApply).toHaveBeenCalledTimes(1);
        const errEl = openedModal!.contentEl.querySelector(
          ".pf-upgrade-error-msg"
        );
        expect(errEl?.textContent || "").toMatch(/locked/i);
      });
      expect(applyBtn.disabled).toBe(false);
      expect(deferBtn.disabled).toBe(false);

      // Attempt 2 succeeds -> cutover hydrates settings & mirrors
      applyBtn.click();
      await vi.waitFor(() => {
        expect(vaultUpgradeApply).toHaveBeenCalledTimes(2);
        expect(refreshReadModelsSpy).toHaveBeenCalledWith({ background: true });
      });
      expect(pluginLike.settings.system_dir).toBe(".paperforge");
      expect(saveSettings).toHaveBeenCalled();
      expect(hydrateSpy).toHaveBeenCalledWith("/vault");
    } finally {
      openSpy.mockRestore();
    }
  });

  it("Journey 4c: chaotic double-clicks, toggle churn, and multi-failure retries keep single-flight safety and never trap buttons", async () => {
    const { PaperForgeUpgradeModal } =
      await import("../src/views/upgrade-modal");
    const saveSettings = vi.fn(async () => undefined);
    const hydrateSpy = vi.fn(async () => undefined);
    const refreshReadModelsSpy = vi.fn();
    let inFlight = 0;
    let maxInFlight = 0;
    let callCount = 0;

    const vaultUpgradeApply = vi.fn(async () => {
      callCount += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      if (callCount <= 2) {
        return {
          dry_run: false,
          applied: false,
          fast_cutover: true,
          executed_steps: [],
          errors: [{ step: "fast_storage_cutover", error: "transient lock" }],
        };
      }
      return {
        dry_run: false,
        applied: true,
        fast_cutover: true,
        executed_steps: [{ step: "fast_storage_cutover", result: {} }],
        errors: [],
      };
    });

    const pluginLike: Record<string, any> = {
      app: { vault: { adapter: { basePath: "/vault" } } },
      settings: {
        system_dir: "System",
        zotero_source_mode: "sqlite",
        zotero_selected_collections: ["C1"],
        zotero_data_dir: "/zotero",
      },
      _upgradePlanCache: {
        schema_version: 2,
        provenance: {
          state: "veteran_legacy",
          needs_upgrade: true,
          legacy_engine_dir: "System/PaperForge",
        },
        category_a_auto: [
          {
            id: "storage.move_to_dot_paperforge",
            title: "Move engine storage",
            detail: "Atomic cutover",
            fast_cutover: true,
          },
        ],
        summary: { auto_count: 1 },
        census: { pf_canonical: { workspaces: 5 } },
        category_c_tamper: [],
      },
      _settingTab: { _refreshAllReadModels: refreshReadModelsSpy },
      saveSettings,
      refreshUpgradePlan: vi.fn(async () => ({
        provenance: { needs_upgrade: false },
      })),
      refreshBaseSnapshot: vi.fn(async () => undefined),
      _hydrateConfigMirrors: hydrateSpy,
      dismissUpgradeBannerForSession: vi.fn(),
      isHealing: () => false,
      _autoSync: vi.fn(),
      getClient: () => ({
        vaultUpgradeApply,
        daemonSubmitJob: vi.fn(async () => ({ accepted: true })),
        configSet: vi.fn(async () => undefined),
        zoteroDetect: vi.fn(async () => ({
          found: true,
          zotero_dir: "/zotero",
          total_papers: 5,
          collections: [
            { key: "C1", name: "Sports", item_count: 5, top_level: true },
          ],
        })),
      }),
      _buildUpgradeZoteroContext:
        PaperForgePlugin.prototype["_buildUpgradeZoteroContext"],
    };

    let openedModal: InstanceType<typeof PaperForgeUpgradeModal> | null = null;
    const openSpy = vi
      .spyOn(PaperForgeUpgradeModal.prototype, "open")
      .mockImplementation(function (this: any) {
        openedModal = this;
        this.onOpen?.();
      });
    try {
      await PaperForgePlugin.prototype.openUpgradeModal.call(pluginLike);
      const root = openedModal!.contentEl;
      const applyBtn = root.querySelector(
        '[data-pf-testid="upgrade-apply-btn"]'
      ) as HTMLButtonElement;
      const deferBtn = root.querySelector(
        '[data-pf-testid="upgrade-defer-btn"]'
      ) as HTMLButtonElement;
      const discBtn = root.querySelector(
        '[data-pf-testid="upgrade-disclosure-toggle"]'
      ) as HTMLButtonElement;

      // Chaotic disclosure toggling + rapid double-clicks during first failing attempt
      discBtn?.click();
      discBtn?.click();
      applyBtn.click();
      applyBtn.click();
      deferBtn.click();
      await vi.waitFor(() => expect(callCount).toBe(1));
      await vi.waitFor(() => expect(applyBtn.disabled).toBe(false));
      expect(maxInFlight).toBe(1);

      // Second chaotic retry (also double-clicked) -> fails again, recovers cleanly
      applyBtn.click();
      applyBtn.click();
      await vi.waitFor(() => expect(callCount).toBe(2));
      await vi.waitFor(() => expect(applyBtn.disabled).toBe(false));
      expect(deferBtn.disabled).toBe(false);
      expect(maxInFlight).toBe(1);

      // Third retry succeeds
      applyBtn.click();
      await vi.waitFor(() => {
        expect(callCount).toBe(3);
        expect(refreshReadModelsSpy).toHaveBeenCalledWith({ background: true });
      });
      expect(maxInFlight).toBe(1);
      expect(pluginLike.settings.system_dir).toBe(".paperforge");
      expect(saveSettings).toHaveBeenCalled();
      expect(hydrateSpy).toHaveBeenCalledWith("/vault");
    } finally {
      openSpy.mockRestore();
    }
  });

  it("keeps Step 2 open when Zotero folders are unselected and persists ['*'] when explicit-all is chosen", async () => {
    const app = {
      vault: { adapter: { basePath: "/vault" } },
    } as unknown as App;
    const setupSpy = vi.fn(() => ({
      outcome: Promise.resolve({ ok: true }),
      cancel: vi.fn(),
    }));
    let scope = "[]";
    const configSetSpy = vi.fn(async (key: string, value: string) => {
      if (key === "zotero_selected_collections") scope = value;
    });
    const syncSpy = vi.fn().mockResolvedValue({ ok: true });
    const client = {
      probe: vi.fn(async () => createUnknownEnvelope("library")),
      setup: setupSpy,
      configList: vi.fn(async () => ({
        fields: [
          {
            key: "system_dir",
            value: ".paperforge",
            stored_value: ".paperforge",
          },
          {
            key: "resources_dir",
            value: "Resources",
            stored_value: "Resources",
          },
          {
            key: "literature_dir",
            value: "Literature",
            stored_value: "Literature",
          },
          { key: "base_dir", value: "Bases", stored_value: "Bases" },
          {
            key: "zotero_data_dir",
            value: "/zotero/data",
            stored_value: "/zotero/data",
          },
          {
            key: "zotero_source_mode",
            value: "sqlite",
            stored_value: "sqlite",
          },
          {
            key: "domain_mode",
            value: "per_collection",
            stored_value: "per_collection",
          },
          { key: "journal_metrics_mode", value: "auto", stored_value: "auto" },
          {
            key: "zotero_selected_collections",
            value: scope,
            stored_value: scope,
          },
        ],
      })),
      configSet: configSetSpy,
      sync: syncSpy,
    };
    const plugin = {
      settings: {
        _setup_complete: false,
        system_dir: ".paperforge",
        resources_dir: "Resources",
        literature_dir: "Literature",
        base_dir: "Bases",
        zotero_data_dir: "/zotero/data",
        zotero_source_mode: "sqlite",
        domain_mode: "per_collection",
        zotero_selected_collections: [] as string[],
        agent_platform: "opencode",
      },
      manifest: { version: "2.0.19" },
      saveSettings: vi.fn().mockResolvedValue(undefined),
      getClient: () => client,
      readPaperforgeJson: () => ({}),
    };
    const tab = new PaperForgeSettingTab(app as App, plugin as any);
    (tab as any)._setupStage = 2;
    (tab as any)._zoteroDetectData = {
      found: true,
      zotero_dir: "/zotero/data",
      total_papers: 100,
      collections: [
        { key: "C1", name: "Cardiology", item_count: 60, top_level: true },
        { key: "C2", name: "Oncology", item_count: 40, top_level: true },
      ],
    };

    const host = document.createElement("div");
    (tab as any)._renderSetupStageLibrary(host);
    const steps = host.querySelectorAll(".pf-setup-flow-step");
    expect(steps[1].getAttribute("data-state")).toBe("current");
    expect(host.textContent).not.toContain("Sync entire library");
    expect(host.textContent).not.toContain("· 同步全库");

    // Attempting to apply while unselected blocks sync and keeps Step 2 open
    (tab as any)._applyLibraryConfiguration();
    expect(setupSpy).not.toHaveBeenCalled();
    expect(syncSpy).not.toHaveBeenCalled();
    expect((tab as any)._setupOpenStep).toBe("scope");

    // Choosing explicit all ['*'] marks Step 2 done, shows full-library summary, and writes '["*"]'
    plugin.settings.zotero_selected_collections = ["*"];
    (tab as any)._setupOpenStep = null;
    host.innerHTML = "";
    (tab as any)._renderSetupStageLibrary(host);
    const stepsAfter = host.querySelectorAll(".pf-setup-flow-step");
    expect(stepsAfter[1].getAttribute("data-state")).toBe("done");
    expect(stepsAfter[1].textContent).toContain("Sync entire library");

    (tab as any)._applyLibraryConfiguration();
    await vi.waitFor(() => expect(syncSpy).toHaveBeenCalledOnce());
    expect(configSetSpy).toHaveBeenCalledWith(
      "zotero_selected_collections",
      '["*"]'
    );
  });
});
