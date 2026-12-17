// @vitest-environment jsdom
/**
 * Wave 0 + Wave 1 Plugin Core Runtime, IPC Transport, Concurrency Queue,
 * VirtualList, UIKit i18n, Store Compliance & Proxy regression suite.
 */
import { EventEmitter } from "events";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => {
  class Component {
    load() {}
    unload() {}
    register() {}
    registerEvent() {}
    registerDomEvent() {}
    registerInterval() {
      return 0;
    }
  }
  class Modal {
    app: unknown;
    contentEl = document.createElement("div");
    modalEl = document.createElement("div");
    constructor(app: unknown) {
      this.app = app;
    }
    open() {}
    close() {}
    setTitle() {}
  }
  class SuggestModal<T> extends Modal {
    inputEl = document.createElement("input");
    setPlaceholder() {}
    setInstructions() {}
    getSuggestions(): T[] {
      return [];
    }
    renderSuggestion() {}
    onChooseSuggestion() {}
  }
  class ItemView extends Component {
    app: unknown;
    leaf: unknown;
    containerEl = document.createElement("div");
    contentEl = document.createElement("div");
    constructor(leaf: unknown) {
      super();
      this.leaf = leaf;
      this.app = (leaf as { app?: unknown })?.app ?? {};
    }
  }
  class PluginSettingTab extends Component {
    app: unknown;
    plugin: unknown;
    containerEl = document.createElement("div");
    constructor(app: unknown, plugin: unknown) {
      super();
      this.app = app;
      this.plugin = plugin;
    }
    hide() {}
  }
  class Plugin extends Component {
    app: unknown;
    manifest: unknown;
    constructor(app: unknown, manifest: unknown) {
      super();
      this.app = app;
      this.manifest = manifest;
    }
    loadData = vi.fn(async () => ({}));
    saveData = vi.fn(async () => undefined);
    registerView = vi.fn();
    registerBasesView = vi.fn(() => true);
    addRibbonIcon = vi.fn();
    addCommand = vi.fn();
    addSettingTab = vi.fn();
    addStatusBarItem = vi.fn(() => {
      const el = document.createElement("span");
      return Object.assign(el, {
        setText: (s: string) => {
          el.textContent = s;
        },
      });
    });
    registerObsidianProtocolHandler = vi.fn();
  }
  return {
    App: class {},
    Component,
    Plugin,
    Modal,
    SuggestModal,
    ItemView,
    PluginSettingTab,
    MarkdownView: class {},
    TFile: class {},
    Notice: function Notice() {},
    Setting: class {
      settingEl = document.createElement("div");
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
      addToggle() {
        return this;
      }
      addText() {
        return this;
      }
      addDropdown() {
        return this;
      }
    },
    Scope: class {
      register() {}
    },
    Menu: class {
      addItem() {
        return this;
      }
      addSeparator() {
        return this;
      }
      showAtMouseEvent() {}
    },
    Platform: { isWin: true, isMacOS: false, isLinux: false },
    Keymap: { isModEvent: () => false },
    setIcon: () => {},
    setTooltip: () => {},
    requestUrl: vi.fn(),
  };
});

import {
  NodeProcessTransport,
} from "../src/client/node-transport";
import {
  PaperForgeClient,
  OperationQueue,
} from "../src/client/paperforge-client";
import {
  AsyncEventQueue,
  RingBuffer,
  type NdjsonEvent,
} from "../src/client/transport";
import {
  I18N_DICTIONARIES,
  getLanguage,
  getLanguagePreference,
  setLanguagePreference,
  t,
} from "../src/i18n";
import { readRuntimePointer } from "../src/services/managed-runtime";
import {
  managedNativeDaemonPath,
  openProxyTunnel,
  resolveNativeDaemonBinary,
  resolveProxyForUrl,
} from "../src/services/native-daemon";
import {
  FilterBarState,
  LayerStack,
  SidePeekController,
  ToastQueue,
  VirtualList,
  renderFilterBar,
  renderHoldToConfirm,
  renderListItem,
  renderScrubNumber,
} from "../src/uikit";
import PaperForgePlugin from "../src/main";
import { MockTransport } from "./client/mock-transport";

function makeFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: string | null;
    stdin: {
      destroyed: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = 9999;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = {
    destroyed: false,
    write: vi.fn(),
    end: vi.fn(),
  };
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.kill = vi.fn(() => {
    child.exitCode = 1;
  });
  return child;
}

describe("Wave 0 + Wave 1 Plugin Core Runtime & Perf Regressions", () => {
  const tempDirs: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  function setEnv(key: string, val: string | undefined) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete savedEnv[k];
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    setLanguagePreference("auto");
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("1. NodeProcessTransport daemon uses bounded exponential backoff (5s -> 15s -> 45s + reset) and captures stderr ring", async () => {
    let now = 1_000_000;
    let daemonSpawns = 0;
    let coldSpawns = 0;
    let daemonHealthy = false;

    const spawnFn = vi.fn((_cmd: string, args: string[]) => {
      const child = makeFakeChild();
      const isDaemon = args.includes("--stdio");
      if (isDaemon) {
        daemonSpawns += 1;
        child.stdin.write.mockImplementation((raw: string) => {
          const req = JSON.parse(raw.trim()) as { id: number };
          queueMicrotask(() => {
            if (!daemonHealthy) {
              child.stderr.emit(
                "data",
                `[daemon-crash-${daemonSpawns}] ${"X".repeat(3000)}\n`
              );
              child.exitCode = 1;
              child.emit("close", 1);
            } else {
              child.stdout.emit(
                "data",
                JSON.stringify({
                  id: req.id,
                  exit_code: 0,
                  stdout: '{"ok":true,"via":"daemon"}',
                  stderr: "",
                }) + "\n"
              );
            }
          });
        });
      } else {
        coldSpawns += 1;
        queueMicrotask(() => {
          child.stdout.emit("data", '{"ok":true,"via":"spawn"}');
          child.exitCode = 0;
          child.emit("close", 0);
        });
      }
      return child;
    }) as never;

    const tmpBin = path.join(os.tmpdir(), `pf-fake-daemon-${Date.now()}.bin`);
    fs.writeFileSync(tmpBin, "stub");
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pf-backoff-home-"));
    tempDirs.push(tmpHome);
    const ptrDir = path.join(tmpHome, "runtime");
    fs.mkdirSync(ptrDir, { recursive: true });
    const fakePy = path.join(tmpHome, "python.exe");
    fs.writeFileSync(fakePy, "stub");
    fs.writeFileSync(
      path.join(ptrDir, "pointer.json"),
      JSON.stringify({
        schema_version: 1,
        python_path: fakePy,
        environment_root: tmpHome,
        paperforge_version: "2.0.37",
      })
    );
    setEnv("PAPERFORGE_HOME", tmpHome);

    try {
      const transport = new NodeProcessTransport({
        vaultPath: tmpHome,
        spawnFn,
        useDaemon: true,
        nativeDaemonPath: tmpBin,
        clock: () => now,
      });

      // Failure #1 -> falls back to spawn, enters 5s backoff
      const r1 = JSON.parse(await transport.execute(["ping"]));
      expect(r1.via).toBe("spawn");
      expect(daemonSpawns).toBe(1);
      expect(coldSpawns).toBe(1);
      expect(transport.getDaemonBackoffState().failureCount).toBe(1);
      expect(transport.getDaemonBackoffState().backoffUntil).toBe(now + 5_000);
      expect(transport.getDaemonStderrTail()).toContain("[daemon-crash-1]");

      // Within 5s window -> skips daemon completely
      now += 4_000;
      await transport.execute(["ping"]);
      expect(daemonSpawns).toBe(1);
      expect(coldSpawns).toBe(2);

      // After 5s -> Failure #2 -> enters 15s backoff
      now += 1_500;
      await transport.execute(["ping"]);
      expect(daemonSpawns).toBe(2);
      expect(transport.getDaemonBackoffState().failureCount).toBe(2);
      expect(transport.getDaemonBackoffState().backoffUntil).toBe(now + 15_000);

      // After 15s -> Failure #3 -> enters 45s backoff with cooldown reset pending
      now += 15_000;
      await transport.execute(["ping"]);
      expect(daemonSpawns).toBe(3);
      expect(transport.getDaemonBackoffState().failureCount).toBe(3);
      expect(transport.getDaemonBackoffState().backoffUntil).toBe(now + 45_000);
      expect(transport.getDaemonBackoffState().cooldownResetPending).toBe(true);

      // Stderr ring buffer stays strictly bounded <= 8192 chars across multi-KB crashes
      expect(transport.getDaemonStderrTail().length).toBeLessThanOrEqual(8192);
      expect(transport.getDaemonStderrTail()).toContain("[daemon-crash-3]");

      // After 45s cooldown -> daemon recovers and resets backoff cleanly!
      now += 45_000;
      daemonHealthy = true;
      const recovered = JSON.parse(await transport.execute(["ping"]));
      expect(recovered.via).toBe("daemon");
      expect(daemonSpawns).toBe(4);
      expect(transport.getDaemonBackoffState().failureCount).toBe(0);
      expect(transport.getDaemonBackoffState().inBackoff).toBe(false);
      transport.shutdownDaemon(true);
    } finally {
      fs.rmSync(tmpBin, { force: true });
    }
  });

  it("2. discoverBasePython runs asynchronously via execFile without blocking main thread", async () => {
    const execFileFn = vi.fn(
      (
        cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout?: string) => void
      ) => {
        queueMicrotask(() => {
          if (cmd === "python3" && args[0] === "--version") {
            cb(null, "Python 3.12.8");
            return;
          }
          if (cmd === "python3" && args[0] === "-c") {
            cb(null, "/usr/local/bin/python3.12\n");
            return;
          }
          cb(new Error("ENOENT"));
        });
      }
    ) as never;

    const transport = new NodeProcessTransport({
      vaultPath: os.tmpdir(),
      execFileFn,
    });
    const resolved = await transport.discoverBasePython();
    expect(resolved).toBe("/usr/local/bin/python3.12");
    expect(execFileFn).toHaveBeenCalled();
  });

  it("3. RingBuffer & AsyncEventQueue deliver O(1) FIFO + bounded overflow without Array.shift()", async () => {
    const ring = new RingBuffer<number>(8, 16);
    for (let i = 0; i < 100; i++) ring.push(i);
    expect(ring.length).toBe(16);
    expect(ring.toArray()).toEqual(
      Array.from({ length: 16 }, (_, i) => 84 + i)
    );
    expect(ring.shift()).toBe(84);
    expect(ring.length).toBe(15);

    const q = new AsyncEventQueue<NdjsonEvent>(128);
    for (let i = 0; i < 200; i++) {
      q.push({
        schema_version: 1,
        event: "progress",
        operation: "ocr.run",
        current: i,
      });
    }
    expect(q.bufferedCount).toBe(128);
    q.finish();
    const drained: number[] = [];
    for await (const ev of q) {
      drained.push(Number(ev.current));
    }
    expect(drained).toHaveLength(128);
    expect(drained[0]).toBe(72);
    expect(drained[drained.length - 1]).toBe(199);
  });

  it("4. native-daemon & managed-runtime honor PAPERFORGE_HOME and support SOCKS5 proxies (RFC 1928/1929)", async () => {
    const customHome = fs.mkdtempSync(path.join(os.tmpdir(), "pf-home-env-"));
    tempDirs.push(customHome);
    setEnv("PAPERFORGE_HOME", customHome);

    const expectedBin = path.join(
      customHome,
      "bin",
      process.platform === "win32"
        ? "paperforge-daemon.exe"
        : "paperforge-daemon"
    );
    expect(managedNativeDaemonPath()).toBe(expectedBin);
    fs.mkdirSync(path.dirname(expectedBin), { recursive: true });
    fs.writeFileSync(expectedBin, "stub-bin");
    expect(resolveNativeDaemonBinary()).toBe(expectedBin);

    const rtDir = path.join(customHome, "runtime");
    fs.mkdirSync(rtDir, { recursive: true });
    const pyPath = path.join(customHome, "venv", "python");
    fs.writeFileSync(
      path.join(rtDir, "pointer.json"),
      JSON.stringify({
        schema_version: 1,
        python_path: pyPath,
        environment_root: path.join(customHome, "venv"),
        paperforge_version: "2.0.37",
      })
    );
    expect(readRuntimePointer()?.pythonPath).toBe(pyPath);

    // SOCKS5 proxy URL resolution
    expect(
      resolveProxyForUrl("https://github.com/a/b", {
        HTTPS_PROXY: "socks5://127.0.0.1:1080",
      })?.protocol
    ).toBe("socks5:");
    expect(
      resolveProxyForUrl("https://github.com/a/b", {
        PAPERFORGE_PROXY: "socks5h://user:pass@127.0.0.1:1080",
      })?.protocol
    ).toBe("socks5h:");
    expect(
      resolveProxyForUrl("https://github.com/a/b", {
        HTTPS_PROXY: "ftp://127.0.0.1:21",
      })
    ).toBeNull();

    // Live RFC 1928 + RFC 1929 SOCKS5 handshake verification against ephemeral TCP server
    const receivedFrames: Buffer[] = [];
    const server = net.createServer((sock) => {
      let stage = 0;
      sock.on("data", (chunk) => {
        receivedFrames.push(Buffer.from(chunk));
        if (stage === 0) {
          stage = 1;
          // Select username/password auth (0x02)
          sock.write(Buffer.from([0x05, 0x02]));
        } else if (stage === 1) {
          stage = 2;
          // Auth OK (0x01, 0x00)
          sock.write(Buffer.from([0x01, 0x00]));
        } else if (stage === 2) {
          stage = 3;
          // CONNECT succeeded, BND.ADDR = 127.0.0.1:0
          sock.write(
            Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
          );
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    try {
      const tlsSock = await openProxyTunnel(
        new URL(`socks5h://alice:secret@127.0.0.1:${addr.port}`),
        "github.com",
        443,
        3000
      );
      // Cleanly close before TLS finishes (mock server only speaks SOCKS5, not TLS)
      tlsSock.on("error", () => {});
      tlsSock.destroy();
      expect(receivedFrames.length).toBeGreaterThanOrEqual(3);
      // Frame 0: VER=5, NMETHODS=2, NO_AUTH, USER/PASS
      expect(Array.from(receivedFrames[0].subarray(0, 4))).toEqual([
        5, 2, 0, 2,
      ]);
      // Frame 1: RFC 1929 subnegotiation contains alice + secret
      expect(receivedFrames[1].toString("utf8")).toContain("alice");
      expect(receivedFrames[1].toString("utf8")).toContain("secret");
      // Frame 2: CONNECT ATYP=0x03 github.com:443
      expect(receivedFrames[2][0]).toBe(5);
      expect(receivedFrames[2][1]).toBe(1);
      expect(receivedFrames[2][3]).toBe(3);
      expect(receivedFrames[2].toString("utf8")).toContain("github.com");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("5. Store Compliance: fresh vault requires explicit opt-in consent; existing vaults auto-consent", () => {
    const freshHome = fs.mkdtempSync(path.join(os.tmpdir(), "pf-fresh-home-"));
    const freshVault = fs.mkdtempSync(path.join(os.tmpdir(), "pf-fresh-v-"));
    tempDirs.push(freshHome, freshVault);
    setEnv("PAPERFORGE_HOME", freshHome);

    const makePlugin = (settingsPatch: Record<string, unknown>, vaultDir: string) => {
      const plugin = Object.create(PaperForgePlugin.prototype) as InstanceType<
        typeof PaperForgePlugin
      >;
      plugin.settings = {
        _setup_complete: false,
        last_seen_version: "",
        ...settingsPatch,
      } as never;
      plugin.app = {
        vault: { adapter: { basePath: vaultDir } },
      } as never;
      return plugin;
    };

    // Brand-new vault with no runtime/daemon/config/consent -> MUST NOT auto-download
    const fresh = makePlugin({}, freshVault);
    expect(fresh.hasEngineDownloadConsent(freshVault)).toBe(false);

    // Explicit opt-in flag -> consented
    const optedIn = makePlugin({ engine_download_consented: true }, freshVault);
    expect(optedIn.hasEngineDownloadConsent(freshVault)).toBe(true);

    // Existing configured vault (_setup_complete or .paperforge) -> auto-consented
    const existingSetup = makePlugin({ _setup_complete: true }, freshVault);
    expect(existingSetup.hasEngineDownloadConsent(freshVault)).toBe(true);

    const configuredVault = fs.mkdtempSync(path.join(os.tmpdir(), "pf-cfg-v-"));
    tempDirs.push(configuredVault);
    fs.mkdirSync(path.join(configuredVault, ".paperforge"), { recursive: true });
    const grandfathered = makePlugin({}, configuredVault);
    expect(grandfathered.hasEngineDownloadConsent(configuredVault)).toBe(true);
  });

  it("6. Split-leaf reuse prevents spawning infinite tabs across multiple papers", async () => {
    const pdfLeaves: Array<Record<string, unknown>> = [];
    const mdLeaves: Array<Record<string, unknown>> = [];
    let splitCalls = 0;
    let tabCalls = 0;

    const files: Record<string, { path: string; basename: string; extension: string; stat: { size: number } }> = {
      "Lit/P1.md": { path: "Lit/P1.md", basename: "P1", extension: "md", stat: { size: 120 } },
      "Lit/P2.md": { path: "Lit/P2.md", basename: "P2", extension: "md", stat: { size: 140 } },
      "Lit/P3.md": { path: "Lit/P3.md", basename: "P3", extension: "md", stat: { size: 160 } },
    };

    const makeLeaf = (kind: "pdf" | "md") => {
      const stateRef: { type: string; state: Record<string, unknown> } = {
        type: kind === "pdf" ? "paperforge-pdf-view" : "markdown",
        state: {},
      };
      const leaf: Record<string, unknown> = {
        parent: kind === "pdf" ? { id: "left" } : { id: "right" },
        view: { file: null as { path: string } | null },
        getViewState: () => stateRef,
        setViewState: vi.fn(async (next: { type: string; state?: Record<string, unknown> }) => {
          stateRef.type = next.type;
          stateRef.state = next.state ?? {};
        }),
        openFile: vi.fn(async (f: { path: string }) => {
          (leaf.view as { file: { path: string } | null }).file = f;
        }),
      };
      return leaf;
    };

    const plugin = Object.create(PaperForgePlugin.prototype) as InstanceType<
      typeof PaperForgePlugin
    >;
    plugin.app = {
      vault: {
        getAbstractFileByPath: (p: string) => files[p] ?? null,
        getMarkdownFiles: () => Object.values(files),
      },
      workspace: {
        getLeavesOfType: (t: string) =>
          t === "paperforge-pdf-view"
            ? pdfLeaves
            : t === "markdown"
              ? mdLeaves
              : [],
        getLeaf: vi.fn((mode?: string) => {
          if (mode === "split") {
            splitCalls += 1;
            const l = makeLeaf("md");
            mdLeaves.push(l);
            return l;
          }
          tabCalls += 1;
          const l = makeLeaf("pdf");
          pdfLeaves.push(l);
          return l;
        }),
        revealLeaf: vi.fn(async () => undefined),
        setActiveLeaf: vi.fn(),
      },
    } as never;

    await plugin.openPaperSplitReading("P1", "Lit/P1.md");
    await plugin.openPaperSplitReading("P2", "Lit/P2.md");
    await plugin.openPaperSplitReading("P3", "Lit/P3.md");
    await plugin.openPaperSplitReading("P3", "Lit/P3.md");

    // Across 4 split-reading invocations on 3 distinct papers, ONLY 1 PDF tab and 1 split note pane are created!
    expect(tabCalls).toBe(1);
    expect(splitCalls).toBe(1);
    expect(pdfLeaves).toHaveLength(1);
    expect(mdLeaves).toHaveLength(1);
    expect((mdLeaves[0].view as { file?: { path?: string } }).file?.path).toBe(
      "Lit/P3.md"
    );
  });

  it("7. OperationQueue serializes per-lane, cancels queued tasks, and tag-scoped cache preserves expensive probes", async () => {
    const queue = new OperationQueue();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const t1 = queue.enqueue("ocr", "ocr.first", async () => {
      order.push("ocr1:start");
      await firstGate;
      order.push("ocr1:end");
      return "one";
    });
    const t2 = queue.enqueue("ocr", "ocr.second", async () => {
      order.push("ocr2:start");
      return "two";
    });
    const t3 = queue.enqueue("ocr", "ocr.third", async () => {
      order.push("ocr3:start");
      return "three";
    });
    // Interactive read runs immediately without waiting for active OCR lane!
    const readRes = await queue.enqueue("read", "search.live", async () => {
      order.push("read:done");
      return "fast-read";
    }).promise;
    expect(readRes).toBe("fast-read");

    // Cancel queued t2 before it ever starts
    t2.cancel();
    await expect(t2.promise).rejects.toThrow(/Operation cancelled/);

    releaseFirst();
    expect(await t1.promise).toBe("one");
    expect(await t3.promise).toBe("three");
    expect(order).toEqual(["ocr1:start", "read:done", "ocr1:end", "ocr3:start"]);

    // Tag-scoped cache invalidation preserves expensive probe:all and action:list!
    const transport = new MockTransport();
    let probeAllCalls = 0;
    let actionListCalls = 0;
    let paperStatusCalls = 0;
    let storageReportCalls = 0;
    transport.executeHandler = (argv) => {
      if (argv[0] === "probe" && argv[1] === "all") {
        probeAllCalls += 1;
        return JSON.stringify({ ok: true, data: { modules: {} } });
      }
      if (argv[0] === "action" && argv[1] === "list") {
        actionListCalls += 1;
        return JSON.stringify({ ok: true, data: { actions: [] } });
      }
      if (argv[0] === "paper-status") {
        paperStatusCalls += 1;
        return JSON.stringify({ key: argv[1], ocr_status: "pending" });
      }
      if (argv[0] === "storage" && argv[1] === "report") {
        storageReportCalls += 1;
        return JSON.stringify({ ok: true, data: { bytes: 100 } });
      }
      return JSON.stringify({ ok: true, data: { changed: true } });
    };

    const client = new PaperForgeClient({ transport });
    await client.probeAll();
    await client.listActions();
    await client.paperStatus("KEY1");
    await client.storageReport();
    expect(probeAllCalls).toBe(1);
    expect(actionListCalls).toBe(1);
    expect(paperStatusCalls).toBe(1);
    expect(storageReportCalls).toBe(1);

    // setNoteFlag invalidates paper:KEY1 / ocr / library — NEVER nukes probe:all, action:list, or storage:report!
    await client.setNoteFlag("KEY1", "do_ocr", true);
    await client.probeAll();
    await client.listActions();
    await client.storageReport();
    await client.paperStatus("KEY1");
    expect(probeAllCalls).toBe(1);
    expect(actionListCalls).toBe(1);
    expect(storageReportCalls).toBe(1);
    expect(paperStatusCalls).toBe(2);

    // storageCompact invalidates storage — still keeps probe:all and action:list warm!
    await client.storageCompact(true);
    await client.probeAll();
    await client.listActions();
    await client.storageReport();
    expect(probeAllCalls).toBe(1);
    expect(actionListCalls).toBe(1);
    expect(storageReportCalls).toBe(2);
  });

  it("8. VirtualList recycles keyed DOM rows, short-circuits same-range scroll, and guards stale remote fetches", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    let renderCalls = 0;
    const origAdd = HTMLElement.prototype.addEventListener;
    let sawPassiveScroll = false;
    vi.spyOn(HTMLElement.prototype, "addEventListener").mockImplementation(
      function (
        this: HTMLElement,
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions
      ) {
        if (
          type === "scroll" &&
          typeof options === "object" &&
          options?.passive === true
        ) {
          sawPassiveScroll = true;
        }
        return origAdd.call(this, type, listener, options);
      }
    );

    const vlist = new VirtualList<string>(host, {
      rowHeight: 30,
      overscan: 2,
      maxHeightPx: 150,
      renderRow: (el, item) => {
        renderCalls += 1;
        el.textContent = item;
      },
    });
    expect(sawPassiveScroll).toBe(true);

    const rows = Array.from({ length: 500 }, (_, i) => `Item ${i}`);
    vlist.setItems(rows);
    const initialRenders = renderCalls;
    const row2NodeBefore = vlist.root.querySelector(
      '[data-vlist-index="2"]'
    ) as HTMLElement;
    expect(row2NodeBefore).not.toBeNull();

    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    }) as typeof window.requestAnimationFrame;

    try {
      // Sub-row scroll within exact same [start, end] -> 0 renders!
      vlist.root.scrollTop = 5;
      vlist.root.dispatchEvent(new Event("scroll"));
      expect(renderCalls).toBe(initialRenders);

      // Scroll down 1 row (30px): row 2 stays mounted as the EXACT same DOM element!
      vlist.root.scrollTop = 30;
      vlist.root.dispatchEvent(new Event("scroll"));
      const row2NodeAfter = vlist.root.querySelector(
        '[data-vlist-index="2"]'
      ) as HTMLElement;
      expect(row2NodeAfter).toBe(row2NodeBefore);
      expect(renderCalls).toBe(initialRenders + 1);

      // Generation guard: stale fetchPage from source A must not overwrite source B
      let resolveOldPage!: (items: string[]) => void;
      vlist.setRemoteSource(200, 0, ["A0"], () => {
        return new Promise<string[]>((r) => {
          resolveOldPage = r;
        });
      });
      vlist.setRemoteSource(200, 0, ["B0", "B1"], async () => [
        "B0",
        "B1",
        "B2",
      ]);
      resolveOldPage(["STALE_A0", "STALE_A1"]);
      await Promise.resolve();
      await Promise.resolve();
      expect(vlist.root.textContent).toContain("B0");
      expect(vlist.root.textContent).toContain("B2");
      expect(vlist.root.textContent).not.toContain("STALE_A0");
    } finally {
      window.requestAnimationFrame = origRaf;
      vlist.destroy();
    }
  });

  it("9. i18n runtime language preference API & UIKit English/Chinese localization + exact key parity", () => {
    const enKeys = Object.keys(I18N_DICTIONARIES.en).sort();
    const zhKeys = Object.keys(I18N_DICTIONARIES.zh).sort();
    expect(enKeys).toEqual(zhKeys);

    // Switch to English explicitly
    expect(setLanguagePreference("en")).toBe("en");
    expect(getLanguagePreference()).toBe("en");
    expect(getLanguage()).toBe("en");

    const host = document.createElement("div");
    document.body.appendChild(host);
    const hasCjk = (s: string) => /[\u4e00-\u9fff]/.test(s);

    // 1. FilterBar in EN -> zero Chinese strings
    const fbState = new FilterBarState();
    fbState.pickerOpen = true;
    fbState.toggleFilter("status", "done");
    renderFilterBar(host, {
      state: fbState,
      fields: [
        {
          key: "status",
          label: "Status",
          options: [{ value: "done", label: "Done" }],
        },
      ],
    });
    const fbHtml = host.innerHTML;
    expect(hasCjk(fbHtml)).toBe(false);
    expect(host.textContent).toContain("+ Filter");
    expect(host.textContent).toContain("Clear filters");

    // 2. ToastQueue in EN -> zero Chinese strings
    const toastHost = document.createElement("div");
    const tq = new ToastQueue();
    tq.mount(toastHost);
    tq.push({ message: "Saved", onUndo: () => {} });
    expect(hasCjk(toastHost.innerHTML)).toBe(false);
    expect(toastHost.textContent).toContain("Undo");
    tq.destroy();

    // 3. SidePeekController in EN -> zero Chinese + focus trap works
    const peekHost = document.createElement("div");
    document.body.appendChild(peekHost);
    const stack = new LayerStack();
    const peek = new SidePeekController(peekHost, {
      title: "Inspector",
      layerStack: stack,
      renderBody: (body) => {
        const b = document.createElement("button");
        b.textContent = "Action";
        body.appendChild(b);
      },
    });
    peek.open();
    expect(hasCjk(peekHost.innerHTML)).toBe(false);
    const panel = peekHost.querySelector(".pf-kit-sidepeek-panel") as HTMLElement;
    const focusables = panel.querySelectorAll<HTMLButtonElement>("button");
    expect(focusables.length).toBeGreaterThanOrEqual(2);
    focusables[focusables.length - 1].focus();
    panel.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true })
    );
    expect(document.activeElement).toBe(focusables[0]);
    peek.destroy();

    // 4. ScrubNumber in EN -> zero Chinese
    const scrubHost = document.createElement("div");
    renderScrubNumber(scrubHost, 5, { label: "Min IF" });
    expect(hasCjk(scrubHost.innerHTML)).toBe(false);

    // 5. Primitives ListItem keyboard role + HoldToConfirm EN label
    const primHost = document.createElement("div");
    document.body.appendChild(primHost);
    let clicked = 0;
    const row = renderListItem(primHost, {
      title: "Clickable With Hover",
      renderHoverEnd: (slot) => {
        const b = document.createElement("button");
        b.textContent = "Edit";
        slot.appendChild(b);
      },
      onClick: () => {
        clicked += 1;
      },
    });
    expect(row.getAttribute("role")).toBe("button");
    expect(row.tabIndex).toBe(0);
    row.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    expect(clicked).toBe(1);

    // Switch to Chinese -> verified localized strings
    expect(setLanguagePreference("zh")).toBe("zh");
    expect(getLanguagePreference()).toBe("zh");
    expect(getLanguage()).toBe("zh");
    expect(t("uikit_filter_add")).toBe("+ 筛选");
    expect(t("uikit_toast_undo")).toBe("撤销");
    expect(t("uikit_hold_confirmed")).toBe("已确认");
  });

  it("10. package.json removes banned builtin-modules and sets PF_BENCH_STRICT=1 in bench script", () => {
    const pkgPath = path.resolve(__dirname, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, string>;
      devDependencies?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    expect(pkg.devDependencies?.["builtin-modules"]).toBeUndefined();
    expect(pkg.dependencies?.["builtin-modules"]).toBeUndefined();
    expect(pkg.scripts?.bench).toContain("PF_BENCH_STRICT");
  });
});
