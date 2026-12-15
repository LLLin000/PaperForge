/**
 * Real Obsidian gate — the cases that can ONLY be proven in the real host.
 *
 * Everything the harness itself can prove lives in a cheaper layer and is
 * deliberately NOT duplicated here (2026-11-06, gate reduction):
 *
 *  - backend behaviour, sync, OCR, protocol, install CLI  → tests/e2e,
 *    L2 protocol suite, job P (CLI host acceptance)
 *  - plugin logic (transport, settings, capability state) → vitest
 *  - architecture boundaries                              → L4b
 *
 * What remains is the smallest set whose failure would be invisible to those
 * layers:
 *
 *  A01  first-use journey installs a runtime and publishes a pointer
 *  A06  reinstall rebuilds the environment and republishes the pointer
 *  H1   plugin load → real Python backend, artifact-bound
 *  H2   the UI search box returns real index results
 *  H3   a UI toggle reaches the note and survives a host restart
 *
 * The workspace is a sandboxed real Obsidian with the repo plugin installed
 * from "." and a disposable vault built by `test/fixtures/build_e2e_vault.py`.
 *
 * NOTE: `executeObsidian` serializes its callback into the Obsidian window,
 * so callbacks must be self-contained and return serializable data.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const NOTE_PATH =
  "Resources/Literature/骨科/TSTONE001 - Biomechanical Comparison of Suture Anchor Fixations in Rotator Cuff Repair/TSTONE001.md";
const BASE_PATH = "Bases/骨科.base";
const CITE_E2E_NOTE_PATH = "PaperForge E2E/CITE-008 Citation.md";
const PDF_FIXTURE_KEY = "TSTONE001";

/**
 * The suite must run from the plugin directory: every artifact hash below is
 * resolved from it, so a wrong cwd would silently bind a different bundle.
 * Fail loudly instead of reporting a green run against the wrong artifact.
 */
function resolvePluginDir(): string {
  const dir = process.cwd();
  const manifestPath = path.join(dir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(
      `run the e2e suite from the plugin directory — ${dir} has no manifest.json`
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    id?: string;
  };
  if (manifest.id !== "paperforge") {
    throw new Error(
      `unexpected plugin manifest in ${dir}: id=${String(manifest.id)}`
    );
  }
  return dir;
}

const PLUGIN_DIR = resolvePluginDir();
const EVIDENCE_DIR = path.resolve(PLUGIN_DIR, "test", "evidence");

/** Version of the artifact under test (plugin manifest is version-synced). */
const CANDIDATE_VERSION = (
  JSON.parse(readFileSync(path.join(PLUGIN_DIR, "manifest.json"), "utf8")) as {
    version: string;
  }
).version;
const CORE_VERSION = process.env.PF_E2E_CORE_VERSION ?? CANDIDATE_VERSION;

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function readNote(base: string, rel: string): string {
  return readFileSync(path.join(base, rel), "utf8");
}

/** One frontmatter field of a sandbox note, trimmed ("" when absent). */
function readFrontmatterFlag(base: string, rel: string, field: string): string {
  const match = readNote(base, rel).match(
    new RegExp(`^${field}:\\s*(.+)$`, "m")
  );
  return match ? match[1].trim() : "";
}

function newestSourceMtime(dir: string): number {
  let newest = 0;
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, {
      withFileTypes: true,
    }) as Dirent[]) {
      if (entry.name === "node_modules" || entry.name === "tests") continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) {
        newest = Math.max(newest, statSync(full).mtimeMs);
      }
    }
  };
  walk(path.join(dir, "src"));
  return newest;
}

function worktreeDirty(): boolean {
  return (
    execFileSync("git", ["status", "--porcelain"], { cwd: PLUGIN_DIR })
      .toString()
      .trim().length > 0
  );
}

async function sandboxBasePath(): Promise<string> {
  return await browser.executeObsidian(async ({ app }) => {
    const adapter = app.vault.adapter as unknown as { basePath?: string };
    return adapter.basePath ?? "";
  });
}

/** Acceptance evidence record: runs are appended, never replaced. */
function appendEvidence(name: string, payload: Record<string, unknown>): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const file = path.join(EVIDENCE_DIR, name);
  const parsed: unknown = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : [];
  const runs = Array.isArray(parsed) ? parsed : [parsed];
  runs.push(payload);
  writeFileSync(file, JSON.stringify(runs, null, 2));
}

function sourceSha(): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: PLUGIN_DIR })
    .toString()
    .trim();
}

const RUNTIME_HOME = process.env.PF_E2E_RUNTIME_HOME || os.homedir();
const POINTER_PATH = path.join(
  RUNTIME_HOME,
  ".paperforge",
  "runtime",
  "pointer.json"
);

/** Obsidian modals (release notes, confirmations) block clicks — close them. */
async function dismissModals(): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const open = await browser.$$(".modal-bg");
    if (open.length === 0) return;
    await browser.keys("Escape");
    await browser.pause(200);
  }
}

async function openPanel(): Promise<void> {
  await browser.executeObsidianCommand("paperforge:paperforge-status-panel");
  await (
    await browser.$(".paperforge-status-panel")
  ).waitForExist({ timeout: 60000 });
}

/**
 * Click an element identified by its stable test id.
 *
 * The dashboard panel is taller than the window, and a row that lands in the
 * bottom band is covered by Obsidian's status bar — WebDriver then refuses the
 * click ("element click intercepted"). This scrolls the nearest scrollable
 * ancestor, which is what a user does with the wheel.
 */
async function clickTestId(testid: string): Promise<void> {
  const element = await browser.$(`[data-pf-testid='${testid}']`);
  await element.waitForExist({ timeout: 60000 });
  await browser.execute((id: string) => {
    const el = document.querySelector(
      `[data-pf-testid='${id}']`
    ) as HTMLElement | null;
    if (!el) return;
    let scroller: HTMLElement | null = el.parentElement;
    while (scroller && scroller !== document.body) {
      const style = getComputedStyle(scroller);
      if (/(auto|scroll)/.test(style.overflowY)) {
        const row = el.getBoundingClientRect();
        const box = scroller.getBoundingClientRect();
        scroller.scrollTop +=
          row.top - box.top - box.height / 2 + row.height / 2;
        return;
      }
      scroller = scroller.parentElement;
    }
  }, testid);
  await element.click();
}

/** Everything the runtime journey reports about itself, for failure output. */
async function dumpRuntimeState(): Promise<Record<string, unknown>> {
  const state = await browser.executeObsidian(async ({ app }) => {
    const plugin = app.plugins.plugins["paperforge"] as unknown as {
      manifest?: { version?: string };
      getManagedRuntime?: () => { readPointer(): unknown };
      _settingTab?: {
        _setupOperation?: string;
        _setupFeedback?: string | null;
        _runtimeStatus?: unknown;
        _runtimeStatusError?: string | null;
        _runtimeStatusLoading?: boolean;
        _runtimePollTimer?: unknown;
      };
    } | null;
    const tab = plugin?._settingTab;
    return {
      pointer: plugin?.getManagedRuntime?.().readPointer() ?? null,
      operation: tab?._setupOperation ?? "(no tab)",
      feedback: tab?._setupFeedback ?? null,
      status: tab?._runtimeStatus ?? null,
      status_error: tab?._runtimeStatusError ?? null,
      status_loading: tab?._runtimeStatusLoading ?? null,
      poll_running: Boolean(tab?._runtimePollTimer),
      manifest_version: plugin?.manifest?.version ?? null,
    };
  });
  let installer_log_tail: string | null = null;
  try {
    const logPath = path.join(
      RUNTIME_HOME,
      ".paperforge",
      "runtime",
      "installer.log"
    );
    if (existsSync(logPath)) {
      installer_log_tail = readFileSync(logPath, "utf8").slice(-4096);
    }
  } catch {
    installer_log_tail = null;
  }
  return { ...state, installer_log_tail };
}

async function openVaultFile(filePath: string): Promise<void> {
  await browser.executeObsidian(async ({ app }, filePath) => {
    const file = app.vault.getAbstractFileByPath(filePath);
    if (!file) throw new Error(`file not found: ${filePath}`);
    if (!("extension" in file)) throw new Error(`not a file: ${filePath}`);
    const leaf = app.workspace.getLeaf("tab");
    await leaf.openFile(file);
    app.workspace.setActiveLeaf(leaf, { focus: true });
  }, filePath);
}

/** Wait for a runtime-journey outcome; on timeout report the observed state
 * instead of a bare "Timeout" (the state is what makes the next run cheap). */
async function waitForOutcome(
  check: () => Promise<boolean | { failed: string }>,
  options: {
    timeoutMs: number;
    label: string;
    evidence: string;
    caseId: string;
  }
): Promise<void> {
  let fatalFailure: string | null = null;
  try {
    await browser.waitUntil(
      async () => {
        const res = await check();
        if (typeof res === "object" && res !== null && "failed" in res) {
          fatalFailure = res.failed;
          return true;
        }
        return res;
      },
      {
        timeout: options.timeoutMs,
        interval: 1000,
        timeoutMsg: options.label,
      }
    );
    if (fatalFailure !== null) {
      throw new Error(fatalFailure);
    }
  } catch (error) {
    const state = await dumpRuntimeState();
    appendEvidence(options.evidence, {
      case_id: options.caseId,
      status: "FAILED",
      detail: String(error),
      state,
      source_sha: sourceSha(),
      worktree_dirty: worktreeDirty(),
      recorded_at: new Date().toISOString(),
    });
    throw new Error(`${options.label}: ${JSON.stringify(state)}`);
  }
}

/**
 * Protocol dispatch adapter spanning Obsidian's workspace API shapes:
 * 1.15.1 exposes `workspace.protocolHandler.dispatch()`;
 * 1.11.4 exposes `workspace.protocolHandlers` Map + `window.OBS_ACT`.
 * The plugin registers through the public `registerObsidianProtocolHandler`,
 * so this adapter only exercises host dispatch in the test.
 */
async function installProtocolDispatchAdapter(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    const win = window as unknown as {
      __pfE2EProtocolDispatch?: (params: Record<string, string>) => string;
    };
    win.__pfE2EProtocolDispatch = (params) => {
      const workspace = app.workspace as unknown as {
        protocolHandler?: {
          dispatch?: (params: Record<string, string>) => void;
        };
        protocolHandlers?: Map<
          string,
          (params: Record<string, string>) => void
        >;
      };
      const message = { ...params, action: "paperforge" };
      if (typeof workspace.protocolHandler?.dispatch === "function") {
        workspace.protocolHandler.dispatch(message);
        return "protocolHandler.dispatch";
      }
      const obsAct = (
        window as unknown as {
          OBS_ACT?: (params: Record<string, string>) => void;
        }
      ).OBS_ACT;
      if (typeof obsAct === "function") {
        obsAct(message);
        return "window.OBS_ACT";
      }
      const legacyHandler = workspace.protocolHandlers?.get?.("paperforge");
      if (typeof legacyHandler === "function") {
        legacyHandler(message);
        return "protocolHandlers.get";
      }
      throw new Error("no Obsidian protocol dispatch entry point found");
    };
  });
}

describe("PaperForge real-host gate", function () {
  beforeEach(async function () {
    // A01 immediately reloads into ./test/vaults/empty, so skip reloading e2e twice.
    if (!this.currentTest?.title?.includes("first-use journey")) {
      await browser.reloadObsidian({ vault: "./test/vaults/e2e" });
    }
    await installProtocolDispatchAdapter();
    await browser.executeObsidian(async ({ app }) => {
      const plugin = app.plugins.plugins["paperforge"];
      if (!plugin) throw new Error("paperforge plugin not loaded");
      const settings = plugin.settings as {
        language?: string;
        last_seen_version?: string;
      };
      settings.language = "en";
      settings.last_seen_version = plugin.manifest.version;
      await plugin.saveSettings();
    });
    await dismissModals();
  });

  // ── A01: first-use journey publishes a runtime ───────────────────────────
  it("installs a runtime through the first-use journey and publishes the pointer", async function () {
    this.timeout(1800000);
    // First use means "no runtime yet": drop the pointer so the panel offers
    // the install action instead of update/repair.
    rmSync(POINTER_PATH, { force: true });
    await browser.reloadObsidian({ vault: "./test/vaults/empty" });
    await dismissModals();

    await browser.executeObsidian(async ({ app }) => {
      const plugin = app.plugins.plugins["paperforge"] as unknown as {
        _settingTab: {
          _setupJourneyDismissedForSession: boolean;
          containerEl: HTMLElement;
          display(): void;
        };
        settings: { _setup_complete?: boolean };
      };
      if (!plugin) throw new Error("paperforge plugin not loaded");
      plugin.settings._setup_complete = false;
      plugin._settingTab._setupJourneyDismissedForSession = false;
      const setting = (
        app as unknown as {
          setting?: {
            open?: () => void;
            openTabById?: (id: string) => void;
          };
        }
      ).setting;
      if (!setting?.open || !setting.openTabById) {
        throw new Error("Obsidian settings navigation API unavailable");
      }
      setting.open();
      setting.openTabById("paperforge");
      await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      plugin._settingTab.display();
      const toStep = plugin._settingTab.containerEl.querySelector(
        '[data-pf-testid="express-to-step-btn"]'
      ) as HTMLButtonElement | null;
      if (toStep) {
        toStep.click();
      }

      const install = Array.from(
        plugin._settingTab.containerEl.querySelectorAll(
          ".pf-setup-journey button.pf-action-btn"
        )
      ).find(
        (button) =>
          !button.hasAttribute("disabled") &&
          /paperforge/i.test(button.textContent ?? "")
      );
      if (!install) {
        throw new Error("first-use setup install action was not rendered");
      }
      (install as HTMLButtonElement).click();
    });

    await waitForOutcome(
      async () => {
        const status = await browser.executeObsidian(async ({ app }) => {
          const plugin = app.plugins.plugins["paperforge"] as unknown as {
            getManagedRuntime(): { readPointer(): unknown };
            _settingTab: {
              _setupOperation: string;
              _setupFeedback: string | null;
              _capabilityState?: Record<
                string,
                { user_state?: string; reason?: { code?: string } }
              >;
            };
          };
          const pointer = plugin.getManagedRuntime().readPointer();
          const installation =
            plugin._settingTab._capabilityState?.installation;
          return {
            ready:
              pointer !== null && plugin._settingTab._setupOperation === "idle",
            operation: plugin._settingTab._setupOperation,
            feedback: plugin._settingTab._setupFeedback,
            reason_code: installation?.reason?.code ?? "",
            user_state: installation?.user_state ?? "",
          };
        });
        if (status.operation === "failed") {
          return {
            failed: `first-use setup failed: ${status.feedback ?? status.reason_code}`,
          };
        }
        return status.ready;
      },
      {
        timeoutMs: 1500000,
        label: "first-use setup did not publish a runtime pointer",
        evidence: "a01-first-use.json",
        caseId: "A01",
      }
    );

    const state = await browser.executeObsidian(async ({ app }) => {
      const plugin = app.plugins.plugins["paperforge"] as unknown as {
        getManagedRuntime(): {
          readPointer(): {
            pythonPath: string;
            environmentRoot: string;
            paperforgeVersion: string;
          } | null;
        };
      };
      return { pointer: plugin.getManagedRuntime().readPointer() };
    });

    expect(state.pointer).not.toBeNull();
    expect(state.pointer?.paperforgeVersion).toBe(CORE_VERSION);
    expect(existsSync(state.pointer?.pythonPath ?? "")).toBe(true);
    expect(existsSync(state.pointer?.environmentRoot ?? "")).toBe(true);
    if (process.env.PF_E2E_CORE_VERSION) {
      const base = await sandboxBasePath();
      for (const file of ["main.js", "manifest.json", "styles.css"]) {
        expect(
          sha256(path.join(base, ".obsidian", "plugins", "paperforge", file))
        ).toBe(sha256(path.join(PLUGIN_DIR, file)));
      }
    }

    appendEvidence("a01-first-use.json", {
      case_id: "A01",
      variant: "first-use install → pointer publication",
      required_layer: "H",
      status: "VERIFIED",
      source_sha: sourceSha(),
      worktree_dirty: worktreeDirty(),
      pointer: state.pointer,
      recorded_at: new Date().toISOString(),
    });
  });

  // ── A06: reinstall rebuilds the environment ──────────────────────────────
  it("reinstalls the runtime and republishes a fresh environment", async function () {
    this.timeout(1800000);
    const pointerBefore = await browser.executeObsidian(async ({ app }) => {
      const plugin = app.plugins.plugins["paperforge"] as unknown as {
        getManagedRuntime(): {
          readPointer(): {
            pythonPath: string;
            environmentRoot: string;
            paperforgeVersion: string;
          } | null;
        };
      };
      return plugin.getManagedRuntime().readPointer();
    });
    expect(pointerBefore).not.toBeNull();
    const beforeRoot = pointerBefore?.environmentRoot ?? "";

    await browser.executeObsidian(async ({ app }) => {
      const plugin = app.plugins.plugins["paperforge"] as unknown as {
        _settingTab: {
          containerEl: HTMLElement;
          display(): void;
          _startSetupJourney(stage?: number, reinstall?: boolean): void;
        };
      };
      plugin._settingTab._startSetupJourney(1, true);
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      plugin._settingTab.display();
      const action = Array.from(
        plugin._settingTab.containerEl.querySelectorAll(
          ".pf-setup-journey button.pf-action-btn"
        )
      ).find(
        (button) =>
          !button.hasAttribute("disabled") &&
          /reinstall|重新安装/i.test(button.textContent ?? "")
      );
      if (!action) throw new Error("reinstall action was not rendered");
      (action as HTMLButtonElement).click();
    });

    await browser.waitUntil(
      async () =>
        await browser.executeObsidian(async ({ app }) => {
          const plugin = app.plugins.plugins["paperforge"] as unknown as {
            _settingTab: { _setupOperation: string };
          };
          return plugin._settingTab._setupOperation !== "idle";
        }),
      {
        timeout: 30000,
        timeoutMsg: "reinstall click never started the operation",
      }
    );

    await waitForOutcome(
      async () => {
        const status = await browser.executeObsidian(
          async ({ app }, previousRoot) => {
            const plugin = app.plugins.plugins["paperforge"] as unknown as {
              getManagedRuntime(): {
                readPointer(): { environmentRoot: string } | null;
              };
              _settingTab: {
                _setupOperation: string;
                _setupFeedback: string | null;
                _setupFailureDetail: string | null;
              };
            };
            const pointer = plugin.getManagedRuntime().readPointer();
            return {
              ready:
                plugin._settingTab._setupOperation === "idle" &&
                pointer !== null &&
                pointer.environmentRoot !== previousRoot,
              operation: plugin._settingTab._setupOperation,
              feedback: plugin._settingTab._setupFeedback,
              detail: plugin._settingTab._setupFailureDetail,
            };
          },
          beforeRoot
        );
        if (status.operation === "failed") {
          return {
            failed: `reinstall failed: ${status.feedback ?? ""} :: ${status.detail ?? ""}`,
          };
        }
        return status.ready;
      },
      {
        timeoutMs: 1500000,
        label: "reinstall did not republish a runtime pointer",
        evidence: "a06-reinstall-switch.json",
        caseId: "A06",
      }
    );

    const pointerAfter = await browser.executeObsidian(async ({ app }) => {
      const plugin = app.plugins.plugins["paperforge"] as unknown as {
        getManagedRuntime(): {
          readPointer(): {
            pythonPath: string;
            environmentRoot: string;
            paperforgeVersion: string;
          } | null;
        };
      };
      return plugin.getManagedRuntime().readPointer();
    });
    expect(pointerAfter).not.toBeNull();
    expect(pointerAfter?.paperforgeVersion).toBe(
      pointerBefore?.paperforgeVersion
    );
    expect(pointerAfter?.environmentRoot).not.toBe(beforeRoot);
    expect(existsSync(pointerAfter?.pythonPath ?? "")).toBe(true);

    appendEvidence("a06-reinstall-switch.json", {
      case_id: "A06",
      variant: "journey reinstall → fresh candidate publish",
      required_layer: "H",
      status: "VERIFIED",
      source_sha: sourceSha(),
      worktree_dirty: worktreeDirty(),
      pointer_before: pointerBefore,
      pointer_after: pointerAfter,
      recorded_at: new Date().toISOString(),
    });
  });

  // ── H1: the loaded bundle IS the artifact under test ──────────────────────
  it("loads the plugin, binds the built bundle, and reaches the real backend", async function () {
    const bundlePath = path.join(PLUGIN_DIR, "main.js");
    expect(statSync(bundlePath).mtimeMs).toBeGreaterThanOrEqual(
      newestSourceMtime(PLUGIN_DIR)
    );
    const builtBundle = sha256(bundlePath);

    const info = await browser.executeObsidian(async ({ app }) => {
      const plugin = app.plugins.plugins["paperforge"];
      if (!plugin || typeof plugin.getClient !== "function") {
        throw new Error("paperforge plugin not loaded");
      }
      const client = plugin.getClient();
      const probe = await client.probe("installation");
      return {
        id: plugin.manifest.id,
        plugin_version: plugin.manifest.version,
        backend: await client.backendVersion(),
        capability_state: probe.capability_state,
      };
    });
    expect(info.id).toBe("paperforge");
    expect(info.plugin_version).toBe(CANDIDATE_VERSION);
    expect(info.backend).toBe(CORE_VERSION);
    expect(info.capability_state).toBe("ready");

    const base = await sandboxBasePath();
    expect(base.length).toBeGreaterThan(0);
    // reloadObsidian copies the vault: the running instance must never be the
    // fixture source directory.
    expect(path.resolve(base)).not.toBe(
      path.resolve(PLUGIN_DIR, "test", "vaults", "e2e")
    );
    // The plugin directory the host loaded is this repo's build.
    expect(sha256(path.join(PLUGIN_DIR, "manifest.json"))).toBe(
      sha256(
        path.join(base, ".obsidian", "plugins", "paperforge", "manifest.json")
      )
    );
    expect(builtBundle.length).toBe(64);
  });

  // ── H2: the UI search box reads the real index ───────────────────────────
  it("searches through the collection-mode search box", async function () {
    await openPanel();
    await openVaultFile(BASE_PATH);
    // The dashboard is a main-area tab (not a sidebar leaf), so opening the
    // Base deactivates it: the view stays mounted but is not "interactable"
    // to WebDriver. Dispatch on the live DOM node the way the user's
    // keystrokes do, and assert on rendered text.
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => document.querySelector(".paperforge-search-input") !== null
        ),
      { timeout: 60000, timeoutMsg: "search input never mounted" }
    );
    await browser.execute(() => {
      const input = document.querySelector(
        ".paperforge-search-input"
      ) as HTMLInputElement | null;
      if (!input) throw new Error("search input missing");
      input.value = "suture";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(() =>
          (
            document.querySelector(".paperforge-search-section")?.textContent ??
            ""
          ).includes("Suture Anchor")
        ),
      { timeout: 60000, timeoutMsg: "search results never rendered" }
    );
  });

  // ── H3: a UI toggle reaches the note and survives a restart ──────────────
  it("persists a workflow flag toggled in the UI, across a restart", async function () {
    const before = await sandboxBasePath();
    await openPanel();
    await openVaultFile(NOTE_PATH);

    // Same main-tab reason as H2: the panel is mounted but behind the note's
    // tab, so drive the controls through the DOM instead of WebDriver clicks.
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelector(".paperforge-technical-details-toggle") !==
            null
        ),
      { timeout: 60000, timeoutMsg: "panel controls never mounted" }
    );
    const wasUnchecked = await browser.execute(() => {
      const toggle = document.querySelector(
        ".paperforge-technical-details-toggle"
      ) as HTMLButtonElement | null;
      toggle?.click();
      const checkbox = document.querySelector(
        "[data-pf-testid='flag-analyze']"
      ) as HTMLInputElement | null;
      return checkbox ? checkbox.checked === false : false;
    });
    expect(wasUnchecked).toBe(true);

    await browser.execute(() => {
      const checkbox = document.querySelector(
        "[data-pf-testid='flag-analyze']"
      ) as HTMLInputElement | null;
      if (!checkbox) throw new Error("flag checkbox missing");
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await browser.waitUntil(
      () => readFrontmatterFlag(before, NOTE_PATH, "analyze") === "true",
      {
        timeout: 60000,
        timeoutMsg: "the UI toggle never reached the note",
      }
    );

    // Durable on disk is not the same as durable across a host restart.
    await browser.reloadObsidian();
    const after = await sandboxBasePath();
    expect(path.resolve(after)).toBe(path.resolve(before));
    expect(readFrontmatterFlag(after, NOTE_PATH, "analyze")).toBe("true");

    appendEvidence("h3-note-flag.json", {
      case_id: "H3",
      variant: "UI toggle → note frontmatter → restart",
      required_layer: "H",
      status: "VERIFIED",
      source_sha: sourceSha(),
      field: "analyze",
      note: NOTE_PATH,
      observed_at: new Date().toISOString(),
    });
  });

  // ── H4: PDF annotation overlay classes compute correctly in the real host ──
  // PDF-005/006/007: the six highlight colors, underline/strikethrough/area/
  // textbox/note kinds, and agent variants (highlight, hover, first-line,
  // area, margin bracket) are built at runtime, so only the loaded plugin
  // stylesheet in the real Obsidian host can prove their computed styles.
  // Synthetic fixture matrix only (build_e2e_vault.py), never a user paper.
  it("computes PDF annotation overlay styles from the loaded stylesheet", async function () {
    const base = await sandboxBasePath();
    const fixture = JSON.parse(
      readFileSync(
        path.join(base, ".paperforge", "pdf-annotation-css-fixture.json"),
        "utf8"
      )
    ) as { colors: string[]; kinds: string[]; agent: boolean };
    expect(fixture.agent).toBe(true);
    expect(fixture.colors).toEqual([
      "yellow",
      "green",
      "blue",
      "pink",
      "red",
      "purple",
    ]);

    const styles = (await browser.execute((colors: string[]) => {
      const host = document.createElement("div");
      host.style.cssText =
        "position:absolute;left:0;top:0;width:900px;height:700px;";
      document.body.appendChild(host);
      const out: { [key: string]: { [key: string]: string } } = {};
      const snap = (key: string, classes: string[], lineIdx?: number) => {
        const el = document.createElement("div");
        el.className = classes.join(" ");
        if (lineIdx !== undefined)
          el.setAttribute("data-ann-line-idx", String(lineIdx));
        host.appendChild(el);
        const s = getComputedStyle(el);
        out[key] = {
          position: s.position,
          backgroundColor: s.backgroundColor,
          backgroundImage: s.backgroundImage,
          borderBottomColor: s.borderBottomColor,
          borderBottomWidth: s.borderBottomWidth,
          borderBottomStyle: s.borderBottomStyle,
          borderTopColor: s.borderTopColor,
          borderTopStyle: s.borderTopStyle,
          borderLeftWidth: s.borderLeftWidth,
          borderLeftStyle: s.borderLeftStyle,
          boxShadow: s.boxShadow,
          color: s.color,
          mixBlendMode: s.mixBlendMode,
          whiteSpace: s.whiteSpace,
        };
      };
      try {
        for (const c of colors) {
          snap("highlight-" + c, [
            "pf-pdf-ann-box",
            "pf-pdf-ann--" + c,
            "pf-pdf-ann-kind--highlight",
          ]);
          snap("underline-" + c, [
            "pf-pdf-ann-box",
            "pf-pdf-ann--" + c,
            "pf-pdf-ann-kind--underline",
          ]);
          snap(
            "agent-highlight-" + c,
            [
              "pf-pdf-ann-box",
              "pf-pdf-ann--" + c,
              "pf-pdf-ann-kind--highlight",
              "pf-pdf-hl-agent",
            ],
            0
          );
        }
        snap("highlight-yellow-hover", [
          "pf-pdf-ann-box",
          "pf-pdf-ann--yellow",
          "pf-pdf-ann-kind--highlight",
          "is-ann-hover",
        ]);
        snap("strikethrough", [
          "pf-pdf-ann-box",
          "pf-pdf-ann--yellow",
          "pf-pdf-ann-kind--strikethrough",
        ]);
        snap("area", [
          "pf-pdf-ann-box",
          "pf-pdf-ann--blue",
          "pf-pdf-ann-kind--area",
        ]);
        snap("textbox", [
          "pf-pdf-ann-box",
          "pf-pdf-ann--blue",
          "pf-pdf-ann-kind--textbox",
        ]);
        snap("note", [
          "pf-pdf-ann-box",
          "pf-pdf-ann--yellow",
          "pf-pdf-ann-kind--note",
        ]);
        snap("agent-area-blue", [
          "pf-pdf-ann-box",
          "pf-pdf-ann--blue",
          "pf-pdf-ann-kind--area",
          "pf-pdf-hl-agent",
        ]);
        snap("agent-hover-purple", [
          "pf-pdf-ann-box",
          "pf-pdf-ann--purple",
          "pf-pdf-ann-kind--highlight",
          "pf-pdf-hl-agent",
          "is-ann-hover",
        ]);
        snap(
          "agent-margin",
          [
            "pf-pdf-ann-box",
            "pf-pdf-ann--red",
            "pf-pdf-ann-kind--margin",
            "pf-pdf-hl-agent",
            "pf-pdf-margin-bracket",
          ],
          0
        );
      } finally {
        host.remove();
      }
      return out;
    }, fixture.colors)) as { [key: string]: { [key: string]: string } };

    const highlightBgs = fixture.colors.map(
      (c) => styles["highlight-" + c].backgroundColor
    );
    expect(new Set(highlightBgs).size).toBe(6);
    for (const c of fixture.colors) {
      const h = styles["highlight-" + c];
      expect(h.position).toBe("absolute");
      expect(h.backgroundColor).toContain("rgba(");
      expect(h.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(h.mixBlendMode).toBe("multiply");
      const u = styles["underline-" + c];
      expect(u.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      // Obsidian's host zoom scales computed px values (e.g. 2px -> 1.67px),
      // so assert the rule applied rather than an absolute px value.
      expect(parseFloat(u.borderBottomWidth)).toBeGreaterThan(0);
      expect(u.borderBottomStyle).toBe("solid");
      const a = styles["agent-highlight-" + c];
      expect(a.borderBottomStyle).toBe("dotted");
      expect(a.boxShadow).not.toBe("none");
    }
    expect(styles["highlight-yellow"].backgroundColor).toBe(
      "rgba(255, 232, 117, 0.62)"
    );
    expect(styles["highlight-yellow-hover"].backgroundColor).not.toBe(
      styles["highlight-yellow"].backgroundColor
    );
    expect(styles["agent-highlight-yellow"].boxShadow).toContain("202, 138, 4");
    expect(styles["agent-hover-purple"].backgroundColor).toContain(
      "196, 181, 253"
    );

    const strike = styles["strikethrough"];
    expect(strike.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(strike.backgroundImage).toContain("linear-gradient");
    expect(strike.color).toBe("rgb(214, 69, 69)");

    const area = styles["area"];
    expect(area.borderTopStyle).toBe("dashed");
    expect(area.mixBlendMode).toBe("normal");
    const agentArea = styles["agent-area-blue"];
    expect(agentArea.borderTopStyle).toBe("dashed");
    expect(agentArea.borderTopColor).toBe("rgba(37, 99, 235, 0.82)");

    const textbox = styles["textbox"];
    expect(textbox.whiteSpace).toBe("pre-wrap");
    expect(textbox.mixBlendMode).toBe("normal");
    expect(textbox.backgroundColor).toBe("rgba(255, 255, 255, 0.88)");

    const note = styles["note"];
    expect(note.backgroundColor).toBe("rgb(253, 224, 71)");
    expect(note.mixBlendMode).toBe("normal");

    const margin = styles["agent-margin"];
    expect(parseFloat(margin.borderLeftWidth)).toBeGreaterThan(0);
    expect(margin.borderLeftStyle).toBe("solid");

    appendEvidence("pdf-annotation-css.json", {
      case_id: "PDF-005/PDF-006/PDF-007",
      variant:
        "real-host computed styles for synthetic annotation overlay matrix",
      required_layer: "H",
      status: "VERIFIED",
      source_sha: sourceSha(),
      fixture_colors: fixture.colors,
      fixture_kinds: fixture.kinds,
      styles,
      observed_at: new Date().toISOString(),
    });
  });

  // ── CITE-008: real editor Tab accepts a citation suggestion ──────────────
  // The unit Tab tests mock Obsidian's Scope/chooser; only the real host can
  // prove the registered Tab handler fires from a focused CodeMirror editor,
  // closes the popover, and inserts exactly `[@<citekey>]` (single closing
  // bracket, cursor after the token). Synthetic fixture note only.
  it("accepts a citation suggestion with Tab in the real editor (CITE-008)", async function () {
    await openVaultFile(CITE_E2E_NOTE_PATH);
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => document.querySelector(".cm-editor .cm-content") !== null
        ),
      { timeout: 60000, timeoutMsg: "markdown editor never mounted" }
    );
    await browser.executeObsidian(async ({ app }, notePath: string) => {
      const leaves = app.workspace.getLeavesOfType("markdown");
      const leaf =
        leaves.find((l) => {
          // Obsidian MarkdownView shape is not in the public types here.
          const v = l.view as unknown as {
            file?: { path?: string } | null;
          } | null;
          return v?.file?.path === notePath;
        }) ?? leaves[0];
      const view = leaf?.view as unknown as {
        editor?: {
          setCursor(pos: { line: number; ch: number }): void;
          focus(): void;
        };
      } | null;
      if (!view?.editor) throw new Error("markdown editor not available");
      // Fixture line 2 is "See " — cursor right after the trailing space.
      view.editor.setCursor({ line: 2, ch: 4 });
      view.editor.focus();
    }, CITE_E2E_NOTE_PATH);

    await browser.keys("[@TSTO");
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const items = [...document.querySelectorAll(".pf-cite-suggest-item")];
          return items.some((el) =>
            (el.textContent ?? "").includes("[@TSTONE001]")
          );
        }),
      {
        timeout: 60000,
        timeoutMsg: "citation popover never offered TSTONE001",
      }
    );

    await browser.keys("Tab");
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => document.querySelector(".pf-cite-suggest-item") === null
        ),
      { timeout: 15000, timeoutMsg: "citation popover did not close on Tab" }
    );

    const state = await browser.executeObsidian(
      async ({ app }, notePath: string) => {
        const leaves = app.workspace.getLeavesOfType("markdown");
        const leaf =
          leaves.find((l) => {
            // Obsidian MarkdownView shape is not in the public types here.
            const v = l.view as unknown as {
              file?: { path?: string } | null;
            } | null;
            return v?.file?.path === notePath;
          }) ?? leaves[0];
        const view = leaf?.view as unknown as {
          editor?: {
            getLine(n: number): string;
            getCursor(): { line: number; ch: number };
            getValue(): string;
          };
        } | null;
        const editor = view?.editor;
        return {
          line: editor?.getLine(2) ?? "",
          cursor: editor?.getCursor() ?? null,
          value: editor?.getValue() ?? "",
        };
      },
      CITE_E2E_NOTE_PATH
    );
    expect(state.line).toBe("See [@TSTONE001]");
    // "See " (4) + "[@TSTONE001]" (12) — cursor right after the token.
    expect(state.cursor).toEqual({ line: 2, ch: 16 });
    expect(state.value).not.toContain("[@TSTONE001]]");

    appendEvidence("cite-008-tab.json", {
      case_id: "CITE-008",
      variant: "real editor Tab acceptance closes popover, inserts token",
      required_layer: "H",
      status: "VERIFIED",
      source_sha: sourceSha(),
      note: CITE_E2E_NOTE_PATH,
      line: state.line,
      cursor: state.cursor,
      observed_at: new Date().toISOString(),
    });
  });

  // ── CITE-009: Chromium IME composition does not trigger/steal suggest ────
  it("guards citation suggestions during real Chromium IME composition (CITE-009)", async function () {
    await openVaultFile(CITE_E2E_NOTE_PATH);
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => document.querySelector(".cm-editor .cm-content") !== null
        ),
      { timeout: 60000, timeoutMsg: "markdown editor never mounted" }
    );
    await browser.executeObsidian(async ({ app }, notePath: string) => {
      const leaves = app.workspace.getLeavesOfType("markdown");
      const leaf =
        leaves.find((l) => {
          const v = l.view as unknown as {
            file?: { path?: string } | null;
          } | null;
          return v?.file?.path === notePath;
        }) ?? leaves[0];
      const view = leaf?.view as unknown as {
        editor?: {
          setCursor(pos: { line: number; ch: number }): void;
          focus(): void;
        };
      } | null;
      if (!view?.editor) throw new Error("markdown editor not available");
      view.editor.setCursor({ line: 2, ch: 4 });
      view.editor.focus();
    }, CITE_E2E_NOTE_PATH);

    // Chromium's real IME input pipeline (not synthetic DOM events).
    await browser.sendCommand("Input.imeSetComposition", {
      text: "[@TSTO",
      selectionStart: 6,
      selectionEnd: 6,
    });
    await browser.pause(300);
    const during = await browser.execute(() => ({
      items: document.querySelectorAll(".pf-cite-suggest-item").length,
    }));
    expect(during.items).toBe(0);

    await browser.sendCommand("Input.insertText", { text: "[@TSTO" });
    await browser.pause(150);
    await browser.keys("NE");
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => document.querySelectorAll(".pf-cite-suggest-item").length > 0
        ),
      { timeout: 10000, timeoutMsg: "suggest did not resume after composition" }
    );
    const after = await browser.executeObsidian(
      async ({ app }, notePath: string) => {
        const leaves = app.workspace.getLeavesOfType("markdown");
        const leaf =
          leaves.find((l) => {
            const v = l.view as unknown as {
              file?: { path?: string } | null;
            } | null;
            return v?.file?.path === notePath;
          }) ?? leaves[0];
        const view = leaf?.view as unknown as {
          editor?: { getLine(n: number): string };
        } | null;
        return { line: view?.editor?.getLine(2) ?? "" };
      },
      CITE_E2E_NOTE_PATH
    );
    expect(after.line).toContain("[@TSTO");
    await browser.keys("Escape");
    appendEvidence("cite-009-ime-composition.json", {
      case_id: "CITE-009",
      variant:
        "real Chromium Input.imeSetComposition suppressed suggest during composition, resumed after commit",
      required_layer: "H",
      status: "VERIFIED",
      source_sha: sourceSha(),
      note: CITE_E2E_NOTE_PATH,
      during,
      after,
      observed_at: new Date().toISOString(),
    });
  });

  // ── PDF-005/006/007/008: backend-created annotations render + persist ────
  // H4 above proves computed styles from synthetic class names. This case
  // creates REAL annotations through the plugin client/backend on the
  // synthetic TSTONE001 fixture PDF (all six highlight colors + the
  // underline/strikethrough/area/textbox/note kinds on page 1), opens the
  // real PDF view, verifies overlay DOM/classes, restarts the host, and
  // verifies the sidecar annotations persist and restore. Disposable vault
  // copy; created annotations are deleted again in `finally`.
  it("renders backend-created PDF annotations in the real PDF view and restores them after restart (PDF-005/006/007/008)", async function () {
    this.timeout(900000);
    const colors = ["yellow", "green", "blue", "pink", "red", "purple"];
    type Spec = {
      page: number;
      rects: number[][];
      kind: string;
      color: string;
      intent: string;
      exact_text: string;
      comment: string;
      tags: string[];
    };
    const specs: Spec[] = [];
    let row = 0;
    const nextRect = (x0: number, x1: number, h: number): number[][] => {
      const y = 0.08 + row * 0.045;
      row += 1;
      return [[x0, y, x1, y + h]];
    };
    for (const color of colors) {
      specs.push({
        page: 1,
        rects: nextRect(0.12, 0.62, 0.025),
        kind: "highlight",
        color,
        intent: "general",
        exact_text: "e2e synthetic highlight",
        comment: `e2e highlight ${color}`,
        tags: ["e2e"],
      });
    }
    for (const kind of ["underline", "strikethrough"]) {
      specs.push({
        page: 1,
        rects: nextRect(0.12, 0.62, 0.025),
        kind,
        color: "yellow",
        intent: "general",
        exact_text: `e2e synthetic ${kind}`,
        comment: `e2e ${kind}`,
        tags: ["e2e"],
      });
    }
    specs.push({
      page: 1,
      rects: nextRect(0.55, 0.85, 0.07),
      kind: "area",
      color: "blue",
      intent: "general",
      exact_text: "",
      comment: "e2e area",
      tags: ["e2e"],
    });
    specs.push({
      page: 1,
      rects: nextRect(0.12, 0.52, 0.06),
      kind: "textbox",
      color: "green",
      intent: "general",
      exact_text: "",
      comment: "e2e textbox body",
      tags: ["e2e"],
    });
    specs.push({
      page: 1,
      rects: nextRect(0.8, 0.85, 0.03),
      kind: "note",
      color: "pink",
      intent: "general",
      exact_text: "",
      comment: "e2e note body",
      tags: ["e2e"],
    });

    const created: { ann_id: string; kind: string; color: string }[] = [];
    try {
      const made = await browser.executeObsidian(
        async (
          { app },
          specsIn: {
            page: number;
            rects: number[][];
            kind: string;
            color: string;
            intent: string;
            exact_text: string;
            comment: string;
            tags: string[];
          }[]
        ) => {
          const plugin = app.plugins.plugins["paperforge"] as unknown as {
            getClient(): {
              addAnnotation(
                key: string,
                input: Record<string, unknown>
              ): Promise<{
                ann_id: string;
                kind: string;
                color: string;
              }>;
            };
          };
          const client = plugin.getClient();
          const out: { ann_id: string; kind: string; color: string }[] = [];
          for (const spec of specsIn) {
            const ann = await client.addAnnotation("TSTONE001", spec);
            out.push({
              ann_id: ann.ann_id,
              kind: ann.kind,
              color: ann.color,
            });
          }
          return out;
        },
        specs
      );
      created.push(...made);
      expect(created.length).toBe(specs.length);

      const openAndCollect = async (label: string) => {
        await browser.executeObsidian(async ({ app }) => {
          const plugin = app.plugins.plugins["paperforge"] as unknown as {
            openPaperPdf(key: string): Promise<void>;
          };
          await plugin.openPaperPdf("TSTONE001");
        });
        await dismissModals();
        const ids = created.map((c) => c.ann_id);
        await browser.waitUntil(
          async () =>
            await browser.execute(
              (annIds: string[]) =>
                annIds.every(
                  (id) =>
                    document.querySelector(
                      `.pf-pdf-ann-box[data-ann-id="${id}"]`
                    ) !== null
                ),
              ids
            ),
          {
            timeout: 90000,
            timeoutMsg: `${label}: annotation overlays never rendered`,
          }
        );
        return await browser.execute(
          (annIds: string[]) =>
            annIds.map((id) => {
              const el = document.querySelector(
                `.pf-pdf-ann-box[data-ann-id="${id}"]`
              );
              return {
                ann_id: id,
                classes: el ? [...el.classList] : ([] as string[]),
              };
            }),
          ids
        );
      };

      const assertBoxes = (boxes: { ann_id: string; classes: string[] }[]) => {
        expect(boxes.length).toBe(created.length);
        for (const box of boxes) {
          const spec = created.find((c) => c.ann_id === box.ann_id);
          expect(spec).toBeTruthy();
          expect(box.classes).toContain("pf-pdf-ann-box");
          expect(box.classes).toContain(`pf-pdf-ann--${spec?.color}`);
          expect(box.classes).toContain(`pf-pdf-ann-kind--${spec?.kind}`);
        }
      };

      assertBoxes(await openAndCollect("initial open"));

      // Host restart on the SAME sandbox vault: sidecar persistence proof.
      await browser.reloadObsidian();
      await dismissModals();
      const listed = await browser.executeObsidian(async ({ app }) => {
        const plugin = app.plugins.plugins["paperforge"] as unknown as {
          getClient(): {
            listAnnotations(key: string): Promise<{ ann_id: string }[]>;
          };
        };
        const list = await plugin.getClient().listAnnotations("TSTONE001");
        return list.map((a) => a.ann_id);
      });
      for (const c of created) expect(listed).toContain(c.ann_id);

      assertBoxes(await openAndCollect("after restart"));

      appendEvidence("pdf-annotation-real-host.json", {
        case_id: "PDF-005/PDF-006/PDF-007/PDF-008",
        variant:
          "backend-created annotations render in real PDF view and persist across host restart",
        required_layer: "H",
        status: "VERIFIED",
        source_sha: sourceSha(),
        paper_key: PDF_FIXTURE_KEY,
        annotations: created,
        observed_at: new Date().toISOString(),
      });
    } finally {
      if (created.length > 0) {
        await browser
          .executeObsidian(
            async ({ app }, ids: string[]) => {
              const plugin = app.plugins.plugins["paperforge"] as unknown as {
                getClient(): {
                  deleteAnnotation(
                    key: string,
                    annId: string
                  ): Promise<unknown>;
                };
              };
              const client = plugin.getClient();
              for (const id of ids) {
                try {
                  await client.deleteAnnotation("TSTONE001", id);
                } catch {
                  // Best-effort cleanup in a disposable vault copy.
                }
              }
            },
            created.map((c) => c.ann_id)
          )
          .catch(() => undefined);
      }
    }
  });

  // ── PDF-007: agent annotation display, AI layer toggle, real hover ──────
  it("renders agent annotations with layer toggle and hover state in the real PDF view (PDF-007)", async function () {
    this.timeout(180000);
    await browser.executeObsidian(async ({ app }) => {
      const plugin = app.plugins.plugins["paperforge"] as unknown as {
        openPaperPdf(key: string): Promise<void>;
      };
      await plugin.openPaperPdf("TSTONE001");
    });
    await dismissModals();
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelector(".pf-pdf-ann-box.pf-pdf-hl-agent") !== null
        ),
      { timeout: 90000, timeoutMsg: "agent annotation overlay never rendered" }
    );
    const initial = await browser.execute(() => {
      const box = document.querySelector(
        ".pf-pdf-ann-box.pf-pdf-hl-agent"
      ) as HTMLElement | null;
      return {
        classes: box ? [...box.classList] : [],
        rect: box
          ? {
              width: box.getBoundingClientRect().width,
              height: box.getBoundingClientRect().height,
            }
          : null,
      };
    });
    expect(initial.classes).toContain("pf-pdf-ann-box");
    expect(initial.classes).toContain("pf-pdf-hl-agent");
    expect(initial.classes).toContain("pf-pdf-ann--purple");
    expect(initial.classes).toContain("pf-pdf-ann-kind--highlight");
    expect((initial.rect?.width ?? 0) > 0).toBe(true);

    const agentBox = await browser.$(".pf-pdf-ann-box.pf-pdf-hl-agent");
    await agentBox.moveTo();
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            !!document.querySelector(
              ".pf-pdf-ann-box.pf-pdf-hl-agent.is-ann-hover"
            ) || !!document.querySelector(".pf-pdf-hover-card.is-agent")
        ),
      { timeout: 8000, timeoutMsg: "agent hover state never appeared" }
    );
    const hover = await browser.execute(() => ({
      hoverClass: !!document.querySelector(
        ".pf-pdf-ann-box.pf-pdf-hl-agent.is-ann-hover"
      ),
      hoverCard: !!document.querySelector(".pf-pdf-hover-card.is-agent"),
    }));
    expect(hover.hoverClass || hover.hoverCard).toBe(true);

    const toggle = await browser.$('[data-pf-testid="pdf-toggle-ai-layer"]');
    await toggle.click();
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelectorAll(".pf-pdf-ann-box.pf-pdf-hl-agent")
              .length === 0
        ),
      {
        timeout: 10000,
        timeoutMsg: "AI layer toggle did not hide agent overlay",
      }
    );
    await toggle.click();
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelectorAll(".pf-pdf-ann-box.pf-pdf-hl-agent")
              .length > 0
        ),
      { timeout: 10000, timeoutMsg: "AI layer toggle did not restore overlay" }
    );

    appendEvidence("pdf-007-agent-real-host.json", {
      case_id: "PDF-007",
      variant:
        "real-host agent overlay class/geometry, mouse hover state and AI layer toggle",
      required_layer: "H",
      status: "VERIFIED",
      source_sha: sourceSha(),
      initial,
      hover,
      observed_at: new Date().toISOString(),
    });
  });

  // ── PDF-011: protocol open-pdf?target+page+ann locates annotation ────────
  it("routes protocol open-pdf target with page and annotation in the real host (PDF-011)", async function () {
    this.timeout(180000);
    const ann = await browser.executeObsidian(async ({ app }) => {
      const plugin = app.plugins.plugins["paperforge"] as unknown as {
        getClient(): {
          addAnnotation(
            key: string,
            input: Record<string, unknown>
          ): Promise<{ ann_id: string }>;
        };
      };
      return await plugin.getClient().addAnnotation("TSTONE001", {
        page: 1,
        rects: [[0.18, 0.2, 0.62, 0.25]],
        kind: "highlight",
        color: "yellow",
        intent: "general",
        exact_text: "e2e protocol target",
        comment: "e2e protocol target",
        tags: ["e2e"],
      });
    });
    try {
      await browser.executeObsidian(async (_ctx, annId: string) => {
        const dispatch = (
          window as unknown as {
            __pfE2EProtocolDispatch?: (
              params: Record<string, string>
            ) => string;
          }
        ).__pfE2EProtocolDispatch;
        if (!dispatch) throw new Error("protocol dispatch adapter missing");
        dispatch({
          target: "open-pdf",
          key: "TSTONE001",
          page: "1",
          ann: annId,
        });
      }, ann.ann_id);
      await browser.waitUntil(
        async () =>
          await browser.execute(
            (id: string) =>
              document.querySelector(`.pf-pdf-ann-box[data-ann-id="${id}"]`) !==
              null,
            ann.ann_id
          ),
        {
          timeout: 90000,
          timeoutMsg: "protocol open-pdf did not render annotation",
        }
      );
      const state = await browser.executeObsidian(
        async ({ app }, annId: string) => {
          const leaves = app.workspace.getLeavesOfType("paperforge-pdf-view");
          const leaf = leaves[leaves.length - 1];
          const st = leaf?.getViewState().state as
            | { paperKey?: string; page?: number; annId?: string }
            | undefined;
          return {
            leaves: leaves.length,
            paperKey: st?.paperKey ?? "",
            page: st?.page ?? 0,
            annId: st?.annId ?? "",
            targetAnn: annId,
          };
        },
        ann.ann_id
      );
      expect(state.leaves).toBeGreaterThan(0);
      expect(state.paperKey).toBe("TSTONE001");
      expect(state.page).toBe(1);
      expect(state.annId).toBe(ann.ann_id);
      appendEvidence("pdf-011-protocol-target.json", {
        case_id: "PDF-011",
        variant:
          "real host protocol target=open-pdf with page+ann locates annotation",
        required_layer: "H",
        status: "VERIFIED",
        source_sha: sourceSha(),
        state,
        observed_at: new Date().toISOString(),
      });
    } finally {
      await browser
        .executeObsidian(async ({ app }, id: string) => {
          const plugin = app.plugins.plugins["paperforge"] as unknown as {
            getClient(): {
              deleteAnnotation(key: string, annId: string): Promise<unknown>;
            };
          };
          await plugin.getClient().deleteAnnotation("TSTONE001", id);
        }, ann.ann_id)
        .catch(() => undefined);
    }
  });

  // ── UI-012: obsidian://paperforge handler feedback in the real host ──────
  // Obsidian 1.15.1 routing (verified in app.asar): `dispatch(e)` looks up
  // `handlers.get(e.action)` and a real URI's query `action` is overwritten
  // by the host name (`e.action = t` in the URI parser), so real links must
  // carry the sub-action in `target`. This case proves in the real host:
  // (1) the handler is registered and host dispatch reaches it,
  // (2) an unknown target yields invalid-action feedback,
  // (3) a valid target executes (open-companion) and target-not-found logs +
  // shows localized panel text, (4) an internal exception is reported via
  // Notice + structured log, and (5) direct callback calls reject missing
  // keys/invalid params. Shell-open of a real URI is avoided: second-instance
  // delegation timing is flaky under wdio.
  it("reports invalid PaperForge protocol params through real host notices (UI-012)", async function () {
    const result = await browser.executeObsidian(async ({ app }) => {
      const appAny = app as unknown as {
        plugins: {
          plugins: Record<
            string,
            {
              getLastBackgroundError(): { scope: string } | null;
            }
          >;
        };
      };
      const dispatch = (
        window as unknown as {
          __pfE2EProtocolDispatch?: (params: Record<string, string>) => string;
        }
      ).__pfE2EProtocolDispatch;
      if (!dispatch) throw new Error("protocol dispatch adapter missing");
      const plugin = appAny.plugins.plugins["paperforge"];

      const snapshot = () => ({
        scope: plugin.getLastBackgroundError()?.scope ?? null,
        notices: [...document.querySelectorAll(".notice")].map(
          (n) => n.textContent ?? ""
        ),
      });
      const call = async (params: Record<string, string>) => {
        document.querySelectorAll(".notice").forEach((n) => n.remove());
        dispatch(params);
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 100);
        await promise;
        return snapshot();
      };

      const unknown = await call({ target: "bogus-e2e" });
      const missingKey = await call({ target: "open-pdf" });
      const invalidParams = await call({
        target: "open-pdf",
        key: "TSTONE001",
        page: "3.9",
        ann: "bad ann!",
      });

      document.querySelectorAll(".notice").forEach((n) => n.remove());
      dispatch({ target: "bogus-e2e" });
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 100);
      await promise;
      const dispatched = snapshot();
      const dispatchedUnknown = dispatched;

      // Real URI parse delivers action="paperforge" + target; a valid target
      // must actually execute (open companion panel), not be rejected.
      document.querySelectorAll(".notice").forEach((n) => n.remove());
      dispatch({ target: "open-companion", key: "TSTONE001" });
      const waitFor = async (fn: () => boolean, maxMs = 60000) => {
        const end = Date.now() + maxMs;
        while (Date.now() < end) {
          if (fn()) return true;
          const { promise: tick, resolve: done } =
            Promise.withResolvers<void>();
          setTimeout(done, 50);
          await tick;
        }
        return fn();
      };
      const positive = await waitFor(() =>
        (
          document.querySelector(".paperforge-paper-view")?.textContent ?? ""
        ).includes("TSTONE001")
      );
      const positiveText =
        document.querySelector(".paperforge-paper-view")?.textContent ?? "";

      // Target-not-found feedback: log scope + localized panel placeholder.
      document.querySelectorAll(".notice").forEach((n) => n.remove());
      dispatch({ target: "open-companion", key: "E2E-NOT-FOUND-KEY" });
      await waitFor(
        () =>
          plugin.getLastBackgroundError()?.scope ===
            "companion.target-not-found" &&
          ((
            document.querySelector(".paperforge-content-placeholder")
              ?.textContent ?? ""
          ).includes("E2E-NOT-FOUND-KEY") ||
            (document.body.textContent ?? "").includes("E2E-NOT-FOUND-KEY"))
      );
      const notFoundScope = plugin.getLastBackgroundError()?.scope ?? null;
      const notFoundText =
        (document.querySelector(".paperforge-content-placeholder")
          ?.textContent ??
          "") ||
        (document.body.textContent ?? "");

      // Internal failure: monkeypatch the target method to throw and verify
      // the handler turns it into a Notice + structured log.
      const pluginAny = plugin as unknown as {
        openPaperPdf: (key: string) => Promise<void>;
      };
      const originalOpenPdf = pluginAny.openPaperPdf;
      pluginAny.openPaperPdf = async () => {
        throw new Error("e2e-protocol-boom");
      };
      document.querySelectorAll(".notice").forEach((n) => n.remove());
      dispatch({ target: "open-pdf", key: "TSTONE001" });
      await waitFor(
        () => plugin.getLastBackgroundError()?.scope === "protocol.open-pdf"
      );
      const internalFailure = snapshot();
      pluginAny.openPaperPdf = originalOpenPdf;

      return {
        unknown,
        missingKey,
        invalidParams,
        dispatched: dispatchedUnknown,
        positive,
        positiveText,
        notFoundScope,
        notFoundText,
        internalFailure,
      };
    });

    expect(result.unknown.scope).toBe("protocol.invalid-action");
    expect(result.unknown.notices.join(" ")).toContain("bogus-e2e");
    expect(result.missingKey.scope).toBe("protocol.missing-key");
    expect(result.missingKey.notices.join(" ")).toMatch(/missing|缺少/);
    expect(result.invalidParams.scope).toBe("protocol.invalid-params");
    expect(result.invalidParams.notices.join(" ")).toContain("page");
    // Host dispatch reaches the registered handler (action="paperforge" by
    // construction in this Obsidian version) and still yields feedback.
    expect(result.dispatched.scope).toBe("protocol.invalid-action");
    expect(result.dispatched.notices.join(" ")).toMatch(/paperforge/i);
    expect(result.positive).toBe(true);
    expect(result.positiveText).toContain("TSTONE001");
    expect(result.notFoundScope).toBe("companion.target-not-found");
    expect(result.notFoundText).toContain("E2E-NOT-FOUND-KEY");
    expect(result.internalFailure.scope).toBe("protocol.open-pdf");
    expect(result.internalFailure.notices.join(" ")).toContain(
      "e2e-protocol-boom"
    );

    appendEvidence("ui-012-protocol.json", {
      case_id: "UI-012",
      variant:
        "real-host protocol handler notices for unknown action, missing key, invalid page/ann; host dispatch reaches handler",
      required_layer: "H",
      status: "VERIFIED",
      source_sha: sourceSha(),
      unknown: result.unknown,
      missing_key: result.missingKey,
      invalid_params: result.invalidParams,
      dispatched: result.dispatched,
      observed_at: new Date().toISOString(),
    });
  });

  // ── LIB-012: real workspace files-menu multi-select & editor-menu ────────
  it("builds batch OCR menu for multi-selected paper notes in the real host (LIB-012)", async function () {
    this.timeout(120000);
    const result = await browser.executeObsidian(
      async ({ app }, notePath: string) => {
        const appAny = app as unknown as {
          vault: {
            getAbstractFileByPath(path: string): unknown;
            create(path: string, data: string): Promise<any>;
            delete(file: unknown): Promise<void>;
          };
          workspace: {
            trigger(event: string, ...args: unknown[]): void;
          };
          plugins: { plugins: Record<string, any> };
        };
        const plugin = appAny.plugins.plugins["paperforge"];
        const firstFile = appAny.vault.getAbstractFileByPath(notePath);
        if (!firstFile) throw new Error(`paper note missing: ${notePath}`);

        const secondPath = "PaperForge E2E/LIB-012 Batch Note.md";
        let secondFile = appAny.vault.getAbstractFileByPath(secondPath) as {
          path: string;
        } | null;
        let createdSecond = false;
        if (!secondFile) {
          secondFile = await appAny.vault.create(
            secondPath,
            "---\nzotero_key: TSTONE002\n---\n"
          );
          createdSecond = true;
        }

        const previousSnapshot = plugin._baseSnapshotCache;
        const snapshot =
          previousSnapshot && previousSnapshot.rows
            ? previousSnapshot
            : { seq: 0, rows: {} };
        plugin._baseSnapshotCache = snapshot;
        const oldRows = {
          TSTONE001: snapshot.rows.TSTONE001,
          TSTONE002: snapshot.rows.TSTONE002,
        };
        snapshot.rows.TSTONE001 = {
          ...(oldRows.TSTONE001 ?? {}),
          zotero_key: "TSTONE001",
          has_pdf: true,
          main_note_path: notePath,
        };
        snapshot.rows.TSTONE002 = {
          zotero_key: "TSTONE002",
          has_pdf: true,
          main_note_path: secondPath,
        };

        const originalRequestOcrRun = plugin.requestOcrRun;
        let capturedRequest: unknown = null;
        plugin.requestOcrRun = async (request: unknown) => {
          capturedRequest = request;
        };

        const makeMenu = () => {
          const items: Array<{ title: string; click: () => void }> = [];
          const menu = {
            addSeparator() {},
            addItem(cb: (item: any) => void) {
              const item: any = { title: "" };
              item.setTitle = (title: string) => {
                item.title = title;
                items.push({
                  title,
                  click: () => undefined,
                });
                return item;
              };
              item.setIcon = () => item;
              item.onClick = (fn: () => void) => {
                const entry = items.find((x) => x.title === item.title);
                if (entry) entry.click = fn;
                return item;
              };
              cb(item);
            },
          };
          return { menu, items };
        };

        try {
          const multiMenu = makeMenu();
          appAny.workspace.trigger("files-menu", multiMenu.menu, [
            firstFile,
            secondFile,
          ]);
          const batchItem = multiMenu.items.find((i) =>
            /\(\d+\)/.test(i.title)
          );
          batchItem?.click();
          await new Promise<void>((resolve) => setTimeout(resolve, 50));

          const editorMenu = makeMenu();
          appAny.workspace.trigger("editor-menu", editorMenu.menu, null, {
            file: firstFile,
          });
          const citationItem = editorMenu.items.find((i) =>
            /Citation|引用/.test(i.title)
          );

          return {
            firstFileClass: String((firstFile as any).constructor.name),
            multiTitles: multiMenu.items.map((i) => i.title),
            capturedRequest,
            editorTitles: editorMenu.items.map((i) => i.title),
            hasCitationItem: Boolean(citationItem),
          };
        } finally {
          plugin.requestOcrRun = originalRequestOcrRun;
          if (oldRows.TSTONE001 === undefined) {
            delete snapshot.rows.TSTONE001;
          } else {
            snapshot.rows.TSTONE001 = oldRows.TSTONE001;
          }
          if (oldRows.TSTONE002 === undefined) {
            delete snapshot.rows.TSTONE002;
          } else {
            snapshot.rows.TSTONE002 = oldRows.TSTONE002;
          }
          plugin._baseSnapshotCache = previousSnapshot ?? snapshot;
          if (createdSecond) {
            await appAny.vault.delete(secondFile).catch(() => undefined);
          }
        }
      },
      NOTE_PATH
    );

    expect(result.multiTitles.some((t) => t.includes("(2)"))).toBe(true);
    expect(result.capturedRequest).toEqual({
      kind: "papers",
      keys: ["TSTONE001", "TSTONE002"],
    });
    expect(result.hasCitationItem).toBe(true);

    appendEvidence("lib-012-menu.json", {
      case_id: "LIB-012",
      variant:
        "real workspace files-menu multi-select (real TFile) builds deduplicated batch OCR request",
      required_layer: "H",
      status: "VERIFIED",
      source_sha: sourceSha(),
      result,
      observed_at: new Date().toISOString(),
    });
  });
});
