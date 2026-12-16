/**
 * Issue #78 — Library, OCR, and Memory module detail end-to-end tests.
 *
 * Uses JSDOM + Vitest mocks. Instantiates PaperForgeSettingTab, calls production
 * render functions, clicks production buttons. NO standalone DOM lookalikes.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { JSDOM } from "jsdom";

// ── Hoisted mutable state ──
const {
  noticeCalls,
  spawnedProcesses,
  execFileCalls,
  modalOpens,
  runtimePointer,
} = vi.hoisted(() => {
  const modalOpens: Array<{
    kind: string;
    title: string;
    effectLabel: string;
    onConfirm?: () => void;
    draft: unknown;
  }> = [];
  const noticeCalls: string[] = [];
  const spawnedProcesses: Array<{
    args: string[];
    onData?: (data: unknown) => void;
    onStderr?: (data: unknown) => void;
    onError?: (err: Error) => void;
    onClose?: (code: number | null) => void;
  }> = [];
  const execFileCalls: Array<{
    args: string[];
    cb?: (err: Error | null, stdout: string, stderr: string) => void;
  }> = [];
  const runtimePointer: { value: Record<string, string> | null } = {
    value: null,
  };
  return {
    noticeCalls,
    spawnedProcesses,
    execFileCalls,
    modalOpens,
    runtimePointer,
  };
});

// ── Mocks ──
vi.mock("../src/release-notes.json", () => ({ default: { versions: [] } }));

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
      open() {
        const self = this as Record<string, unknown>;
        const kind = this.constructor.name;
        const cfg = self["_config"];
        const title =
          cfg && typeof cfg === "object"
            ? String(Reflect.get(cfg, "title") ?? "")
            : "";
        const effectLabel =
          cfg && typeof cfg === "object"
            ? String(Reflect.get(cfg, "effectLabel") ?? "")
            : "";
        const cfgDraft =
          cfg && typeof cfg === "object"
            ? Reflect.get(cfg, "_draft")
            : undefined;
        const draft = cfgDraft ?? self["_draft"] ?? null;
        const rawOnConfirm = self["_onConfirm"];
        const onConfirm =
          typeof rawOnConfirm === "function"
            ? (rawOnConfirm as () => void)
            : undefined;
        modalOpens.push({ kind, title, effectLabel, onConfirm, draft });
      }
      close() {}
    },
    Notice: class {
      constructor(msg: string, timeout?: number) {
        noticeCalls.push({ msg, timeout });
      }
    },
    setTooltip: () => {},
    Platform: {},
  };
});

// Mock node built-ins used by settings.ts
vi.mock("fs", () => ({
  default: {},
  existsSync: (path: string) => path === "/usr/bin/python3",
  readFileSync: () => "{}",
  writeFileSync: () => {},
  readdirSync: () => [],
  statSync: () => ({}),
  accessSync: () => {},
  constants: { X_OK: 1 },
}));
vi.mock("path", () => ({
  default: {},
  join: (...args: string[]) => args.join("/"),
  dirname: (p: string) => p.split("/").slice(0, -1).join("/"),
  resolve: (...args: string[]) => args.join("/"),
}));
vi.mock("os", () => ({
  default: {},
  homedir: () => "/home/user",
  platform: () => "win32",
}));
vi.mock("child_process", () => {
  const mod = {
    execFile: (
      _path: string,
      args: string[],
      _opts: Record<string, unknown>,
      cb?: (err: Error | null, stdout: string, stderr: string) => void
    ) => {
      execFileCalls.push({ args: [...args], cb });
      // Defer callback so tests can inspect state before terminal cleanup.
      // #161/R: probe all must resolve with a valid ProbeAll payload so the
      // refresh chain (invalidateAll -> probeAll -> per-module envelopes)
      // completes instead of rejecting on "{}".
      if (cb) {
        const isProbeAll = args.includes("probe") && args.includes("all");
        // probe all emits a BARE envelope (module "all", top-level modules)
        const stdout = isProbeAll
          ? JSON.stringify({
              schema_version: 2,
              module: "all",
              updated_at: "2026-01-01T00:00:00Z",
              modules: {},
            })
          : "{}";
        setTimeout(() => cb(null, stdout, ""), 0);
      }
    },
    execFileSync: () => "Python 3.11.0",
    exec: () => {},
    spawn: (_path: string, args: string[], opts: Record<string, unknown>) => {
      const self = {
        args: [...args],
        path: _path,
        env: (opts?.env ?? {}) as Record<string, string | undefined>,
        stdout: {
          on: (_ev: string, cb: (data: unknown) => void) => {
            self.onData = cb;
          },
        },
        stderr: {
          on: (_ev: string, cb: (data: unknown) => void) => {
            self.onStderr = cb;
          },
        },
        stdin: { write: (_s: string) => true, end: () => {} },
        kill: (_sig: string) => {},
        onData: undefined as ((data: unknown) => void) | undefined,
        onStderr: undefined as ((data: unknown) => void) | undefined,
        onError: undefined as ((err: Error) => void) | undefined,
        onClose: undefined as ((code: number | null) => void) | undefined,
      };
      spawnedProcesses.push(self);
      return {
        args: [...args],
        stdout: {
          on: (_ev: string, cb: (data: unknown) => void) => {
            self.onData = cb;
          },
        },
        stderr: {
          on: (_ev: string, cb: (data: unknown) => void) => {
            self.onStderr = cb;
          },
        },
        stdin: { write: (_s: string) => true, end: () => {} },
        kill: (_sig: string) => {},
        on: (ev: string, cb: (arg: unknown) => void) => {
          if (ev === "error") self.onError = cb as (err: Error) => void;
          if (ev === "close")
            self.onClose = cb as (code: number | null) => void;
        },
        once: (ev: string, cb: (arg: unknown) => void) => {
          if (ev === "error") self.onError = cb as (err: Error) => void;
          if (ev === "close")
            self.onClose = cb as (code: number | null) => void;
        },
      };
    },
  };
  return { ...mod, default: mod };
});

vi.mock("../src/services/python-bridge", () => ({
  scanBbtUnderProfiles: () => [],
  scanBbtDirectChildren: () => [],
  runSubprocess: () => {},
}));

vi.mock("../src/services/managed-runtime", () => ({
  readRuntimePointer: () => runtimePointer.value,
  resolveRuntimeCommand: (pointer: { pythonPath?: string } | null) =>
    pointer?.pythonPath ? { command: pointer.pythonPath, args: [] } : null,
}));

vi.mock("../src/utils/disclosure", () => ({
  getDisclosureState: () => false,
  toggleDisclosureState: () => {},
}));

vi.mock("../src/services/progress-parser", () => ({
  processProgressChunk: (chunk: string, _buffer: string) => {
    const events: Array<{
      event: string;
      current?: number;
      total?: number;
      item_id?: string;
    }> = [];
    for (const line of chunk.split("\n")) {
      const m = line.match(/"event":"(start|progress|result)"/);
      if (m) {
        const current = Number(line.match(/"current":(\d+)/)?.[1] ?? 0);
        const total = Number(line.match(/"total":(\d+)/)?.[1] ?? 0);
        events.push({ event: m[1], current, total });
      }
    }
    return { events, buffer: "" };
  },
}));

import { createUnknownEnvelope, ProbeEnvelope } from "../src/constants";
import { PaperForgeSettingTab } from "../src/settings";
import { setLanguage, t } from "../src/i18n";
import { MockTransport } from "./client/mock-transport";
import { PaperForgeClient } from "../src/client/paperforge-client";
import { join } from "node:path";
import {
  isConfigHydrated,
  resolveVaultPaths,
  setPathConfigSource,
} from "../src/services/runtime-paths";

// ── Helpers ──
function fakeApp() {
  return {
    vault: { adapter: { basePath: "/vault" }, getConfig: () => "en" },
    workspace: {
      getLeavesOfType: () => [],
      onLayoutReady: (cb: () => void) => cb?.(),
    },
  };
}

function fakePlugin(overrides: Record<string, unknown> = {}) {
  const plugin: any = {
    manifest: { version: "1.0.0" },
    _tab: null as any,
    settings: {} as Record<string, unknown>,
    saveSettings: vi.fn(),
    loadSettings: vi.fn(),
    readPaperforgeJson: () => ({}),
    _ocrProcess: null as unknown,
    _ocrProgress: null as {
      current: number;
      total: number;
      key: string;
    } | null,
    _ocrBuffer: "",
    _ocrWasStopped: false,
    _embedProcess: null as unknown,
    _embedProgress: { current: 0, total: 0, key: "" },
    _embedBuffer: "",
    _autoSyncRunning: false,
    _lastSyncTime: "",
    ...overrides,
    getClient: () => ({
      probe: vi.fn().mockImplementation((mod: string, opts?: any) => {
        execFileCalls.push({
          args: [
            "-m",
            "paperforge",
            "probe",
            mod,
            "--json",
            ...(opts?.expectedVersion
              ? ["--expected-version", opts.expectedVersion]
              : []),
            ...(opts?.lastOperationExitCode != null
              ? [
                  "--last-operation-exit-code",
                  String(opts.lastOperationExitCode),
                ]
              : []),
          ],
        });
        return Promise.resolve(createUnknownEnvelope(mod));
      }),
      setup: vi.fn().mockImplementation((args: any, streamOpts?: any) => {
        spawnedProcesses.push({
          path: streamOpts?.pythonExe || "C:/managed/runtime/python.exe",
          args: [
            "-m",
            "paperforge",
            "setup",
            ...(args?.modular ? ["--modular"] : []),
            "--json",
          ],
          onClose: (code: number) => {},
        });
        return {
          outcome: Promise.resolve({ ok: true, exitCode: 0 }),
          stop: vi.fn(),
          events: [],
        };
      }),
      isOperationActive: vi.fn().mockReturnValue(false),
      cancelActiveOperation: vi.fn(),
      runtimeHealth: vi.fn(async () => ({})),
      memoryRestoreBackup: vi.fn(async () => ({})),
      authSetSecret: vi.fn(async () => true),
      // Real reconcile wire (#222): data + a top-level next_actions list. The
      // previous mock invented a `deficits[].paper_keys` field that reconcile
      // never emits, so nothing here could catch the consumer reading it.
      reconcile: vi.fn().mockResolvedValue({
        ok: true,
        command: "reconcile",
        version: "1.5.15",
        data: { scope: "all", per_paper: {}, global: {}, diagnostics: [] },
        next_actions: [],
      }),
      describeAction: vi
        .fn()
        .mockResolvedValue({ action_id: "test", confirmation: "none" }),
      runAction: vi.fn().mockImplementation((req: any, streamOpts?: any) => {
        const actionId = req?.action_id;
        const args = [
          "-m",
          "paperforge",
          "--vault",
          "/vault",
          ...(actionId === "embed.build"
            ? ["embed", "build", "--force"]
            : actionId === "embed.resume"
              ? ["embed", "build", "--resume"]
              : ["memory", "build"]),
        ];
        execFileCalls.push({ args });
        let stderrBuf = "";
        let resolveOutcome: (res: any) => void;
        const outcomePromise = new Promise<any>((res) => {
          resolveOutcome = res;
        });
        const process = {
          args,
          onData: (data: unknown) => {
            if (typeof data === "string") {
              try {
                const ev = JSON.parse(data);
                streamOpts?.onEvent?.(ev);
              } catch {}
            }
          },
          onStderr: (data: unknown) => {
            stderrBuf += String(data);
          },
          onClose: (code: number) => {
            if (code === 0) {
              resolveOutcome({ ok: true, payload: {} });
            } else {
              noticeCalls.push({
                msg: `Vector index build failed: ${stderrBuf.trim() || "process failed"}`,
                timeout: 8000,
              } as any);
              plugin._tab?._refreshAllReadModels?.();
              resolveOutcome({
                ok: false,
                exitCode: code,
                payload: {
                  availability_reason: stderrBuf.trim() || "process failed",
                },
              });
            }
          },
        };
        spawnedProcesses.push(process);
        setTimeout(() => {
          if (stderrBuf) {
            resolveOutcome({
              ok: false,
              exitCode: 1,
              payload: { availability_reason: stderrBuf.trim() },
            });
          } else {
            resolveOutcome({ ok: true, payload: {} });
          }
        }, 50);
        return outcomePromise;
      }),
      // Ticket 07 Stage 2 step 2: read models + config mutations moved
      // onto the shared client; the refresh chain needs the new seams.
      invalidateCache: vi.fn(),
      probeAll: vi.fn().mockResolvedValue({ modules: {} }),
      memoryStatus: vi.fn().mockResolvedValue({}),
      embedStatus: vi.fn().mockResolvedValue({}),
      credentialAvailable: vi.fn().mockResolvedValue(false),
      configSet: vi.fn().mockResolvedValue({}),
    }),
  };
  return plugin;
}

/** Install a per-test shared client on the settings tab (bypasses the
 * fakePlugin default getClient mock). Ticket 07 step 3: OCR dispatch and
 * Stop are client-owned. */
function installOcrClient(
  tab: any,
  impl: {
    isOperationActive?: () => boolean;
    activeOperationId?: string | null;
    describeAction?: any;
    runAction?: any;
  } = {}
) {
  const client = {
    activeOperationId: impl.activeOperationId ?? null,
    isOperationActive: vi.fn(impl.isOperationActive ?? (() => false)),
    cancelActiveOperation: vi.fn(),
    invalidateCache: vi.fn(),
    probe: vi.fn(async () => createUnknownEnvelope("ocr")),
    probeAll: vi.fn(async () => ({ modules: {} })),
  };
  client.describeAction =
    impl.describeAction ??
    vi.fn(async () => ({
      action_id: "ocr.run",
      availability: "available",
      execution_mode: "stream",
      confirmation: "none",
    }));
  client.runAction =
    impl.runAction ??
    vi.fn(async () => ({
      ok: true,
      payload: { status: "done" },
      exitCode: 0,
    }));
  client.embedMigrate = vi.fn(async () => ({}));
  client.launchRuntimeInstaller = vi.fn(() => ({ ok: true, python: "py" }));
  client.memoryRestoreBackup = vi.fn(async () => ({}));
  client.runtimeHealth = vi.fn(async () => ({}));
  client.authSetSecret = vi.fn(async () => true);
  (tab as any)._client = client;
  return client;
}

function makeTab(data: Record<string, unknown> = {}) {
  const plugin = fakePlugin(data);
  const tab = new PaperForgeSettingTab(fakeApp() as any, plugin);
  plugin._tab = tab;
  (tab as any)._resolveRuntimeCommand = () => ({
    path: "/usr/bin/python3",
    args: [],
  });
  (tab as any)._capabilityState = data.capabilityState || {};
  (tab as any)._selectedDetailModule = "";
  (tab as any)._probing = new Set<string>();
  // Override display() to avoid triggering full render chain in tests
  (tab as any).display = () => {};
  return tab;
}

let dom: JSDOM;

// ── Obsidian DOM polyfills ──
function polyfillObsidianDom(doc: Document) {
  // Polyfill JSDOM's own HTMLElement, not the global one
  const Win = doc.defaultView;
  if (!Win) return;
  const HTMLEl = (Win as any).HTMLElement;
  if (!HTMLEl) return;
  const ht = HTMLEl.prototype;
  const origCreate = doc.createElement.bind(doc);

  if (!ht.createEl) {
    ht.createEl = function (
      tag: string,
      opts?: {
        cls?: string;
        text?: string;
        attr?: Record<string, string>;
        title?: string;
      },
      cb?: (el: HTMLElement) => void
    ) {
      const el = origCreate(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text) el.textContent = opts.text;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) {
          el.setAttribute(k, v);
        }
      }
      if (opts?.title) el.title = opts.title;
      this.appendChild(el);
      if (cb) cb(el);
      return el;
    };
    ht.createDiv = function (
      opts?: { cls?: string; text?: string; attr?: Record<string, string> },
      cb?: (el: HTMLElement) => void
    ) {
      return (this as any).createEl("div", opts, cb);
    };
    ht.createSpan = function (
      opts?: { cls?: string; text?: string; attr?: Record<string, string> },
      cb?: (el: HTMLElement) => void
    ) {
      return (this as any).createEl("span", opts, cb);
    };
    ht.empty = function () {
      while (this.firstChild) this.removeChild(this.firstChild);
    };
    ht.setText = function (text: string) {
      this.textContent = text;
    };
    ht.setAttr = function (name: string, value: string) {
      this.setAttribute(name, value);
    };
    ht.addClass = function (name: string) {
      this.classList.add(name);
    };
    ht.appendText = function (text: string) {
      this.appendChild(doc.createTextNode(text));
    };
  }
}

beforeEach(() => {
  setPathConfigSource(null);
  dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  polyfillObsidianDom(dom.window.document);
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  (globalThis as any).confirm = () => true;

  noticeCalls.length = 0;
  spawnedProcesses.length = 0;
  execFileCalls.length = 0;
  runtimePointer.value = null;
  setLanguage(fakeApp() as any);
});

afterEach(() => {
  dom.window.close();
});

it("keeps the upgrade action across redraws between installation and library probes", async () => {
  runtimePointer.value = {
    pythonPath: "C:/managed/runtime/python.exe",
    environmentRoot: "C:/managed/runtime",
    paperforgeVersion: "1.0.0",
  };
  const tab = makeTab({
    settings: { _setup_complete: true },
    getUpgradePlanCache: () => ({
      provenance: { needs_upgrade: true },
      manifest_state: { heavy_cutover_pending: true },
    }),
  });
  tab.display = PaperForgeSettingTab.prototype.display;
  const storage = new Map<string, unknown>();
  Object.assign(tab.app, {
    loadLocalStorage: (key: string) => structuredClone(storage.get(key)),
    saveLocalStorage: (key: string, value: unknown) =>
      storage.set(key, structuredClone(value)),
  });
  const ready = (module: ProbeEnvelope["module"]) => ({
    ...createUnknownEnvelope(module),
    capability_state: "ready",
    user_state: "ready",
    reason: { code: `${module}.ready`, text: "Ready" },
    updated_at: new Date().toISOString(),
  });
  const pending = Promise.withResolvers<void>();
  const probeAll = vi.fn(async () => {
    await pending.promise;
    return {
      modules: {
        library: ready("library"),
        ocr: ready("ocr"),
        memory: ready("memory"),
        maintenance: ready("maintenance"),
        help: ready("help"),
      },
    };
  });
  Object.assign(tab.getClient(), {
    probe: async () => ready("installation"),
    probeAll,
  });
  const decision = () =>
    tab.containerEl
      .querySelector("[data-pf-decision]")
      ?.getAttribute("data-pf-decision");

  tab.display();
  expect(decision()).toBe("checking");
  await Promise.resolve(); // Installation finished; the aggregate is still pending.
  tab.refreshIfOpen();
  expect(decision()).toBe("legacy_vault_upgrade");
  pending.resolve();
  await vi.waitFor(() =>
    expect(storage.get("paperforge:capability-state")).toMatchObject({
      installation: { user_state: "ready" },
      library: { user_state: "ready" },
    })
  );
  expect(decision()).toBe("legacy_vault_upgrade");
  expect(probeAll).toHaveBeenCalledOnce();
});

it("keeps the versioned installation verdict when a legacy aggregate reports ready", async () => {
  const tab = makeTab();
  const ready = {
    ...createUnknownEnvelope("installation"),
    user_state: "ready",
    capability_state: "ready",
    severity: "ok",
    reason: { code: "installation.ready", text: "Ready" },
  };
  const mismatch = {
    ...ready,
    user_state: "action_required",
    capability_state: "needs_action",
    severity: "warning",
    reason: { code: "installation.version_mismatch", text: "Update required" },
  };
  const library = createUnknownEnvelope("library");
  const client = {
    invalidateCache: vi.fn(),
    probeAll: vi
      .fn()
      .mockResolvedValue({ modules: { installation: ready, library } }),
    probe: vi.fn().mockResolvedValue(mismatch),
  };
  (tab as any)._client = client;
  (tab as any)._refreshAllReadModels();
  await vi.waitFor(() =>
    expect((tab as any)._capabilityState.installation?.reason.code).toBe(
      "installation.version_mismatch"
    )
  );
  expect(client.probe).toHaveBeenCalledWith("installation", {
    expectedVersion: "1.0.0",
  });
  expect((tab as any)._capabilityState.library).toEqual(library);
});

it.each(["rejected", "malformed"])(
  "fails closed when the versioned installation probe is %s",
  async (mode) => {
    const tab = makeTab();
    const ready = {
      ...createUnknownEnvelope("installation"),
      user_state: "ready",
      capability_state: "ready",
      severity: "ok",
      reason: { code: "installation.ready", text: "Ready" },
    };
    (tab as any)._capabilityState = { installation: ready };
    (tab as any)._client = {
      invalidateCache: vi.fn(),
      probeAll: vi.fn().mockResolvedValue({ modules: { installation: ready } }),
      probe:
        mode === "rejected"
          ? vi.fn().mockRejectedValue(new Error("unavailable"))
          : vi.fn().mockResolvedValue({}),
    };
    (tab as any)._refreshAllReadModels();
    await vi.waitFor(() =>
      expect((tab as any)._capabilityState.installation?.reason.code).toBe(
        "installation.invalid_response"
      )
    );
  }
);
it("re-renders after probeAll rejects so Hero settles out of checking", async () => {
  const tab = makeTab();
  (tab as any)._isOpen = true;
  let rejectAll!: (err: Error) => void;
  const probeAllDeferred = new Promise((_, reject) => {
    rejectAll = reject;
  });
  const displaySpy = vi.spyOn(tab, "display");
  (tab as any)._client = {
    invalidateCache: vi.fn(),
    probe: vi.fn().mockRejectedValue(new Error("missing-python")),
    probeAll: vi.fn().mockReturnValue(probeAllDeferred),
  };

  (tab as any)._refreshAllReadModels();
  await vi.waitFor(() =>
    expect((tab as any)._capabilityState.installation?.reason.code).toBe(
      "installation.invalid_response"
    )
  );
  // While probeAll is still pending, other modules remain in _probing ("checking").
  expect((tab as any)._probing.size).toBeGreaterThan(0);
  const callsBeforeProbeAllReject = displaySpy.mock.calls.length;

  rejectAll(new Error("probeAll failed"));
  await vi.waitFor(() => expect((tab as any)._probing.size).toBe(0));
  expect(displaySpy.mock.calls.length).toBeGreaterThan(
    callsBeforeProbeAllReject
  );
});
it("offers Setup instead of spawning probes when no runtime is published", () => {
  const tab = makeTab();
  const client = {
    invalidateCache: vi.fn(),
    probeAll: vi.fn().mockResolvedValue({ modules: {} }),
    probe: vi.fn().mockResolvedValue(createUnknownEnvelope("installation")),
  };
  (tab as any)._client = client;
  // No published runtime: nothing can be probed, and the plugin must not spawn.
  (tab as any)._resolveRuntimeCommand = () => null;

  (tab as any)._refreshAllReadModels();

  expect(client.probeAll).not.toHaveBeenCalled();
  expect(client.probe).not.toHaveBeenCalled();
  expect((tab as any)._capabilityState.installation).toMatchObject({
    reason: { code: "installation.no_python" },
    action: {
      primary: {
        action_id: "installation.install_runtime",
        verb: "install",
      },
    },
    user_state: "setup_required",
    user_visible_failure: true,
  });
});
it("does not spawn an individual module probe when the published interpreter is missing", () => {
  const tab = makeTab();
  const client = {
    probe: vi.fn().mockResolvedValue(createUnknownEnvelope("ocr")),
  };
  (tab as any)._client = client;
  // No published runtime at all: the plugin must not probe a module.
  (tab as any)._resolveRuntimeCommand = () => null;

  (tab as any)._probeModule("ocr");

  expect(client.probe).not.toHaveBeenCalled();
  // A module cannot be probed before Foundation publishes a usable runtime:
  // the envelope names that prerequisite instead of a bogus detection failure.
  const env = (tab as any)._capabilityState.ocr;
  expect(env?.reason.code).toBe("installation.required");
  expect(env?.user_state).toBe("setup_required");
  expect(env?.action?.primary?.action_id).toBe("installation.install_runtime");
});

// ════════════════════════════════ 1. Library Detail ════════════════════
describe("Library module detail (Issue #78)", () => {
  it("renders envelope shell with heading, no duplicate CTA", () => {
    const tab = makeTab();
    const el = dom.window.document.createElement("div");
    (tab as any)._renderLibraryDetail(el);
    expect(el.querySelector(".pf-module-detail-heading")).not.toBeNull();
    expect(el.querySelector(".mod-cta")).toBeNull();
  });

  it("renders reason, timestamp, TTL, notices, diagnostics", () => {
    const env = {
      ...createUnknownEnvelope("library"),
      capability_state: "needs_action",
      severity: "warning",
      reason: { code: "library.index_stale", text: "Index is stale" },
      updated_at: "2026-01-15T12:00:00Z",
      ttl_seconds: 300,
      notices: [{ level: "warning", message: "Test notice" }],
      action: {
        primary: {
          action_id: "library.sync",
          verb: "sync",
          label: "Sync",
          command: "paperforge sync",
          availability: "available",
          safety_class: "safe",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: false,
          confirmation_prompt: null,
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    const tab = makeTab({ capabilityState: { library: env } });
    const el = dom.window.document.createElement("div");
    (tab as any)._renderLibraryDetail(el);
    expect(el.textContent).toContain("stale");
    expect(el.textContent).toContain("300s");
    expect(el.textContent).toContain("Test notice");
    expect(el.querySelector(".pf-module-diagnostics")).not.toBeNull();
  });

  it("primary action click overlays envelope running", () => {
    const tab = makeTab();
    const syncTransport = new MockTransport();
    syncTransport.executeHandler = () =>
      JSON.stringify({ ok: true, data: { papers_synced: 1 } });
    (tab as unknown as { _client: PaperForgeClient | null })._client =
      new PaperForgeClient({ transport: syncTransport });
    (tab as any)._capabilityState = {
      library: {
        ...createUnknownEnvelope("library"),
        capability_state: "needs_action",
        severity: "warning",
        reason: { code: "library.index_stale", text: "stale" },
        action: {
          primary: {
            action_id: "library.sync",
            verb: "sync",
            label: "Sync",
            command: "paperforge sync",
            availability: "available",
            safety_class: "safe",
            preservation_facts: [],
            replacement_facts: [],
            interruptible: true,
            confirmation_required: false,
            confirmation_prompt: null,
            scope: "module",
            scope_count: 1,
          },
        },
      },
    };
    const el = dom.window.document.createElement("div");
    (tab as any)._renderLibraryDetail(el);
    (
      el.querySelector(".pf-module-summary .pf-action-btn") as HTMLButtonElement
    )?.click();
    const envelopes = (tab as any)._capabilityState as any;
    expect(envelopes?.library?.activity_state).toBe("running");
    expect(envelopes?.library?.activity_label).toContain("Syncing");
  });
});

// ════════════════════════════════ 2. OCR Detail ════════════════════════
describe("OCR module detail (Issue #78)", () => {
  const runningEnvelope = {
    ...createUnknownEnvelope("ocr"),
    capability_state: "needs_action",
    activity_state: "running",
    severity: "warning",
    reason: { code: "ocr.pending", text: "Pending" },
  } as any;

  it("renders stop only while the shared client owns the active operation", () => {
    const stop = vi.fn();
    const tab = makeTab({
      _ocrProgress: { current: 3, total: 10, key: "TEST" },
    });
    installOcrClient(tab, {
      isOperationActive: () => true,
      activeOperationId: "action.ocr.run",
    });
    (tab as any).getClient().cancelActiveOperation = stop;
    (tab as any)._capabilityState = { ocr: runningEnvelope };
    const el = dom.window.document.createElement("div");
    (tab as any)._renderOcrDetail(el);
    expect(el.textContent).toContain("3/10");
    (el.querySelector(".mod-warning") as HTMLButtonElement).click();
    expect(stop).toHaveBeenCalledOnce();

    const idle = makeTab();
    (idle as any)._capabilityState = { ocr: runningEnvelope };
    const idleEl = dom.window.document.createElement("div");
    (idle as any)._renderOcrDetail(idleEl);
    expect(idleEl.querySelector(".mod-warning")).toBeNull();
  });

  it("cancels only the tracked daemon OCR job, never a local operation", () => {
    const cancelJob = vi.fn(async () => ({}));
    const cancelLocal = vi.fn();
    const tab = makeTab({
      _ocrProgress: { current: 9, total: 99, key: "STALE" },
    });
    (tab as any).plugin.getActiveBackgroundTasks = () => [
      { kind: "ocr", current: 2, total: 5, key: "K2", jobId: "job-1" },
    ];
    installOcrClient(tab, { isOperationActive: () => false });
    (tab as any).getClient().daemonCancelJob = cancelJob;
    (tab as any).getClient().cancelActiveOperation = cancelLocal;
    (tab as any)._capabilityState = { ocr: runningEnvelope };
    const el = dom.window.document.createElement("div");
    (tab as any)._renderOcrDetail(el);
    // Progress comes from the tracked task, not stale _ocrProgress.
    expect(el.textContent).toContain("2/5");
    expect(el.textContent).not.toContain("9/99");
    expect(el.querySelector(".pf-asset-upgrade-card")).not.toBeNull();
    (el.querySelector(".mod-warning") as HTMLButtonElement).click();
    expect(cancelJob).toHaveBeenCalledOnce();
    expect(cancelJob).toHaveBeenCalledWith("job-1");
    expect(cancelLocal).not.toHaveBeenCalled();
  });

  it("offers no stop for a non-OCR active operation", () => {
    const tab = makeTab({
      _ocrProgress: { current: 3, total: 10, key: "TEST" },
    });
    installOcrClient(tab, {
      isOperationActive: () => true,
      activeOperationId: "action.sync.run",
    });
    (tab as any)._capabilityState = { ocr: runningEnvelope };
    const el = dom.window.document.createElement("div");
    (tab as any)._renderOcrDetail(el);
    expect(el.querySelector(".mod-warning")).toBeNull();
    expect(el.textContent).not.toContain("3/10");
  });

  it("shows nopdf separately and excludes it from the OCR denominator", () => {
    const envelope = {
      ...createUnknownEnvelope("ocr"),
      user_state: "ready",
      reason: { code: "ocr.pending", text: "Pending" },
      pipeline_version: "v3",
      pipeline_version_summary: { total: 5, on_current: 2, stale: 0 },
      asset_refresh: {
        local_rebuildable: 0,
        total_stale: 0,
        total_papers: 5,
        zero_ocr_cost: true,
        resumable: true,
        vector_reuse_enabled: true,
      },
      ocr_counts: {
        total_rows: 5,
        with_pdf: 3,
        no_pdf: 2,
        parsed: 2,
        pending: 1,
        failed: 0,
        local_rebuildable: 0,
      },
    } as any;
    const tab = makeTab({ capabilityState: { ocr: envelope } });
    const el = dom.window.document.createElement("div");
    (tab as any)._renderOcrDetail(el);
    const facts = el.querySelector(
      '[data-pf-testid="ocr-status-facts"]'
    ) as HTMLElement;
    expect(facts).not.toBeNull();
    expect(facts.textContent).toContain("2 / 3");
    const nopdfFact = el.querySelector(
      '[data-pf-testid="ocr-nopdf-fact"]'
    ) as HTMLElement;
    expect(nopdfFact).not.toBeNull();
    expect(nopdfFact.textContent).toContain("2");
  });
  it("uses complete Rust paper_states for OCR counts, localizes quarantined, and avoids duplicate no-PDF row", () => {
    const envelope = {
      ...createUnknownEnvelope("ocr"),
      capability_state: "ready",
      severity: "ok",
      user_state: "ready",
      reason: { code: "ocr.ready", text: "Ready" },
      pipeline_version: "0.1.5",
      pipeline_version_summary: { total: 6, on_current: 2, stale: 0 },
      asset_refresh: {
        local_rebuildable: 0,
        total_stale: 0,
        total_papers: 6,
        zero_ocr_cost: true,
        resumable: true,
        vector_reuse_enabled: true,
      },
      ocr_counts: {
        total_rows: 6,
        with_pdf: 6,
        no_pdf: 0,
        parsed: 6,
        pending: 0,
        failed: 0,
        local_rebuildable: 0,
      },
    } as any;
    const rustReport = {
      plan_complete: true,
      target_engine_version: "0.1.5",
      derived_only_keys: [],
      derived_only_count: 0,
      needs_re_ocr_items: [],
      quarantined_items: [],
      ocr_atoms: { total: 6 },
      paper_states: {
        K_CUR: { state: "current", action: "none", reason: "current" },
        K_WARN: {
          state: "quality_warning",
          action: "none",
          reason: "quality_persisted",
        },
        K_NOPDF1: { state: "no_pdf", action: "resolve_pdf", reason: "no_pdf" },
        K_NOPDF2: { state: "no_pdf", action: "resolve_pdf", reason: "no_pdf" },
        K_MISS: {
          state: "pdf_missing",
          action: "resolve_pdf",
          reason: "pdf_missing",
        },
        K_QUAR: {
          state: "quarantined",
          action: "retry",
          reason: "upgrade_quarantined",
        },
      },
    } as any;
    const tab = makeTab({
      capabilityState: { ocr: envelope },
      _ocrUpgradesReport: rustReport,
    });
    const el = dom.window.document.createElement("div");
    (tab as any)._renderOcrDetail(el);
    const facts = el.querySelector(
      '[data-pf-testid="ocr-status-facts"]'
    ) as HTMLElement;
    expect(facts).not.toBeNull();
    // 6 total - 2 no_pdf = 4 with_pdf; current + quality_warning = 2 parsed
    expect(facts.textContent).toContain("2 / 4");
    // Actionable abnormal states: pdf_missing + quarantined = 2 (excludes 2 no_pdf + 1 quality_warning)
    expect(facts.textContent).toContain("2 need attention (see categories)");
    // Quarantined is localized, not raw "quarantined"
    const quarRow = el.querySelector(
      '[data-pf-testid="ocr-state-fact-quarantined"]'
    ) as HTMLElement;
    expect(quarRow).not.toBeNull();
    expect(quarRow.textContent).toContain("Quarantined");
    expect(quarRow.textContent).not.toContain("quarantined");
    // No duplicate ocr-nopdf-fact when paper_states already renders ocr-state-fact-no_pdf
    expect(el.querySelector('[data-pf-testid="ocr-nopdf-fact"]')).toBeNull();
    expect(
      el.querySelector('[data-pf-testid="ocr-state-fact-no_pdf"]')
    ).not.toBeNull();
  });
  it("labels OCR issue-draft actions as support issues, not diagnostics", () => {
    const envelope = {
      ...createUnknownEnvelope("ocr"),
      capability_state: "needs_action",
      severity: "warning",
      user_state: "action_required",
      action: {
        primary: {
          action_id: "ocr.report_issue",
          verb: "investigate",
          label: "Report OCR issue",
          availability: "available",
          safety_class: "safe",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: false,
          confirmation_prompt: null,
          scope: "selection",
          scope_count: 1,
        },
      },
    };
    const tab = makeTab({ capabilityState: { ocr: envelope } });
    const el = dom.window.document.createElement("div");
    (tab as any)._renderOcrDetail(el);
    expect(
      el.querySelector(".pf-module-summary .pf-action-btn")?.textContent?.trim()
    ).toBe("Report OCR issue");
  });
});

// ════════════════════════════════ 3. Memory Detail ════════════════════
describe("Memory module detail (Issue #78)", () => {
  it("renders envelope shell without duplicate CTA", () => {
    const tab = makeTab();
    (tab as any)._capabilityState = {
      memory: {
        ...createUnknownEnvelope("memory"),
        capability_state: "needs_action",
        severity: "warning",
        reason: { code: "x", text: "x" },
        action: {
          primary: {
            action_id: "module.run",
            verb: "run",
            label: "Build",
            command: "paperforge memory build",
            availability: "available",
            safety_class: "safe",
            preservation_facts: [],
            replacement_facts: [],
            interruptible: true,
            confirmation_required: false,
            confirmation_prompt: null,
            scope: "module",
            scope_count: 1,
          },
        },
      },
    };
    const el = dom.window.document.createElement("div");
    (tab as any)._renderMemoryDetail(el);
    expect(el.querySelector(".pf-module-detail-heading")).not.toBeNull();
    expect(el.querySelector(".mod-cta")).toBeNull();
  });

  it("renders Build Index for a stale vector index and dispatches its exact action", async () => {
    const tab = makeTab();
    (tab as any)._capabilityState = {
      memory: {
        ...createUnknownEnvelope("memory"),
        capability_state: "needs_action",
        user_state: "action_required",
        reason: { code: "memory.index_stale", text: "Index stale" },
        action: {
          primary: {
            action_id: "embed.build",
            verb: "run",
            label: "Build vector index",
            availability: "available",
            safety_class: "destructive",
            preservation_facts: [],
            replacement_facts: [],
            interruptible: true,
            confirmation_required: true,
            confirmation_prompt: null,
            scope: "module",
            scope_count: 1,
          },
        },
      },
    };
    const el = dom.window.document.createElement("div");
    (tab as any)._renderMemoryDetail(el);
    // #135: the button label comes from the backend action primary (the
    // state machine owns the wording), not a frontend hardcode.
    const button = [...el.querySelectorAll("button")].find(
      (node) => node.textContent === "Build vector index"
    ) as HTMLButtonElement | undefined;
    expect(button).toBeDefined();
    spawnedProcesses.length = 0;
    modalOpens.length = 0;
    button?.click();
    expect(modalOpens).toHaveLength(1);
    modalOpens[0].onConfirm?.();
    await Promise.resolve();
    expect(
      spawnedProcesses.some((process) =>
        process.args.join(" ").includes("embed build --force")
      )
    ).toBe(true);
  });

  it("hides the action-required impact box once the vector index is ready", () => {
    const tab = makeTab();
    (tab as any)._capabilityState = {
      memory: {
        ...createUnknownEnvelope("memory"),
        capability_state: "ready",
        user_state: "ready",
        severity: "ok",
        reason: { code: "memory.ready", text: "Index ready" },
        action: { primary: null },
      },
    };
    const el = dom.window.document.createElement("div");
    (tab as any)._renderMemoryDetail(el);

    expect(el.querySelector(".pf-sr-impact-box")).toBeNull();
    expect(el.querySelectorAll(".pf-sr-cfg-input")).toHaveLength(3);
  });
  it("routes provider model/base changes through canonical config", async () => {
    const tab = makeTab();
    const client = (tab as any).getClient();
    const configSet = vi.fn().mockResolvedValue({});
    client.configSet = configSet;
    (tab.plugin as any).settings.vector_db_api_model = "old-model";
    (tab.plugin as any).settings.vector_db_api_base = "https://old.example";

    const el = dom.window.document.createElement("div");
    (tab as any)._renderMemoryDetail(el);
    const inputs = [
      ...el.querySelectorAll<HTMLInputElement>(".pf-sr-cfg-input"),
    ];
    expect(inputs).toHaveLength(3);
    inputs[1].value = "https://new.example";
    inputs[1].dispatchEvent(new dom.window.Event("change"));
    inputs[2].value = "new-model";
    inputs[2].dispatchEvent(new dom.window.Event("change"));
    for (let i = 0; i < 4; i++) await Promise.resolve();

    expect(configSet).toHaveBeenCalledWith(
      "vector_db_api_base",
      "https://new.example"
    );
    expect(configSet).toHaveBeenCalledWith("vector_db_api_model", "new-model");
    expect((tab.plugin as any).settings.vector_db_api_base).toBe(
      "https://new.example"
    );
    expect((tab.plugin as any).settings.vector_db_api_model).toBe("new-model");
    expect(tab.plugin.saveSettings).toHaveBeenCalled();
  });

  it("routes setup-journey provider fields through canonical config", async () => {
    const tab = makeTab();
    const client = (tab as any).getClient();
    const configSet = vi.fn().mockResolvedValue({});
    client.configSet = configSet;
    (tab as any)._setupOptionals.memory = true;

    const el = dom.window.document.createElement("div");
    (tab as any)._renderSetupStageOptionals(el);
    const inputs = [
      ...el.querySelectorAll<HTMLInputElement>(".pf-setup-input"),
    ];
    expect(inputs).toHaveLength(3);
    inputs[1].value = "setup-model";
    inputs[1].dispatchEvent(new dom.window.Event("change"));
    inputs[2].value = "https://setup.example";
    inputs[2].dispatchEvent(new dom.window.Event("change"));
    for (let i = 0; i < 4; i++) await Promise.resolve();

    expect(configSet).toHaveBeenCalledWith(
      "vector_db_api_model",
      "setup-model"
    );
    expect(configSet).toHaveBeenCalledWith(
      "vector_db_api_base",
      "https://setup.example"
    );
    expect((tab.plugin as any).settings.vector_db_api_model).toBe(
      "setup-model"
    );
    expect((tab.plugin as any).settings.vector_db_api_base).toBe(
      "https://setup.example"
    );
  });

  it("restores the prior mirror and surfaces canonical config failure", async () => {
    const tab = makeTab();
    const client = (tab as any).getClient();
    client.configSet = vi
      .fn()
      .mockRejectedValue(new Error("backend unavailable"));
    (tab.plugin as any).settings.vector_db_api_base = "https://old.example";

    const el = dom.window.document.createElement("div");
    (tab as any)._renderMemoryDetail(el);
    const base = el.querySelectorAll<HTMLInputElement>(".pf-sr-cfg-input")[1];
    base.value = "https://new.example";
    base.dispatchEvent(new dom.window.Event("change"));
    for (let i = 0; i < 4; i++) await Promise.resolve();

    expect((tab.plugin as any).settings.vector_db_api_base).toBe(
      "https://old.example"
    );
    expect(base.value).toBe("https://old.example");
    expect(
      (noticeCalls as unknown as Array<{ msg?: string }>).some((notice) =>
        String(notice.msg).includes("backend unavailable")
      )
    ).toBe(true);
  });
});

// ════════════════════════════════ 4. Dispatch allowlist ════════════════
describe("_dispatchModuleAction allowlist (Issue #78)", () => {
  it("unknown pair -> Notice + re-probe", () => {
    const tab = makeTab();
    (tab as any)._capabilityState = {
      library: createUnknownEnvelope("library"),
    };
    (tab as any)._probing = new Set<string>();
    const env = {
      ...createUnknownEnvelope("library"),
      action: {
        primary: {
          action_id: "module.bogus",
          verb: "bogus",
          label: "X",
          command: "x",
          availability: "available",
          safety_class: "safe",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: false,
          confirmation_prompt: null,
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    noticeCalls.length = 0;
    (tab as any)._dispatchModuleAction("library", env);
    // Should emit a Notice with "Unknown"
    const msgs = noticeCalls.map((c: { msg: string }) => c.msg).join(" ");
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs.toLowerCase()).toMatch(/unknown|bogus/);
  });

  it("foundation.update opens the external installer instead of dispatching an action", () => {
    const tab = makeTab();
    noticeCalls.length = 0;
    const primary = {
      action_id: "foundation.update",
      verb: "update",
      label: "Update PaperForge",
      safety_class: "safe",
      confirmation_required: false,
    } as any;
    const client = installOcrClient(tab);

    (tab as any)._runAllowedDispatch("installation", primary, {} as any);

    expect(client.runAction).not.toHaveBeenCalled();
    expect(client.launchRuntimeInstaller).toHaveBeenCalledWith(
      "update",
      (tab.plugin as any).manifest.version,
      { allowUvDownload: true }
    );
  });

  it("foundation.update_python remains manual and executes no command", () => {
    const tab = makeTab();
    noticeCalls.length = 0;
    const primary = {
      action_id: "foundation.update_python",
      verb: "update",
      label: "Update Python",
      safety_class: "safe",
      confirmation_required: false,
    } as any;
    (tab as any)._runAllowedDispatch("installation", primary, {} as any);
    expect(
      execFileCalls.some((call) =>
        call.args.includes("foundation.update_python")
      )
    ).toBe(false);
    expect(noticeCalls.length).toBeGreaterThan(0);
  });

  it("missing vector dependencies open the external installer in repair mode", () => {
    const tab = makeTab();
    noticeCalls.length = 0;
    const primary = {
      action_id: "memory.install_vector_deps",
      verb: "install",
      label: "Install Smart Retrieval dependencies",
      safety_class: "safe",
      confirmation_required: false,
    } as any;
    const client = installOcrClient(tab);

    (tab as any)._runAllowedDispatch("memory", primary, {} as any);

    expect(client.runAction).not.toHaveBeenCalled();
    expect(client.launchRuntimeInstaller).toHaveBeenCalledWith(
      "repair",
      (tab.plugin as any).manifest.version,
      { allowUvDownload: true }
    );
  });

  it("memory.upgrade_backend -> embed migrate (not local build)", () => {
    const tab = makeTab();
    const client = installOcrClient(tab);
    const primary = {
      action_id: "memory.upgrade_backend",
      verb: "rebuild_index",
      label: "Rebuild index",
      command: "",
      availability: "available",
      safety_class: "destructive",
      preservation_facts: [],
      replacement_facts: [],
      interruptible: true,
      confirmation_required: true,
      confirmation_prompt: "Backend upgrade",
      scope: "module",
      scope_count: 1,
    } as any;
    (tab as any)._runAllowedDispatch("memory", primary, {} as any);
    expect(client.embedMigrate).toHaveBeenCalledOnce();
  });

  it("run + paperforge ocr run -> dispatches the canonical ocr.run action", async () => {
    const tab = makeTab();
    const client = installOcrClient(tab);
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    const env = {
      ...createUnknownEnvelope("ocr"),
      action: {
        primary: {
          action_id: "module.run",
          verb: "run",
          label: "Run",
          command: "paperforge ocr run",
          availability: "available",
          safety_class: "safe",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: false,
          confirmation_prompt: null,
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    (tab as any)._dispatchModuleAction("ocr", env);
    await Promise.resolve();
    expect(client.runAction).toHaveBeenCalledWith(
      expect.objectContaining({ action_id: "ocr.run" }),
      expect.anything()
    );
    expect(client.runAction).not.toHaveBeenCalledWith(
      expect.objectContaining({ action_id: "ocr.rebuild_derived" }),
      expect.anything()
    );
  });
  it("rebuild_derived -> dispatches ocr.rebuild_derived with scope all", () => {
    const tab = makeTab();
    const client = installOcrClient(tab);
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    const env = {
      ...createUnknownEnvelope("ocr"),
      action: {
        primary: {
          action_id: "ocr.rebuild_derived",
          verb: "rebuild_derived",
          label: "Rebuild",
          command: "paperforge ocr rebuild --all",
          availability: "available",
          safety_class: "safe",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: false,
          confirmation_prompt: null,
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    (tab as any)._dispatchModuleAction("ocr", env);
    expect(client.runAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action_id: "ocr.rebuild_derived",
        scope: { kind: "all" },
      }),
      expect.anything()
    );
  });

  it("stale ocr.redo envelope -> confirm modal still presents, then fail-closed unknown-pair re-probe", async () => {
    // #99 owner decision: redo is internal-only — the registry has no
    // `ocr.redo` primary and the thin client NEVER encodes it. A stale
    // envelope carrying ocr.redo must fail closed: Notice + re-probe, no
    // substituted dispatch.
    const tab = makeTab();
    const client = installOcrClient(tab);
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    const env = {
      ...createUnknownEnvelope("ocr"),
      action: {
        primary: {
          action_id: "ocr.redo",
          verb: "redo",
          label: "Redo",
          command: "paperforge ocr redo",
          availability: "available",
          safety_class: "destructive",
          preservation_facts: [],
          replacement_facts: ["OCR artifacts"],
          interruptible: true,
          confirmation_required: true,
          confirmation_prompt: "Proceed?",
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    modalOpens.length = 0;
    (tab as any)._dispatchModuleAction("ocr", env);
    expect(modalOpens.length).toBe(1);
    if (modalOpens[0].onConfirm) modalOpens[0].onConfirm();
    await Promise.resolve();
    // Never substituted into a canonical action — zero dispatches.
    expect(client.runAction).not.toHaveBeenCalled();
    const messages = noticeCalls.map((c: { msg: string }) => c.msg).join(" ");
    expect(messages).toContain("redo");
  });

  it("embed build --force -> spawns embed", async () => {
    const tab = makeTab();
    (tab as any)._capabilityState = { memory: createUnknownEnvelope("memory") };
    const env = {
      ...createUnknownEnvelope("memory"),
      action: {
        primary: {
          action_id: "embed.build",
          verb: "run",
          label: "Embed",
          availability: "available",
          safety_class: "destructive",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: true,
          confirmation_prompt: null,
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    modalOpens.length = 0;
    (tab as any)._dispatchModuleAction("memory", env);
    expect(modalOpens).toHaveLength(1);
    modalOpens[0].onConfirm?.();
    await Promise.resolve();
    const es = spawnedProcesses.find((p: { args: string[] }) =>
      p.args.includes("embed")
    );
    expect(es?.args).toContain("--force");
    // #120-fix (P0-1): the controller spawns the FULL CLI base — a bare
    // `python embed build` would die with "can't open file 'embed'".
    // This assertion guards the argv prefix so the regression stays dead.
    expect(es?.args.join(" ")).toContain("-m paperforge --vault");
  });

  it("destructive opens modal with correct effect label", () => {
    const tab = makeTab();
    const env = {
      ...createUnknownEnvelope("ocr"),
      action: {
        primary: {
          action_id: "ocr.redo",
          verb: "redo",
          label: "Redo",
          command: "paperforge ocr redo",
          availability: "available",
          safety_class: "destructive",
          preservation_facts: [],
          replacement_facts: ["OCR artifacts"],
          interruptible: true,
          confirmation_required: true,
          confirmation_prompt: "Proceed?",
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    modalOpens.length = 0;
    spawnedProcesses.length = 0;
    (tab as any)._dispatchModuleAction("ocr", env);
    expect(modalOpens.length).toBe(1);
    expect(modalOpens[0].title).toBe("Redo");
    expect(modalOpens[0].effectLabel).toBe("OCR artifacts");
    expect(spawnedProcesses.length).toBe(0);
  });
  it("investigate+issue-draft opens PaperForgeIssueDraftModal with scope_count", () => {
    const tab = makeTab();
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    const env = {
      ...createUnknownEnvelope("ocr"),
      action: {
        primary: {
          verb: "investigate",
          label: "Report OCR issue",
          command: "paperforge ocr issue-draft",
          availability: "available",
          safety_class: "safe",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: false,
          confirmation_prompt: null,
          scope: "all",
          scope_count: 5,
        },
      },
      reason: {
        code: "ocr.quality_unacceptable",
        text: "OCR output unacceptable for 5 papers",
      },
    } as any;
    modalOpens.length = 0;
    (tab as any)._dispatchModuleAction("ocr", env);
    const draftOpens = modalOpens.filter(
      (o) => o.kind === "PaperForgeIssueDraftModal"
    );
    expect(draftOpens.length).toBe(1);
    const draft = draftOpens[0].draft;
    expect(draft && typeof draft === "object" && "labels" in draft).toBe(true);
    if (draft && typeof draft === "object" && "labels" in draft) {
      expect(Reflect.get(draft, "labels")).toEqual([
        "ocr",
        "quality",
        "auto-generated",
      ]);
      expect(String(Reflect.get(draft, "title") ?? "")).toContain("5");
      expect(String(Reflect.get(draft, "body") ?? "")).toContain("5");
    }
  });
});

// ════════════════════════════════ 5. _dispatchOcrAction ══════════════
describe("_dispatchOcrAction lifecycle (Issue #78/#126)", () => {
  it("routes OCR run through the plugin dispatcher after confirmation", () => {
    const requestOcrRun = vi.fn();
    const tab = makeTab({ requestOcrRun });

    (tab as any)._dispatchOcrAction("run");

    expect(requestOcrRun).toHaveBeenCalledWith(true);
    // The shared client must NOT be engaged — main owns the run path.
    expect((tab as any)._client).toBeNull();
  });

  it("dispatches through the shared client and sets activity overlay", async () => {
    const tab = makeTab();
    const client = installOcrClient(tab);
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    (tab as any)._dispatchOcrAction("run");
    expect(client.runAction).toHaveBeenCalledWith(
      expect.objectContaining({ action_id: "ocr.run" }),
      expect.anything()
    );
    expect(((tab as any)._capabilityState as any)?.ocr?.activity_state).toBe(
      "running"
    );
    await Promise.resolve();
  });

  it("rebuild dispatches ocr.rebuild_derived across all papers", async () => {
    const tab = makeTab();
    const client = installOcrClient(tab);
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    (tab as any)._dispatchOcrAction("rebuild");
    expect(client.runAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action_id: "ocr.rebuild_derived",
        scope: { kind: "all" },
      }),
      expect.anything()
    );
  });

  it("clears activity and re-probes all after settle", async () => {
    // #161/R: a completed mutation invalidates the whole read-model cache
    // and re-probes via probe all — not a single-module probe.
    const refreshes: string[] = [];
    const tab = makeTab();
    installOcrClient(tab);
    (tab as any)._refreshAllReadModels = () => {
      refreshes.push("all");
    };
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    (tab as any)._dispatchOcrAction("run");
    await vi.waitFor(() => {
      expect(refreshes).toContain("all");
    });
    expect(((tab as any)._capabilityState as any)?.ocr?.activity_state).toBe(
      "idle"
    );
  });

  it("reports failed keys from item_result events when the outcome is not ok", async () => {
    noticeCalls.length = 0;
    const tab = makeTab();
    installOcrClient(tab, {
      runAction: vi.fn(async (req: any, opts?: any) => {
        opts?.onEvent?.({
          schema_version: 1,
          event: "item_result",
          item_id: "B",
          status: "failed",
        });
        return { ok: false, payload: null, exitCode: 1 };
      }),
    });
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    (tab as any)._dispatchOcrAction("rebuild");
    await Promise.resolve();
    await Promise.resolve();
    const messages = noticeCalls.map((c: { msg: string }) => c.msg).join(" ");
    expect(messages).toContain("B");
  });

  it("rejects duplicate start via the client operation guard", async () => {
    const tab = makeTab();
    const client = installOcrClient(tab, { isOperationActive: () => true });
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    (tab as any)._dispatchOcrAction("run");
    expect(client.runAction).not.toHaveBeenCalled();
  });

  it("does not change capability_state/severity during activity", async () => {
    const tab = makeTab();
    (tab as any)._capabilityState = {
      ocr: {
        ...createUnknownEnvelope("ocr"),
        capability_state: "needs_action",
        severity: "warning",
      },
    };
    (tab as any)._dispatchOcrAction("run");
    const e = (tab as any)._capabilityState as any;
    expect(e?.ocr?.capability_state).toBe("needs_action");
    expect(e?.ocr?.severity).toBe("warning");
    expect(e?.ocr?.activity_state).toBe("running");
  });
});

// ════════════════════════════════ 6. _dispatchMemoryBuild ════════════
describe("_dispatchMemoryBuild (Issue #78)", () => {
  it("build mode overlays envelope, uses execFile", () => {
    const tab = makeTab();
    (tab as any)._capabilityState = { memory: createUnknownEnvelope("memory") };
    execFileCalls.length = 0;
    // _dispatchMemoryBuild("build") should set activity overlay and spawn execFile
    (tab as any)._dispatchMemoryBuild("build");
    const e = (tab as any)._capabilityState as any;
    expect(e?.memory?.activity_state).toBe("running");
    expect(e?.memory?.activity_label).toContain("Building memory");
    // execFile should have been called with args containing "build"
    const buildCalls = execFileCalls.filter((c: { args: string[] }) =>
      c.args.some((a) => a === "build")
    );
    expect(buildCalls.length).toBeGreaterThan(0);
  });

  it("embed mode overlays envelope, spawns embed --force", async () => {
    const tab = makeTab();
    (tab as any)._capabilityState = { memory: createUnknownEnvelope("memory") };
    (tab as any)._dispatchMemoryBuild("embed");
    await Promise.resolve();
    expect(
      ((tab as any)._capabilityState as any)?.memory?.activity_label
    ).toContain("vector");
    const es = spawnedProcesses.find((p: { args: string[] }) =>
      p.args.includes("embed")
    );
    expect(es?.args).toContain("--force");
  });

  it("embed.resume action dispatches --resume, never --force (RC UX Seam)", async () => {
    const tab = makeTab();
    spawnedProcesses.length = 0;
    (tab as any)._capabilityState = { memory: createUnknownEnvelope("memory") };
    const env = {
      ...createUnknownEnvelope("memory"),
      action: {
        primary: {
          action_id: "embed.resume",
          verb: "run",
          label: "Resume vector build",
          availability: "available",
          safety_class: "destructive",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: true,
          confirmation_prompt: null,
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    modalOpens.length = 0;
    (tab as any)._dispatchModuleAction("memory", env);
    expect(modalOpens).toHaveLength(1);
    modalOpens[0].onConfirm?.();
    await Promise.resolve();
    const es = spawnedProcesses.find((p: { args: string[] }) =>
      p.args.includes("embed")
    );
    expect(es).toBeDefined();
    expect(es?.args).toContain("--resume");
    expect(es?.args).not.toContain("--force");
  });

  it("embed.build action dispatches --force (RC UX Seam)", async () => {
    const tab = makeTab();
    spawnedProcesses.length = 0;
    modalOpens.length = 0;
    (tab as any)._capabilityState = { memory: createUnknownEnvelope("memory") };
    const env = {
      ...createUnknownEnvelope("memory"),
      action: {
        primary: {
          action_id: "embed.build",
          verb: "run",
          label: "Rebuild vector index",
          availability: "available",
          safety_class: "destructive",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: true,
          confirmation_prompt: null,
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    (tab as any)._dispatchModuleAction("memory", env);
    modalOpens[0]?.onConfirm?.();
    await Promise.resolve();
    const es = spawnedProcesses.find((p: { args: string[] }) =>
      p.args.includes("embed")
    );
    expect(es).toBeDefined();
    expect(es?.args).toContain("--force");
    expect(es?.args).not.toContain("--resume");
  });

  it("shows the command's terminal diagnostic when an embed build fails", async () => {
    const tab = makeTab();
    noticeCalls.length = 0;
    let refreshes = 0;
    (tab as any)._refreshAllReadModels = () => {
      refreshes += 1;
    };
    (tab as any)._capabilityState = { memory: createUnknownEnvelope("memory") };
    (tab as any)._dispatchMemoryBuild("embed");
    // #120: force rebuild requires confirmation — simulate the user
    // confirming so the controller actually spawns.
    modalOpens.at(-1)?.onConfirm?.();
    await Promise.resolve();
    const process = spawnedProcesses.find((p: { args: string[] }) =>
      p.args.includes("embed")
    );
    process?.onStderr?.(
      "Traceback (most recent call last):\nUnboundLocalError: vec0 unavailable\n"
    );
    process?.onClose?.(1);

    const messages = noticeCalls.map((c: { msg: string }) => c.msg).join(" ");
    expect(messages).toContain("UnboundLocalError: vec0 unavailable");
    // RC UX Seam P1: a settled embed terminal must invalidate all + probe
    // all so the envelope reflects Python truth instead of the stale
    // pre-build needs_action state.
    expect(refreshes).toBe(1);
  });

  it("embed parses PROGRESS into activity_progress", async () => {
    const tab = makeTab();
    (tab as any)._capabilityState = { memory: createUnknownEnvelope("memory") };
    (tab as any)._dispatchMemoryBuild("embed");
    // #120: force rebuild requires confirmation — simulate the user
    // confirming so the controller actually spawns.
    modalOpens.at(-1)?.onConfirm?.();
    await Promise.resolve();
    spawnedProcesses
      .find((p: { args: string[] }) => p.args.includes("embed"))
      ?.onData?.(
        '{"schema_version":1,"event":"progress","operation":"embed.build","current":100,"total":500}\n'
      );
    expect((tab.plugin as any)._embedProgress.current).toBe(100);
  });
});

// ════════════════════════════════ 7. Focus/back ══════════════════════
describe("focus and back navigation (Issue #78)", () => {
  it("heading tabindex=-1, single topbar _goHome sets focus target without duplicate .pf-back-btn", () => {
    const tab = makeTab();
    (tab as any).activeTab = "module-detail";
    (tab as any)._selectedDetailModule = "library";
    const el = dom.window.document.createElement("div");
    (tab as any)._renderLibraryDetail(el);
    expect(
      el.querySelector("#pf-library-detail-heading")?.getAttribute("tabindex")
    ).toBe("-1");
    expect(el.querySelector(".pf-back-btn")).toBeNull();
    (tab as any)._goHome();
    expect((tab as any)._focusTargetId).toContain("library");
  });
});

// ════════════════════════════════ 8. Module selector ═════════════════
describe("module detail selector (Issue #78)", () => {
  it("shows five modules, active state, and Smart Retrieval navigation", () => {
    const tab = makeTab();
    const el = dom.window.document.createElement("div");
    (tab as any)._renderOcrDetail(el);
    expect(el.querySelectorAll(".pf-module-detail-btn").length).toBe(5);
    expect(
      el.querySelector(".pf-module-detail-btn--active")?.textContent
    ).toContain("OCR");
    const retrievalBtn = Array.from(
      el.querySelectorAll(".pf-module-detail-btn")
    ).find((button) => button.textContent?.includes("Smart Retrieval"));
    (retrievalBtn as HTMLButtonElement)?.click();
    expect((tab as any)._selectedDetailModule).toBe("memory");
  });
});

// ════════════════════════════════ 9. Destructive + disabled ══════════
describe("destructive metadata and disabled-while-running (Issue #78)", () => {
  it("opens impact confirmation for destructive actions", () => {
    const ocrEnv = {
      ...createUnknownEnvelope("ocr"),
      user_state: "action_required",
      action: {
        primary: {
          action_id: "ocr.redo",
          verb: "redo",
          label: "Redo",
          command: "paperforge ocr redo",
          safety_class: "destructive",
          availability: "available",
          preservation_facts: [],
          replacement_facts: ["Deletes derived OCR artifacts"],
          interruptible: true,
          confirmation_required: true,
          confirmation_prompt: "Proceed?",
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    const tab = makeTab({ capabilityState: { ocr: ocrEnv } });
    const el = dom.window.document.createElement("div");
    (tab as any)._renderOcrDetail(el);
    (
      el.querySelector(".pf-module-summary .pf-action-btn") as HTMLButtonElement
    ).click();
    expect(modalOpens.at(-1)?.kind).toBe("PaperForgeConfirmModal");
    expect(modalOpens.at(-1)?.effectLabel).toContain("Deletes derived OCR");
  });

  it("action button disabled when running", () => {
    const ocrEnv = {
      ...createUnknownEnvelope("ocr"),
      activity_state: "running",
      action: {
        primary: {
          action_id: "ocr.rebuild_derived",
          verb: "rebuild_derived",
          label: "Rebuild",
          command: "paperforge ocr rebuild --all",
          availability: "available",
          safety_class: "safe",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: false,
          confirmation_prompt: null,
          scope: "module",
          scope_count: 1,
        },
      },
    } as any;
    const tab = makeTab({ capabilityState: { ocr: ocrEnv } });
    const el = dom.window.document.createElement("div");
    (tab as any)._renderOcrDetail(el);
    expect(
      (
        el.querySelector(
          ".pf-module-summary .pf-action-btn"
        ) as HTMLButtonElement
      )?.hasAttribute("disabled")
    ).toBe(true);
  });
});

// ════════════════════════════════ 10. Library sync failure probe ═══════
describe("Library sync failure probe (Issue #78)", () => {
  it("_probeModule library with nonzero exit code appends --last-operation-exit-code", () => {
    const tab = makeTab();
    execFileCalls.length = 0;

    (tab as any)._probeModule("library", 1);

    // Probe execFile call must include --last-operation-exit-code 1
    const probeCall = execFileCalls.find(
      (c) => c.args.includes("probe") && c.args.includes("library")
    );
    expect(probeCall).toBeDefined();
    const lastOpIdx = probeCall!.args.indexOf("--last-operation-exit-code");
    expect(lastOpIdx).toBeGreaterThan(-1);
    expect(probeCall!.args[lastOpIdx + 1]).toBe("1");
  });

  it("_probeModule library without exit code omits --last-operation-exit-code", () => {
    const tab = makeTab();
    execFileCalls.length = 0;

    (tab as any)._probeModule("library");

    const probeCall = execFileCalls.find(
      (c) => c.args.includes("probe") && c.args.includes("library")
    );
    expect(probeCall).toBeDefined();
    expect(probeCall!.args.indexOf("--last-operation-exit-code")).toBe(-1);
  });

  it("_probeModule non-library with exit code omits --last-operation-exit-code", () => {
    const tab = makeTab();
    execFileCalls.length = 0;

    (tab as any)._probeModule("ocr", 1);

    // OCR must NOT get --last-operation-exit-code
    const probeCall = execFileCalls.find(
      (c) => c.args.includes("probe") && c.args.includes("ocr")
    );
    expect(probeCall).toBeDefined();
    expect(probeCall!.args.indexOf("--last-operation-exit-code")).toBe(-1);
  });

  it("sync_failed envelope renders actionable on failure probe", () => {
    const syncFailedEnv: ProbeEnvelope = {
      schema_version: 1,
      module: "library",
      capability_state: "needs_action",
      activity_state: "idle",
      activity_label: null,
      activity_progress: null,
      severity: "error",
      reason: {
        code: "library.sync_failed",
        text: "Library sync failed (exit code 1)",
      },
      action: {
        primary: {
          action_id: "library.sync",
          verb: "sync",
          label: "Sync library",
          command: "paperforge sync",
          availability: "available",
          safety_class: "safe",
          preservation_facts: [],
          replacement_facts: [],
          interruptible: true,
          confirmation_required: false,
          confirmation_prompt: null,
          scope: "module",
          scope_count: 1,
        },
      },
      notices: [],
      updated_at: new Date().toISOString(),
      ttl_seconds: 300,
    };
    const tab = makeTab({ capabilityState: { library: syncFailedEnv } });
    const el = dom.window.document.createElement("div");
    (tab as any)._renderLibraryDetail(el);

    expect(el.textContent).toContain("Last library sync failed");
    expect(el.textContent).not.toContain("exit code 1");
    expect(
      el.querySelector(".pf-module-summary .pf-action-btn")
    ).not.toBeNull();
  });

  it("null _runManualSync onClose forwards sentinel 1 via code ?? 1", async () => {
    const tab = makeTab();
    execFileCalls.length = 0;

    // Modern equivalent of the legacy null-code close: the sync call
    // itself rejects (transport error) — the exit code sentinel (1) still
    // forwards into the library probe.
    (tab as any)._runManualSync();

    // #161/R: completion goes through refresh-all — flush the probe-all
    // chain before the library probe with the forwarded exit code runs.
    await new Promise((r) => setTimeout(r, 20));

    // After _runManualSync triggers onClose(null), probe should have --last-operation-exit-code 1
    const probeCall = execFileCalls.find(
      (c) =>
        c.args.includes("probe") &&
        c.args.includes("library") &&
        c.args.includes("--last-operation-exit-code")
    );
    expect(probeCall).toBeDefined();
    const lastOpIdx = probeCall!.args.indexOf("--last-operation-exit-code");
    expect(probeCall!.args[lastOpIdx + 1]).toBe("1");
  });
});

// ════════════════════════════════ 5b. OCR gating ══════════════
describe("_dispatchOcrAction availability gating (#07 step 3)", () => {
  it("credential fail-closed is owned by the action registry via the client", async () => {
    // The Python action registry owns availability (missing Paddle
    // credential -> unavailable); client.runAction gates on the descriptor
    // and returns a structured rejection — no transport call, no spawn.
    noticeCalls.length = 0;
    const tab = makeTab();
    const client = installOcrClient(tab, {
      describeAction: vi.fn(async () => ({
        action_id: "ocr.run",
        availability: "unavailable",
        availability_reason: "ocr.credential_missing",
        execution_mode: "stream",
        confirmation: "none",
      })),
    });
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    (tab as any)._dispatchOcrAction("rebuild");
    await Promise.resolve();
    await Promise.resolve();
    // The registry rejection surfaces through runAction's own gate — the
    // tab never bypasses it with its own credential logic.
    expect(client.runAction).toHaveBeenCalledWith(
      expect.objectContaining({ action_id: "ocr.rebuild_derived" }),
      expect.anything()
    );
    await vi.waitFor(() => {
      expect(((tab as any)._capabilityState as any).ocr.activity_state).toBe(
        "idle"
      );
    });
  });

  it("unavailable action outcome resets activity and shows a notice", async () => {
    noticeCalls.length = 0;
    const tab = makeTab();
    installOcrClient(tab, {
      describeAction: vi.fn(async () => ({
        action_id: "ocr.rebuild_derived",
        availability: "unavailable",
        availability_reason: "ocr.credential_missing",
        execution_mode: "stream",
        confirmation: "none",
      })),
    });
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    (tab as any)._dispatchOcrAction("rebuild");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(((tab as any)._capabilityState as any).ocr.activity_state).toBe(
      "idle"
    );
    expect(noticeCalls.length).toBeGreaterThan(0);
  });

  it("second dispatch while the client owns an operation is rejected", () => {
    const tab = makeTab();
    const client = installOcrClient(tab, { isOperationActive: () => true });
    (tab as any)._capabilityState = { ocr: createUnknownEnvelope("ocr") };
    (tab as any)._dispatchOcrAction("run");
    expect(client.runAction).not.toHaveBeenCalled();
  });
});

// ════════════════════════════════ RC UX Seam: Setup Stage 1 ══════════════
describe("Setup stage separates external runtime from Vault setup", () => {
  function renderStage1(tab: any): HTMLDivElement {
    const el = dom.window.document.createElement("div");
    Object.assign(tab, { activeTab: "overview" });
    (tab as any)._capabilityState = {
      installation: {
        ...createUnknownEnvelope("installation"),
        user_state: "setup_required",
        reason: { code: "installation.config_missing", text: "Not set up" },
      },
    };
    (tab as any)._renderSetupStageFoundation(el);
    return el;
  }

  function buttonByText(
    el: HTMLElement,
    text: string
  ): HTMLButtonElement | undefined {
    return [...el.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === text
    ) as HTMLButtonElement | undefined;
  }

  it("shows the external install command without starting an install or Vault probe", () => {
    const tab = makeTab();
    const probe = vi.fn();
    (tab as any)._probeModule = probe;
    const el = renderStage1(tab);

    expect(el.textContent).toContain(
      "paperforge runtime install --expected-version 1.0.0"
    );
    expect(buttonByText(el, "Continue")?.disabled).toBe(true);
    expect(probe).not.toHaveBeenCalled();
    expect(spawnedProcesses).toHaveLength(0);
  });

  it("Later exits the wizard while keeping Vault setup incomplete", () => {
    const tab = makeTab();
    const el = renderStage1(tab);
    (tab.plugin as any).settings._setup_complete = false;

    buttonByText(el, "Later")?.click();

    expect(tab.activeTab).toBe("overview");
    expect((tab as any)._setupJourneyDismissedForSession).toBe(true);
    expect((tab.plugin as any).settings._setup_complete).toBe(false);
  });

  it("only enables Continue after the external runtime reports ready", () => {
    const tab = makeTab();
    runtimePointer.value = {
      pythonPath: "C:/managed/runtime/python.exe",
      environmentRoot: "C:/managed/runtime",
      paperforgeVersion: "1.0.0",
    };
    (tab as any)._runtimeStatus = {
      runtime_ready: true,
      runtime_state: "ready",
      version_matches_expected: true,
      python_path: "C:/managed/runtime/python.exe",
      vector_ready: true,
    };
    (tab as any)._runtimeStatusVersion = "1.0.0";
    const el = renderStage1(tab);
    const continueButton = buttonByText(el, "Continue");

    expect(continueButton?.disabled).toBe(false);
    continueButton?.click();
    expect((tab as any)._setupStage).toBe(2);
  });

  it("a dismissed setup journey returns to the overview until Settings reopens", () => {
    const tab = makeTab();
    (tab.plugin as any).settings._setup_complete = false;
    (tab as any)._setupJourneyDismissedForSession = true;
    const containerEl = dom.window.document.createElement("div");
    (tab as any).containerEl = containerEl;
    delete (tab as any).display;
    (tab as any).display = PaperForgeSettingTab.prototype.display;
    (tab as any)._displayInProgress = false;
    (tab as any)._initialDisplay = false;
    (tab as any)._initCapabilityState = () => {};

    (tab as any)._refreshPfConfig = () => {};
    (tab as any)._renderOverviewTab = (container: HTMLElement) => {
      container.createEl("h2", { text: "OVERVIEW-SENTINEL" });
    };

    (tab as any).display();
    expect(containerEl.textContent ?? "").toContain("OVERVIEW-SENTINEL");
    (tab as any)._setupJourneyDismissedForSession = false;
    containerEl.empty();
    (tab as any).display();
    expect(containerEl.textContent ?? "").not.toContain("OVERVIEW-SENTINEL");
  });
});

// ═══════════ RC UX Seam: credential save replaces stale keyring values ═════
describe("_storeVectorDbCredential replace semantics (RC UX Seam)", () => {
  it("credential save routes through the client's stdin-only auth set", async () => {
    const tab = makeTab();
    (tab as any)._getVaultBasePath = () => "/vault";
    const authSetSecret = vi.fn(async () => true);
    // The credential write refreshes the read models through the same client.
    (tab as any)._client = {
      authSetSecret,
      invalidateCache: vi.fn(),
      probeAll: vi.fn(async () => ({ modules: {} })),
      probe: vi.fn(async () => createUnknownEnvelope("installation")),
    };
    const result = await (tab as any)._storeVectorDbCredential(
      "sk-new-key-123"
    );
    expect(result).toBe(true);
    // Exact semantic wiring on the client seam; the secret itself travels
    // via ExecuteOptions.stdin — never argv (asserted in the client
    // contract tests) — and no child process is spawned by the tab.
    expect(authSetSecret).toHaveBeenCalledWith("embedding", "sk-new-key-123");
    expect(spawnedProcesses).toHaveLength(0);
  });
});

// ═══════════ Commit 1C: Agent platforms, endpoint & URL normalization ═══════════
describe("settings robustness fixes (Commit 1C)", () => {
  it("renders non-legacy agent platforms (trae, cline, kimi) without throwing or exposing legacy jargon", () => {
    for (const platform of ["trae", "cline", "kimi", "pi", "augment"]) {
      const tab = makeTab();
      (tab.plugin as any).settings.agent_platform = platform;
      const el = dom.window.document.createElement("div");
      expect(() => (tab as any)._renderAgentDetail(el)).not.toThrow();
      const text = el.textContent ?? "";
      expect(text).toContain("/pf-deep");
      expect(text).not.toContain("paperforge-daemon");
      expect(text).not.toContain("SKILL.md");
      expect(
        el.querySelector<HTMLSelectElement>(
          'select[aria-label="Target platform"]'
        )
      ).toBeNull();
    }
  });

  it("strips trailing /embeddings from vector_db_api_base before saving", async () => {
    const tab = makeTab();
    const client = (tab as any).getClient();
    const configSet = vi.fn().mockResolvedValue({});
    client.configSet = configSet;

    const el = dom.window.document.createElement("div");
    (tab as any)._renderMemoryDetail(el);
    const base = el.querySelectorAll<HTMLInputElement>(".pf-sr-cfg-input")[1];
    base.value = "https://proxy.example/v1/embeddings/";
    base.dispatchEvent(new dom.window.Event("change"));
    for (let i = 0; i < 4; i++) await Promise.resolve();

    expect(configSet).toHaveBeenCalledWith(
      "vector_db_api_base",
      "https://proxy.example/v1"
    );
    expect(base.value).toBe("https://proxy.example/v1");
  });

  it("renders PaddleOCR URL/model and provider type selector while keeping .pf-sr-cfg-input count at 3", async () => {
    const tab = makeTab();
    const client = (tab as any).getClient();
    const configSet = vi.fn().mockResolvedValue({});
    client.configSet = configSet;

    const memEl = dom.window.document.createElement("div");
    (tab as any)._renderMemoryDetail(memEl);
    expect(memEl.querySelectorAll(".pf-sr-cfg-input")).toHaveLength(3);
    const providerSelect = memEl.querySelector<HTMLSelectElement>(
      '[data-pf-testid="sr-provider-type-select"]'
    );
    expect(providerSelect).not.toBeNull();
    providerSelect!.value = "requests";
    providerSelect!.dispatchEvent(new dom.window.Event("change"));
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(configSet).toHaveBeenCalledWith(
      "vector_db_provider_type",
      "requests"
    );

    const ocrEl = dom.window.document.createElement("div");
    (tab as any)._capabilityState = {
      ocr: { ...createUnknownEnvelope("ocr"), user_state: "ready" },
    };
    (tab as any)._renderOcrDetail(ocrEl);
    const urlInput = ocrEl.querySelector<HTMLInputElement>(
      '[data-pf-testid="ocr-job-url-input"]'
    );
    expect(urlInput).not.toBeNull();
    urlInput!.value = "https://custom.ocr.local/jobs";
    urlInput!.dispatchEvent(new dom.window.Event("change"));
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(configSet).toHaveBeenCalledWith(
      "paddleocr_job_url",
      "https://custom.ocr.local/jobs"
    );
  });

  it("resolveVaultPaths collapses .paperforge instead of nesting .paperforge/PaperForge", async () => {
    const { applyPathConfigFromList, resolveVaultPaths } =
      await import("../src/services/runtime-paths");
    applyPathConfigFromList({} as any, [
      { key: "system_dir", value: ".paperforge" },
      { key: "resources_dir", value: "Resources" },
      { key: "literature_dir", value: "Literature" },
      { key: "base_dir", value: "Bases" },
    ]);
    const paths = resolveVaultPaths("/vault");
    expect(paths.systemDir).toBe("/vault/.paperforge");
    expect(paths.ocrDir).toBe("/vault/.paperforge/ocr");
  });

  it("decouples installation probe from slow/failing probeAll and redirects veteran Library/Stage-2 actions to openUpgradeModal", async () => {
    const tab = makeTab();
    const openUpgradeModal = vi.fn().mockResolvedValue(undefined);
    (tab as any).plugin.getUpgradePlanCache = () => ({
      provenance: { state: "veteran_legacy", needs_upgrade: true },
    });
    (tab as any).plugin.openUpgradeModal = openUpgradeModal;

    // 1. Stage-2 setup & Library detail CTA must redirect to Upgrade Modal when needs_upgrade=true
    (tab as any)._startSetupJourney(2);
    expect(openUpgradeModal).toHaveBeenCalledTimes(1);

    const libEl = dom.window.document.createElement("div");
    (tab as any)._renderLibraryDetail(libEl);
    expect(
      libEl.querySelector('[data-pf-testid="library-veteran-upgrade-gate"]')
    ).not.toBeNull();
    const changeBtn = libEl.querySelector(
      ".pf-module-facts + button, .pf-config-row button, .pf-library-upgrade-gate button"
    ) as HTMLButtonElement | null;
    changeBtn?.click();
    expect(openUpgradeModal).toHaveBeenCalledTimes(2);

    // 2. Decoupled _refreshAllModules keeps installation ready even if probeAll rejects
    const client = (tab as any).getClient();
    client.probe = vi.fn().mockResolvedValue({
      ...createUnknownEnvelope("installation"),
      capability_state: "ready",
      severity: "ok",
      user_state: "ready",
      reason: { code: "installation.ready", text: "ok" },
      action: { primary: null },
      updated_at: new Date().toISOString(),
      ttl_seconds: 3600,
    });
    client.probeAll = vi
      .fn()
      .mockRejectedValue(new Error("probeAll timed out"));

    (tab as any)._refreshAllModules();
    await new Promise((r) => setTimeout(r, 20));
    expect((tab as any)._capabilityState.installation.user_state).toBe("ready");
    expect((tab as any)._probing.has("installation")).toBe(false);
    expect((tab as any)._probing.has("library")).toBe(false);
  });
});
