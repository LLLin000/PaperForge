// @vitest-environment jsdom
/**
 * Settings decision-tree walkthrough.
 *
 * Mounts the REAL PaperForgeSettingTab, renders the real Control Center
 * hero (_renderControlCenter) for EVERY SetupDecisionId, clicks the real
 * rendered DOM buttons for EVERY SetupDecisionActionKind, and walks the
 * 7 user journeys (fresh install, plugin update, quarantine/probe
 * recovery, veteran legacy, heavy legacy, stale/error sync, tab
 * navigation) in both zh and en. No state may leak a raw i18n key.
 */
import { App } from "obsidian";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { DEFAULT_SETTINGS, createUnknownEnvelope } from "../src/constants";
import { setLanguage } from "../src/i18n";
import { PaperForgeSettingTab } from "../src/settings";
import { classifyVaultUpgradeSyncError } from "../src/services/feedback";

const pointer = vi.hoisted(() => ({
  value: null as Record<string, string> | null,
}));
vi.mock("../src/services/managed-runtime", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    readRuntimePointer: () => pointer.value,
    resolveRuntimeCommand: (ptr: { pythonPath?: string } | null) =>
      ptr?.pythonPath ? { command: ptr.pythonPath, args: [] } : null,
  };
});

// ── DOM polyfills (Obsidian HTMLElement extensions) ─────────────────────────
function polyfillHTMLElement() {
  const doc = globalThis.document;
  const proto = doc?.defaultView?.HTMLElement?.prototype as
    | Record<string, unknown>
    | undefined;
  if (!proto) return;
  const def = (name: string, fn: unknown) => {
    if (!(name in proto)) proto[name] = fn;
  };
  def("empty", function (this: HTMLElement) {
    this.innerHTML = "";
  });
  def(
    "createDiv",
    function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = document.createElement("div");
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.attr)
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      this.appendChild(el);
      return el;
    }
  );
  def(
    "createEl",
    function (
      this: HTMLElement,
      tag: string,
      opts?: {
        cls?: string;
        text?: string;
        type?: string;
        attr?: Record<string, string>;
        href?: string;
      }
    ) {
      const el = document.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.type) (el as HTMLInputElement).type = opts.type;
      if (opts?.href) (el as HTMLAnchorElement).href = opts.href;
      if (opts?.attr)
        for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
      this.appendChild(el);
      return el;
    }
  );
  def(
    "createSpan",
    function (this: HTMLElement, opts?: { cls?: string; text?: string }) {
      return (this as unknown as { createEl: CallableFunction }).createEl(
        "span",
        opts
      );
    }
  );
  def("setText", function (this: HTMLElement, text: string) {
    this.textContent = text;
  });
  def("setAttr", function (this: HTMLElement, k: string, v: string) {
    this.setAttribute(k, v);
    return this;
  });
  def("addClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.add(...cls);
  });
  def("removeClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.remove(...cls);
  });
  def(
    "toggleClass",
    function (this: HTMLElement, cls: string, force?: boolean) {
      this.classList.toggle(cls, force);
    }
  );
  def("appendText", function (this: HTMLElement, text: string) {
    this.appendChild(document.createTextNode(text));
  });
}
beforeAll(() => polyfillHTMLElement());

// ── World / plugin mock ─────────────────────────────────────────────────────
type Summary = {
  phaseText: string;
  current: number;
  total: number;
  startedAt: number | null;
};
const COMPAT_PTR = {
  schemaVersion: "1",
  pythonPath: process.execPath,
  paperforgeVersion: "2.0.4",
};
const OLD_PTR = { ...COMPAT_PTR, paperforgeVersion: "0.9.0" };

function makeEnv(
  mod: string,
  userState: string,
  reasonCode?: string,
  details?: Record<string, unknown>
) {
  return {
    ...createUnknownEnvelope(mod as never),
    user_state: userState,
    capability_state: userState === "ready" ? "ready" : "unknown",
    reason: { code: reasonCode ?? `${mod}.test`, text: "test reason" },
    details: details ?? {},
    updated_at: new Date().toISOString(),
  } as never;
}
const readyEnv = (mod: string, details?: Record<string, unknown>) =>
  makeEnv(mod, "ready", `${mod}.ready`, details);

type UpgradePlanLike = {
  provenance: {
    state: string;
    needs_upgrade: boolean;
    confidence: string;
    signals: string[];
  };
  manifest_state: Record<string, unknown>;
};

function makePlan(
  needsUpgrade: boolean,
  manifestState: Record<string, unknown> = {}
) {
  return {
    provenance: {
      state: needsUpgrade ? "veteran_legacy" : "standard_current",
      needs_upgrade: needsUpgrade,
      confidence: "high",
      signals: [],
    },
    manifest_state: manifestState,
  } as unknown as UpgradePlanLike;
}

function makeWorld(lang: "zh" | "en") {
  const w = {
    lang,
    daemonUpdating: false,
    runtimeUpdating: false,
    syncing: false,
    healing: false,
    quarantined: null as string | null,
    baseRows: null as Record<string, { has_pdf?: boolean }> | null,
    plan: null as ReturnType<typeof makePlan> | null,
    dismissed: false,
    lastSyncError: null as { message: string; at: number } | null,
    summaries: { runtime: null, sync: null, heal: null } as Record<
      string,
      Summary | null
    >,
    inst: readyEnv("installation"),
    lib: readyEnv("library", { paper_count: 42 }),
    zoteroDir: "/home/u/Zotero",
    setupComplete: true as boolean,
    client: {
      daemonSubmitJob: vi.fn().mockResolvedValue({ accepted: true }),
      vaultUpgradeHeal: vi.fn().mockResolvedValue({ ok: true }),
      sync: vi.fn().mockResolvedValue({ ok: true }),
      daemonCancelJob: vi.fn().mockResolvedValue({ ok: true }),
    },
    dismissQuarantine: vi.fn(() => {
      w.quarantined = null;
    }),
    openUpgradeModal: vi.fn().mockResolvedValue(undefined),
    dismissUpgrade: vi.fn(() => {
      w.dismissed = true;
    }),
    refreshUpgradePlan: vi.fn().mockResolvedValue(undefined),
  };
  return w;
}
type World = ReturnType<typeof makeWorld>;

function makeTab(w: World) {
  const app = new App();
  (app.vault as unknown as { adapter: { basePath: string } }).adapter = {
    basePath: "D:/FakeVault",
  };
  const plugin = {
    settings: {
      ...DEFAULT_SETTINGS,
      language: w.lang,
      _setup_complete: w.setupComplete,
      zotero_data_dir: w.zoteroDir,
      zotero_source_mode: "sqlite",
      zotero_selected_collections: [],
      _migration_warnings: [],
    },
    manifest: { version: "2.0.4" },
    saveSettings: vi.fn().mockResolvedValue(undefined),
    getClient: vi.fn(() => w.client),
    getActiveBackgroundTasks: vi.fn().mockReturnValue([]),
    isDaemonUpdating: () => w.daemonUpdating,
    isRuntimeUpdating: () => w.runtimeUpdating,
    isSyncing: () => w.syncing,
    isHealing: () => w.healing,
    getLiveTaskSummary: (kind: string) => w.summaries[kind] ?? null,
    getQuarantinedBinDir: () => w.quarantined,
    dismissQuarantineBanner: w.dismissQuarantine,
    getLastAutoSyncError: () => w.lastSyncError,
    getUpgradePlanCache: () => w.plan,
    isUpgradeBannerDismissed: () => w.dismissed,
    openUpgradeModal: w.openUpgradeModal,
    openLiteratureBase: vi.fn().mockResolvedValue(undefined),
    getBaseSnapshotCache: () => (w.baseRows ? { rows: w.baseRows } : null),
    dismissUpgradeBannerForSession: w.dismissUpgrade,
    refreshUpgradePlan: w.refreshUpgradePlan,
    _autoSyncRunning: false,
    _lastSyncTime: "",
  };
  const tab = new PaperForgeSettingTab(
    app,
    plugin as unknown as ConstructorParameters<typeof PaperForgeSettingTab>[1]
  );
  const t = tab as unknown as Record<string, unknown>;
  t._capabilityState = {
    installation: w.inst,
    library: w.lib,
    ocr: readyEnv("ocr"),
    memory: readyEnv("memory"),
    maintenance: readyEnv("maintenance"),
    help: readyEnv("help"),
  };
  // Stub collaborators whose real work is outside this walkthrough; the
  // click itself still travels button -> runDecisionAction -> these.
  t.display = vi.fn();
  t._maybeAutoDetectZotero = vi.fn();
  t._installerProgressLine = vi.fn().mockReturnValue("");
  t._cancelRuntimePoll = vi.fn();
  t._startSetupJourney = vi.fn();
  t._triggerRuntimeUpgrade = vi.fn();
  t._refreshAllModules = vi.fn();
  t._runManualSync = vi.fn();
  t._handleCardNavigation = vi.fn();
  return { tab, t, plugin };
}

function syncTabState(w: World, t: Record<string, unknown>) {
  (t._capabilityState as Record<string, unknown>).installation = w.inst;
  (t._capabilityState as Record<string, unknown>).library = w.lib;
}

function renderHero(
  w: World,
  tab: PaperForgeSettingTab,
  t: Record<string, unknown>
) {
  setLanguage(tab.app, w.lang);
  syncTabState(w, t);
  const host = document.createElement("div");
  document.body.appendChild(host);
  (
    tab as unknown as { _renderControlCenter: (el: HTMLElement) => void }
  )._renderControlCenter(host);
  const hero = host.querySelector(".pf-cc-summary") as HTMLElement | null;
  const buttons = Array.from(
    hero?.querySelectorAll<HTMLButtonElement>(
      ".pf-cc-summary-actions button"
    ) ?? []
  );
  return { host, hero, buttons };
}

const RAW_KEY =
  /(?:^|[\s"'(])(dt|cc|upgrade|phase|main|wizard|live_elapsed|daemon_job_kind|activity_runtime|base_missing|settings)_[a-z0-9_]+/i;
function expectCleanHero(hero: HTMLElement | null) {
  expect(hero, "hero rendered").not.toBeNull();
  const text = hero!.textContent ?? "";
  expect(text.trim().length).toBeGreaterThan(0);
  expect(text).not.toMatch(RAW_KEY);
  const badge = hero!.querySelector(".pf-cc-summary-badge");
  expect(badge?.textContent?.trim().length).toBeGreaterThan(0);
}

beforeEach(() => {
  document.body.innerHTML = "";
  // obsidian-test-mocks' App constructor calls the global createDiv helper.
  const g = globalThis as unknown as Record<string, unknown>;
  g.createDiv = (opts?: { cls?: string; text?: string }) => {
    const d = document.createElement("div");
    if (opts?.cls) d.className = opts.cls;
    if (opts?.text !== undefined) d.textContent = opts.text;
    return d;
  };
  g.createEl = (tag: string, opts?: { cls?: string; text?: string }) => {
    const el = document.createElement(tag);
    if (opts?.cls) el.className = opts.cls;
    if (opts?.text !== undefined) el.textContent = opts.text;
    return el;
  };
  g.createSpan = (opts?: { cls?: string; text?: string }) =>
    g.createEl("span", opts);
  pointer.value = { ...COMPAT_PTR };
  Object.assign(navigator, {
    clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});
afterEach(() => {
  vi.useRealTimers();
});

// ── 16-state matrix × 2 languages ───────────────────────────────────────────
for (const lang of ["zh", "en"] as const) {
  describe(`decision matrix (${lang})`, () => {
    it("engine_updating: progress + cancel_install click", () => {
      const w = makeWorld(lang);
      w.runtimeUpdating = true;
      const startedAt = Date.now() - 4000;
      w.summaries.runtime = {
        phaseText: lang === "zh" ? "正在安装引擎" : "Installing engine",
        current: 2,
        total: 5,
        startedAt,
      };
      const { tab, t } = makeTab(w);
      t._runtimePollTimer = { dummyPollHandle: true };
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("engine_updating");
      expectCleanHero(hero);
      expect(hero?.textContent).toContain(w.summaries.runtime.phaseText);
      expect(t._liveElapsedStartedAt).toBe(startedAt);
      expect(buttons).toHaveLength(1);
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._cancelRuntimePoll).toHaveBeenCalledOnce();
      t._runtimePollTimer = null;
    });

    it("engine_updating (detached installer): stop-watching label, click stops watching", () => {
      const w = makeWorld(lang);
      w.runtimeUpdating = false; // no daemon job → watch-only
      const { tab, t } = makeTab(w);
      t._runtimePollTimer = { dummyPollHandle: true };
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("engine_updating");
      expectCleanHero(hero);
      expect(buttons).toHaveLength(1);
      expect(buttons[0].textContent).toContain(
        lang === "zh" ? "停止" : "Stop watching"
      );
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._cancelRuntimePoll).toHaveBeenCalledOnce();
      t._runtimePollTimer = null;
    });

    it("engine_updating (daemon hot-swap): no cancel button, no throw", () => {
      const w = makeWorld(lang);
      w.daemonUpdating = true;
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("engine_updating");
      expectCleanHero(hero);
      expect(buttons).toHaveLength(0);
    });

    it("engine_quarantined: codeBlock + copy_quarantine_path + dismiss_quarantine", () => {
      const w = makeWorld(lang);
      w.quarantined = "C:/Av/pf-bin";
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("engine_quarantined");
      expectCleanHero(hero);
      expect(hero?.querySelector(".pf-defender-path-code")?.textContent).toBe(
        "C:/Av/pf-bin"
      );
      expect(buttons).toHaveLength(2);
      expect(() => buttons[0].click()).not.toThrow();
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "C:/Av/pf-bin"
      );
      expect(() => buttons[1].click()).not.toThrow();
      expect(w.dismissQuarantine).toHaveBeenCalledOnce();
    });

    it("checking: no actions, clean copy", () => {
      const w = makeWorld(lang);
      w.inst = makeEnv("installation", "checking");
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("checking");
      expectCleanHero(hero);
      expect(buttons).toHaveLength(0);
    });

    it("engine_not_installed: start_setup_step1 click", () => {
      pointer.value = null;
      const w = makeWorld(lang);
      w.inst = makeEnv(
        "installation",
        "setup_required",
        "installation.no_python"
      );
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "engine_not_installed"
      );
      expectCleanHero(hero);
      expect(buttons).toHaveLength(1);
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._startSetupJourney).toHaveBeenCalledWith(1);
    });

    it("engine_version_mismatch: update_engine click", () => {
      pointer.value = { ...OLD_PTR };
      const w = makeWorld(lang);
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "engine_version_mismatch"
      );
      expectCleanHero(hero);
      expect(hero?.textContent).toContain("0.9.0");
      expect(buttons).toHaveLength(1);
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._triggerRuntimeUpgrade).toHaveBeenCalledOnce();
    });

    it("engine_probe_failed: refresh_status + repair_engine clicks", () => {
      const w = makeWorld(lang);
      w.inst = makeEnv(
        "installation",
        "setup_required",
        "installation.probe_failed"
      );
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "engine_probe_failed"
      );
      expectCleanHero(hero);
      expect(buttons).toHaveLength(2);
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._refreshAllModules).toHaveBeenCalledOnce();
      expect(() => buttons[1].click()).not.toThrow();
      expect(t._startSetupJourney).toHaveBeenCalledWith(1, true);
    });

    it("legacy_vault_upgrade (normal): open_vault_upgrade + dismiss_vault_upgrade", () => {
      const w = makeWorld(lang);
      w.plan = makePlan(true);
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "legacy_vault_upgrade"
      );
      expectCleanHero(hero);
      expect(buttons).toHaveLength(2);
      expect(() => buttons[1].click()).not.toThrow();
      expect(w.dismissUpgrade).toHaveBeenCalledOnce();
      expect(t.display).toHaveBeenCalled();
      expect(() => buttons[0].click()).not.toThrow();
      expect(w.openUpgradeModal).toHaveBeenCalledOnce();
      expect(t._runManualSync).not.toHaveBeenCalled();
    });

    it("legacy_vault_upgrade (heavy, manifest only): single open CTA, never retry_sync", () => {
      const w = makeWorld(lang);
      w.plan = makePlan(false, { heavy_cutover_pending: true });
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "legacy_vault_upgrade"
      );
      expectCleanHero(hero);
      expect(buttons).toHaveLength(1);
      expect(() => buttons[0].click()).not.toThrow();
      expect(w.openUpgradeModal).toHaveBeenCalledOnce();
      expect(t._runManualSync).not.toHaveBeenCalled();
    });

    it("legacy heavy deferred: distinct paused state, resume CTA, never ready", () => {
      const w = makeWorld(lang);
      w.plan = makePlan(true, { heavy_cutover_pending: true });
      w.dismissed = true;
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "legacy_vault_deferred"
      );
      expectCleanHero(hero);
      expect(hero?.textContent).toContain(lang === "zh" ? "暂缓" : "paused");
      expect(buttons).toHaveLength(1);
      expect(() => buttons[0].click()).not.toThrow();
      expect(w.openUpgradeModal).toHaveBeenCalledOnce();
      expect(t._runManualSync).not.toHaveBeenCalled();
    });

    it("legacy_vault_deferred: open_vault_upgrade click", () => {
      const w = makeWorld(lang);
      w.plan = makePlan(true);
      w.dismissed = true;
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "legacy_vault_deferred"
      );
      expectCleanHero(hero);
      expect(buttons).toHaveLength(1);
      expect(() => buttons[0].click()).not.toThrow();
      expect(w.openUpgradeModal).toHaveBeenCalledOnce();
    });

    it("vault_healing: heal progress/elapsed wiring uses HEAL startedAt (ticker defect guard)", () => {
      vi.useFakeTimers();
      const w = makeWorld(lang);
      w.healing = true;
      w.syncing = true; // sync also active: elapsed must NOT steal sync startedAt
      const healStartedAt = Date.now() - 12000;
      const syncStartedAt = Date.now() - 999000;
      w.summaries.heal = {
        phaseText:
          lang === "zh"
            ? "第 2/5 步：恢复 OCR（320/977）"
            : "Step 2/5: Restoring OCR (320/977)",
        current: 2,
        total: 5,
        startedAt: healStartedAt,
      };
      w.summaries.sync = {
        phaseText: "sync phase",
        current: 1,
        total: 9,
        startedAt: syncStartedAt,
      };
      const { tab, t } = makeTab(w);
      t._isOpen = true;
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("vault_healing");
      expectCleanHero(hero);
      expect(hero?.textContent).toContain("320/977");
      expect(buttons).toHaveLength(0);
      // The elapsed ticker must track the HEAL task, not sync/null.
      expect(t._liveElapsedStartedAt).toBe(healStartedAt);
      expect(t._liveActivityTimer).not.toBeNull();
      const elSpan = hero!.querySelector(
        ".pf-cc-progress-meta span:last-child"
      );
      const before = elSpan?.textContent ?? "";
      vi.advanceTimersByTime(2000);
      expect(elSpan?.textContent).not.toBe(before);
      if (t._liveActivityTimer)
        clearInterval(t._liveActivityTimer as ReturnType<typeof setInterval>);
      vi.useRealTimers();
    });

    it("vault_heal_pending: resume_heal submits heal job (accepted path)", async () => {
      const w = makeWorld(lang);
      w.plan = makePlan(false, { heal_pending: true });
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("vault_heal_pending");
      expectCleanHero(hero);
      expect(buttons).toHaveLength(1);
      expect(() => buttons[0].click()).not.toThrow();
      await vi.waitFor(() =>
        expect(w.client.daemonSubmitJob).toHaveBeenCalledWith("upgrade.heal", {
          backfillOcr: true,
        })
      );
      expect(w.client.vaultUpgradeHeal).not.toHaveBeenCalled();
    });

    it("vault_heal_pending: resume_heal falls back to vaultUpgradeHeal when daemon rejects", async () => {
      const w = makeWorld(lang);
      w.plan = makePlan(false, { heal_pending: true });
      w.client.daemonSubmitJob.mockResolvedValue({ accepted: false });
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("vault_heal_pending");
      expect(() => buttons[0].click()).not.toThrow();
      await vi.waitFor(() =>
        expect(w.client.vaultUpgradeHeal).toHaveBeenCalledWith({
          backfillOcr: true,
        })
      );
    });

    it("zotero_not_configured: connect_zotero (ready foundation -> library detail)", () => {
      const w = makeWorld(lang);
      w.zoteroDir = "";
      w.lib = makeEnv("library", "setup_required", "library.zotero_missing");
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "zotero_not_configured"
      );
      expectCleanHero(hero);
      expect(buttons).toHaveLength(1);
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._handleCardNavigation).toHaveBeenCalledWith("library");
    });

    it("zotero_not_configured (setup incomplete): connect_zotero -> setup journey stage 2", () => {
      const w = makeWorld(lang);
      w.zoteroDir = "";
      w.setupComplete = false;
      w.lib = makeEnv("library", "setup_required", "library.zotero_missing");
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "zotero_not_configured"
      );
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._startSetupJourney).toHaveBeenCalledWith(2);
    });

    it("zotero_scope_required: connect_zotero click", () => {
      const w = makeWorld(lang);
      w.lib = makeEnv("library", "action_required", "library.scope_required");
      const { tab, t } = makeTab(w);
      t._zoteroDetectData = {
        found: true,
        total_papers: 10,
        collections: [{ key: "C1", name: "Folder 1" }],
      };
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "zotero_scope_required"
      );
      expectCleanHero(hero);
      expect(buttons).toHaveLength(1);
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._handleCardNavigation).toHaveBeenCalledWith("library");
    });

    it("library_syncing: sync progress + elapsed wiring", () => {
      const w = makeWorld(lang);
      w.syncing = true;
      const startedAt = Date.now() - 5000;
      w.summaries.sync = {
        phaseText: lang === "zh" ? "同步中" : "Syncing papers",
        current: 3,
        total: 5,
        startedAt,
      };
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("library_syncing");
      expectCleanHero(hero);
      expect(hero?.textContent).toContain(w.summaries.sync.phaseText);
      expect(t._liveElapsedStartedAt).toBe(startedAt);
      expect(buttons).toHaveLength(0);
    });

    it("library_sync_needed: retry_sync + connect_zotero clicks", () => {
      const w = makeWorld(lang);
      w.lib = makeEnv("library", "action_required", "library.index_stale", {
        paper_count: 42,
      });
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe(
        "library_sync_needed"
      );
      expectCleanHero(hero);
      expect(buttons).toHaveLength(2);
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._runManualSync).toHaveBeenCalledOnce();
      expect(() => buttons[1].click()).not.toThrow();
      expect(t._handleCardNavigation).toHaveBeenCalledWith("library");
    });

    it("library_sync_error: retry_sync + connect_zotero clicks", () => {
      const w = makeWorld(lang);
      w.lastSyncError = { message: "Sync exploded on item X", at: Date.now() };
      w.lib = readyEnv("library", { paper_count: 42 });
      const { tab, t } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("library_sync_error");
      expectCleanHero(hero);
      expect(hero?.textContent).toContain("Sync exploded on item X");
      expect(buttons).toHaveLength(2);
      expect(() => buttons[0].click()).not.toThrow();
      expect(t._runManualSync).toHaveBeenCalledOnce();
      expect(() => buttons[1].click()).not.toThrow();
      expect(t._handleCardNavigation).toHaveBeenCalledWith("library");
    });

    it("ready: imported count + PDF counts + open-library landing action", () => {
      const w = makeWorld(lang);
      w.baseRows = {
        K1: { has_pdf: true },
        K2: { has_pdf: true },
        K3: { has_pdf: false },
      };
      const { tab, t, plugin } = makeTab(w);
      const { hero, buttons } = renderHero(w, tab, t);
      expect(hero?.getAttribute("data-pf-decision")).toBe("ready");
      expectCleanHero(hero);
      expect(hero?.textContent).toContain("42");
      expect(hero?.textContent).toContain(
        lang === "zh" ? "有 PDF 可读" : "readable PDF"
      );
      expect(buttons).toHaveLength(2);
      expect(buttons[1].getAttribute("data-pf-testid")).toBe(
        "cc-hero-sync-zotero"
      );
      expect(() => buttons[0].click()).not.toThrow();
      expect(plugin.openLiteratureBase).toHaveBeenCalledOnce();
    });
  });
}

// ── Journeys (step-by-step transitions, real clicks) ────────────────────────
for (const lang of ["zh", "en"] as const) {
  describe(`journeys (${lang})`, () => {
    it("J1 fresh user: install -> updating -> zotero -> scope -> syncing -> ready", () => {
      pointer.value = null;
      const w = makeWorld(lang);
      w.inst = makeEnv(
        "installation",
        "setup_required",
        "installation.no_python"
      );
      w.lib = makeEnv("library", "setup_required", "library.zotero_missing");
      w.zoteroDir = "";
      const { tab, t, plugin } = makeTab(w);
      const decision = () =>
        renderHero(w, tab, t).hero?.getAttribute("data-pf-decision");

      let r = renderHero(w, tab, t);
      expect(r.hero?.getAttribute("data-pf-decision")).toBe(
        "engine_not_installed"
      );
      r.buttons[0].click();
      expect(t._startSetupJourney).toHaveBeenCalledWith(1);

      // engine_updating with cancel, then completion
      pointer.value = { ...COMPAT_PTR };
      w.runtimeUpdating = true;
      w.summaries.runtime = {
        phaseText: "Installing",
        current: 1,
        total: 5,
        startedAt: Date.now() - 1000,
      };
      t._runtimePollTimer = { dummyPollHandle: true };
      r = renderHero(w, tab, t);
      expect(r.hero?.getAttribute("data-pf-decision")).toBe("engine_updating");
      expectCleanHero(r.hero);
      r.buttons[0].click();
      expect(t._cancelRuntimePoll).toHaveBeenCalledOnce();
      t._runtimePollTimer = null;
      t._runtimePollTimer = null;
      w.runtimeUpdating = false;
      w.summaries.runtime = null;
      w.inst = readyEnv("installation");

      r = renderHero(w, tab, t);
      expect(r.hero?.getAttribute("data-pf-decision")).toBe(
        "zotero_not_configured"
      );
      r.buttons[0].click();
      expect(t._handleCardNavigation).toHaveBeenCalledWith("library");

      w.zoteroDir = "/home/u/Zotero";
      plugin.settings.zotero_data_dir = w.zoteroDir;
      w.lib = makeEnv("library", "action_required", "library.scope_required");
      t._zoteroDetectData = {
        found: true,
        total_papers: 10,
        collections: [{ key: "C1", name: "Folder 1" }],
      };
      expect(decision()).toBe("zotero_scope_required");
      renderHero(w, tab, t).buttons[0].click();

      w.lib = readyEnv("library", { paper_count: 42 });
      w.syncing = true;
      w.summaries.sync = {
        phaseText: "Syncing",
        current: 2,
        total: 5,
        startedAt: Date.now() - 2000,
      };
      expect(decision()).toBe("library_syncing");

      w.syncing = false;
      w.summaries.sync = null;
      w.lib = readyEnv("library", { paper_count: 42 });
      expect(decision()).toBe("ready");
    });

    it("J2 plugin update: hot-swap -> mismatch -> update -> updating -> ready", () => {
      const w = makeWorld(lang);
      const { tab, t } = makeTab(w);
      const decision = () =>
        renderHero(w, tab, t).hero?.getAttribute("data-pf-decision");

      w.daemonUpdating = true;
      expect(decision()).toBe("engine_updating");
      w.daemonUpdating = false;

      pointer.value = { ...OLD_PTR };
      let r = renderHero(w, tab, t);
      expect(r.hero?.getAttribute("data-pf-decision")).toBe(
        "engine_version_mismatch"
      );
      r.buttons[0].click();
      expect(t._triggerRuntimeUpgrade).toHaveBeenCalledOnce();

      pointer.value = { ...COMPAT_PTR };
      w.runtimeUpdating = true;
      w.summaries.runtime = {
        phaseText: "Updating engine",
        current: 4,
        total: 5,
        startedAt: Date.now() - 1000,
      };
      expect(decision()).toBe("engine_updating");

      w.runtimeUpdating = false;
      w.summaries.runtime = null;
      expect(decision()).toBe("ready");
    });

    it("J3 recovery: checking -> quarantined (copy+dismiss) -> probe_failed (refresh+repair)", () => {
      const w = makeWorld(lang);
      const { tab, t } = makeTab(w);
      const decision = () =>
        renderHero(w, tab, t).hero?.getAttribute("data-pf-decision");

      w.inst = makeEnv("installation", "checking");
      expect(decision()).toBe("checking");

      w.inst = readyEnv("installation");
      w.quarantined = "C:/Av/pf-bin";
      let r = renderHero(w, tab, t);
      expect(r.hero?.getAttribute("data-pf-decision")).toBe(
        "engine_quarantined"
      );
      r.buttons[0].click();
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "C:/Av/pf-bin"
      );
      r.buttons[1].click();
      expect(w.dismissQuarantine).toHaveBeenCalledOnce();

      w.inst = makeEnv(
        "installation",
        "setup_required",
        "installation.probe_failed"
      );
      r = renderHero(w, tab, t);
      expect(r.hero?.getAttribute("data-pf-decision")).toBe(
        "engine_probe_failed"
      );
      r.buttons[0].click();
      expect(t._refreshAllModules).toHaveBeenCalledOnce();
      r.buttons[1].click();
      expect(t._startSetupJourney).toHaveBeenCalledWith(1, true);
    });

    it("J4 veteran legacy: upgrade -> defer -> deferred -> open -> heal x5 -> syncing -> ready", () => {
      const w = makeWorld(lang);
      w.plan = makePlan(true);
      const { tab, t } = makeTab(w);
      const render = () => renderHero(w, tab, t);
      const decision = () => render().hero?.getAttribute("data-pf-decision");

      let r = render();
      expect(r.hero?.getAttribute("data-pf-decision")).toBe(
        "legacy_vault_upgrade"
      );
      r.buttons[1].click(); // dismiss_vault_upgrade
      expect(w.dismissUpgrade).toHaveBeenCalledOnce();
      expect(decision()).toBe("legacy_vault_deferred");

      r = render();
      r.buttons[0].click(); // open_vault_upgrade
      expect(w.openUpgradeModal).toHaveBeenCalledOnce();

      // Cutover accepted: provenance flips, heal runs all 5 phases.
      w.plan = makePlan(false);
      w.dismissed = false;
      w.healing = true;
      const healStartedAt = Date.now() - 30000;
      for (let step = 1; step <= 5; step++) {
        w.summaries.heal = {
          phaseText: `Step ${step}/5 phase (${step * 10}/50)`,
          current: step,
          total: 5,
          startedAt: healStartedAt,
        };
        r = render();
        expect(r.hero?.getAttribute("data-pf-decision")).toBe("vault_healing");
        expect(r.hero?.textContent).toContain(`Step ${step}/5`);
        expect(t._liveElapsedStartedAt).toBe(healStartedAt);
      }

      w.healing = false;
      w.summaries.heal = null;
      w.syncing = true;
      w.summaries.sync = {
        phaseText: "Syncing",
        current: 1,
        total: 5,
        startedAt: Date.now() - 1000,
      };
      expect(decision()).toBe("library_syncing");
      w.syncing = false;
      w.summaries.sync = null;
      expect(decision()).toBe("ready");
    });

    it("J5 heavy legacy: VAULT_UPGRADE_REQUIRED intercepted -> pending -> resume_heal -> healing -> ready", async () => {
      // Simulated sync error classification (the Literature-hub pattern).
      expect(classifyVaultUpgradeSyncError("VAULT_UPGRADE_REQUIRED", "")).toBe(
        "upgrade_required"
      );
      const w = makeWorld(lang);
      w.plan = makePlan(true, { heavy_cutover_pending: true });
      const { tab, t } = makeTab(w);
      const render = () => renderHero(w, tab, t);
      const decision = () => render().hero?.getAttribute("data-pf-decision");

      let r = render();
      expect(r.hero?.getAttribute("data-pf-decision")).toBe(
        "legacy_vault_upgrade"
      );
      expectCleanHero(r.hero);
      // Heavy-cutover CTA only — clicking must open the upgrade modal,
      // never trigger a (doomed) retry_sync.
      r.buttons[0].click();
      expect(w.openUpgradeModal).toHaveBeenCalledOnce();
      expect(t._runManualSync).not.toHaveBeenCalled();

      // Heal interrupted mid-flight: pending state with resume CTA.
      w.plan = makePlan(false, { heal_pending: true });
      r = render();
      expect(r.hero?.getAttribute("data-pf-decision")).toBe(
        "vault_heal_pending"
      );
      r.buttons[0].click();
      await vi.waitFor(() =>
        expect(w.client.daemonSubmitJob).toHaveBeenCalledWith("upgrade.heal", {
          backfillOcr: true,
        })
      );

      w.plan = makePlan(false);
      w.healing = true;
      w.summaries.heal = {
        phaseText: "Resuming heal",
        current: 2,
        total: 5,
        startedAt: Date.now() - 3000,
      };
      expect(decision()).toBe("vault_healing");
      w.healing = false;
      w.summaries.heal = null;
      expect(decision()).toBe("ready");
    });

    it("J6 stale index & sync error: retry_sync recovers to ready", () => {
      const w = makeWorld(lang);
      const { tab, t } = makeTab(w);
      const decision = () =>
        renderHero(w, tab, t).hero?.getAttribute("data-pf-decision");

      w.lib = makeEnv("library", "action_required", "library.index_stale", {
        paper_count: 42,
      });
      expect(decision()).toBe("library_sync_needed");
      renderHero(w, tab, t).buttons[0].click();
      expect(t._runManualSync).toHaveBeenCalledOnce();

      w.lastSyncError = { message: "network down mid-sync", at: Date.now() };
      expect(decision()).toBe("library_sync_error");
      renderHero(w, tab, t).buttons[0].click();
      expect(t._runManualSync).toHaveBeenCalledTimes(2);

      w.lastSyncError = null;
      w.lib = readyEnv("library", { paper_count: 42 });
      expect(decision()).toBe("ready");
    });
  });
}

// ── J7: real display() tab navigation ───────────────────────────────────────
describe("Settings tab navigation (real display)", () => {
  it("switches overview/modules/storage/appearance/help + module details without throwing", () => {
    for (const lang of ["zh", "en"] as const) {
      const w = makeWorld(lang);
      const { tab, t } = makeTab(w);
      // Undo the stubs: this journey mounts the real tab.
      delete t.display;
      delete t._handleCardNavigation;
      (t as Record<string, unknown>)._probeModule = vi.fn();
      const container = document.createElement("div");
      document.body.appendChild(container);
      t.containerEl = container;
      setLanguage(tab.app, lang);
      vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("offline in test"))
      );

      expect(() => tab.display()).not.toThrow();
      expect(container.textContent?.length ?? 0).toBeGreaterThan(0);
      expect(container.textContent ?? "").not.toMatch(RAW_KEY);

      // Click every v2.1.0 topbar tab button for real.
      for (const tabId of [
        "zotero",
        "ocr_embed",
        "reading_trans",
        "fetch",
        "kernel_storage",
        "overview",
      ]) {
        const btn = container.querySelector<HTMLButtonElement>(
          `[data-pf-tab="${tabId}"]`
        );
        expect(btn, `tab button ${tabId} (${lang})`).not.toBeNull();
        expect(() => btn!.click()).not.toThrow();
        expect(container.textContent?.trim().length ?? 0).toBeGreaterThan(0);
      }

      // Module detail cards -> back home.
      const nav = tab as unknown as {
        _handleCardNavigation: (m: string) => void;
        _goHome: () => void;
      };
      for (const mod of ["installation", "library"]) {
        expect(() => nav._handleCardNavigation(mod)).not.toThrow();
        const heading = container.querySelector(`#pf-${mod}-detail-heading`);
        expect(heading, `${mod} detail heading (${lang})`).not.toBeNull();
        expect(container.textContent ?? "").not.toMatch(RAW_KEY);
      }
      expect(() => nav._goHome()).not.toThrow();
      // Back home re-renders the hero. Its exact decision depends on the
      // async runtime-status probe the Installation detail kicked off
      // (mock client has no runtimeStatus), so assert presence + cleanliness
      // rather than a specific state here; the matrix covers every state.
      const heroBack = container.querySelector(".pf-cc-summary");
      expect(heroBack, `hero back on overview (${lang})`).not.toBeNull();
      expectCleanHero(heroBack as HTMLElement);
      vi.unstubAllGlobals();
    }
  });
});
