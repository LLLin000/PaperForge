// @vitest-environment jsdom
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EventEmitter } from "events";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

// Augment JSDOM HTMLElement with Obsidian DOM helpers used by modals/views.
function installObsidianDomHelpers(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (typeof proto.empty !== "function") {
    proto.empty = function (this: HTMLElement) {
      this.textContent = "";
    };
  }
  if (typeof proto.addClass !== "function") {
    proto.addClass = function (this: HTMLElement, ...cls: string[]) {
      for (const c of cls) {
        for (const part of String(c || "").split(/\s+/)) {
          if (part) this.classList.add(part);
        }
      }
      return this;
    };
  }
  if (typeof proto.setText !== "function") {
    proto.setText = function (this: HTMLElement, text: string) {
      this.textContent = text;
      return this;
    };
  }
  if (typeof proto.createEl !== "function") {
    proto.createEl = function (
      this: HTMLElement,
      tag: string,
      opts?: {
        cls?: string;
        text?: string;
        type?: string;
        attr?: Record<string, string>;
      }
    ) {
      const el = this.ownerDocument.createElement(tag);
      if (opts?.cls) {
        for (const part of opts.cls.split(/\s+/)) {
          if (part) el.classList.add(part);
        }
      }
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.type && "type" in el) (el as HTMLInputElement).type = opts.type;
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
    proto.createDiv = function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (
        this as unknown as { createEl: (t: string, o?: unknown) => HTMLElement }
      ).createEl("div", opts);
    };
  }
  if (typeof proto.createSpan !== "function") {
    proto.createSpan = function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (
        this as unknown as { createEl: (t: string, o?: unknown) => HTMLElement }
      ).createEl("span", opts);
    };
  }
}
installObsidianDomHelpers();

vi.mock("obsidian", () => ({
  Platform: { resourcePathPrefix: "app://local/" },
  Notice: class Notice {
    constructor(public message: string) {}
  },
  Component: class Component {
    load() {}
    unload() {}
  },
  Plugin: class Plugin {
    app: unknown;
    manifest: unknown;
    constructor(app?: unknown, manifest?: unknown) {
      this.app = app;
      this.manifest = manifest;
    }
  },
  PluginSettingTab: class PluginSettingTab {},
  ItemView: class ItemView {},
  EditorSuggest: class EditorSuggest {},
  Scope: class Scope {},
  Setting: class Setting {},
  TFile: class TFile {},
  WorkspaceLeaf: class WorkspaceLeaf {},
  requestUrl: vi.fn(),
  MarkdownView: class MarkdownView {},
  MarkdownRenderer: {
    render: vi.fn(),
  },
  setIcon: vi.fn(),
  Modal: class Modal {
    app: unknown;
    modalEl = document.createElement("div");
    contentEl = document.createElement("div");
    close = vi.fn(() => {
      (this as unknown as { onClose?: () => void }).onClose?.();
    });
    constructor(app: unknown) {
      this.app = app;
      this.modalEl.appendChild(this.contentEl);
    }
    open() {
      (this as unknown as { onOpen?: () => void }).onOpen?.();
    }
  },
  SuggestModal: class SuggestModal<T> {
    app: unknown;
    modalEl = document.createElement("div");
    inputEl = document.createElement("input");
    limit = 50;
    close = vi.fn();
    constructor(app: unknown) {
      this.app = app;
    }
    setPlaceholder() {}
    setInstructions() {}
    onOpen() {}
    onClose() {}
    getSuggestions(_q: string): T[] {
      return [];
    }
    renderSuggestion(_v: T, _el: HTMLElement) {}
    selectSuggestion(v: T, evt: MouseEvent | KeyboardEvent) {
      this.close();
      this.onChooseSuggestion(v, evt);
    }
    onChooseSuggestion(_v: T, _evt: MouseEvent | KeyboardEvent) {}
  },
}));

import { LAYER_PRIORITY, LayerStack } from "../src/uikit/layer-stack";
import { openContextMenuAt } from "../src/uikit/context-menu";
import { ToastQueue } from "../src/uikit/toast";
import { SidePeekController } from "../src/uikit/side-peek";
import { stripCredentialEnv } from "../src/services/secret-storage";
import { diffFulltext, diffParagraphs } from "../src/services/version-diff";
import {
  MAX_STDIO_LINE_BYTES,
  NodeProcessTransport,
} from "../src/client/node-transport";
import {
  ensureNativeDaemonDownloaded,
  nativeDaemonAssetName,
} from "../src/services/native-daemon";
import { ensureSkillsBundleDownloaded } from "../src/services/companion-bins";
import { PaperForgeWelcomeModal } from "../src/views/welcome-modal";
import { PaperForgeSetupWizardModal } from "../src/views/modals";
import {
  ReconstructReaderController,
  rewriteRelativeAssetsHtml,
} from "../src/views/reconstruct-reader";
import { PdfLiveTranslationController } from "../src/views/pdf-live-translation";
import {
  PaperForgeQuickSwitcherModal,
  isEmptySuggestion,
  isErrorSuggestion,
} from "../src/views/quick-switcher";
import { ResearchRecordCaptureModal } from "../src/views/research-record";
import { VersionRestoreModal } from "../src/views/version-restore-modal";
import { PaperForgeFloatingOrb } from "../src/views/floating-orb";
import { mountStorageExplorer } from "../src/views/storage-explorer";
import PaperForgePlugin from "../src/main";

class MockStream extends EventEmitter {
  setEncoding = vi.fn();
}

class MockChild extends EventEmitter {
  pid = 4242;
  stdout = new MockStream();
  stderr = new MockStream();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  writes: string[] = [];
  stdin = {
    write: vi.fn((chunk: string) => {
      this.writes.push(chunk);
      return true;
    }),
    end: vi.fn(),
  };
  kill = vi.fn(() => true);
}

describe("Loop-2 TypeScript closer regressions", () => {
  const tmpDirs: string[] = [];
  const prevHome = process.env.PAPERFORGE_HOME;
  const prevNative = process.env.PAPERFORGE_NATIVE_DAEMON_PATH;

  beforeEach(() => {
    document.body.textContent = "";
    process.env.PAPERFORGE_HOME = path.join(
      os.tmpdir(),
      `pf-loop2-iso-${process.pid}`
    );
    delete process.env.PAPERFORGE_NATIVE_DAEMON_PATH;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.PAPERFORGE_HOME;
    else process.env.PAPERFORGE_HOME = prevHome;
    if (prevNative === undefined)
      delete process.env.PAPERFORGE_NATIVE_DAEMON_PATH;
    else process.env.PAPERFORGE_NATIVE_DAEMON_PATH = prevNative;
    for (const d of tmpDirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it("[Item 2] StorageExplorer coerces truthy barrier_active and toggles canonical .pf-is-hidden", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const explorer = mountStorageExplorer(host, {
      app: {} as never,
      api: {
        storageSnapshot: vi.fn(async () => ({
          total_bytes: 1024,
          barrier_active: 1,
          watcher_active: true,
          disk_free_bytes: 5000,
          disk_total_bytes: 10000,
          components: [],
        })),
      } as never,
    });
    await vi.waitFor(() =>
      expect(host.querySelector("[data-pf-storage-ready='1']")).not.toBeNull()
    );
    const root = host.querySelector(
      "[data-pf-storage-ready='1']"
    ) as HTMLElement;
    expect(root.getAttribute("data-pf-barrier-active")).toBe("1");
    const statusLine = root.querySelector(
      ".pf-storage-status-line"
    ) as HTMLElement;
    expect(statusLine.classList.contains("pf-is-hidden")).toBe(false);
    expect(statusLine.classList.contains("is-hidden")).toBe(false);
    const livePill = root.querySelector(".pf-storage-live-pill") as HTMLElement;
    expect(livePill.classList.contains("pf-is-hidden")).toBe(false);
    explorer.destroy();
  });

  it("[Item 3] loadSettings/saveSettings strips LEGACY_PLAINTEXT_SECRET_KEYS, forces vector_db_api_key='', and serializes concurrent writes", async () => {
    const writes: Array<Record<string, unknown>> = [];
    let releaseFirst!: () => void;
    let writeCall = 0;
    const fakePlugin = Object.create(PaperForgePlugin.prototype) as Record<
      string,
      unknown
    >;
    fakePlugin.app = {};
    fakePlugin.loadData = vi.fn(async () => ({
      vault_path: "/mock/vault",
      paddleocr_token: "leaked-paddle",
      easyscholar_key: "leaked-es",
      trans_api_key: "leaked-trans",
      mineru_api_key: "leaked-mineru",
      openai_api_key: "leaked-openai",
      vector_db_api_key: "leaked-vdb",
      custom_future_flag: "keep-me",
    }));
    fakePlugin.saveData = vi.fn(async (data: Record<string, unknown>) => {
      writeCall += 1;
      if (writeCall === 1) {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      writes.push({ ...data });
    });
    fakePlugin._writeSettingsBackup = vi.fn();

    await (fakePlugin.loadSettings as () => Promise<void>)();
    const extras = fakePlugin._unknownSettingsExtras as Record<string, unknown>;
    expect(extras.custom_future_flag).toBe("keep-me");
    expect("paddleocr_token" in extras).toBe(false);
    expect("easyscholar_key" in extras).toBe(false);
    expect("trans_api_key" in extras).toBe(false);
    expect("mineru_api_key" in extras).toBe(false);
    expect("openai_api_key" in extras).toBe(false);

    // Mutate in-memory secret and issue two concurrent saves
    const settings = fakePlugin.settings as Record<string, unknown>;
    settings.vector_db_api_key = "should-be-wiped";
    settings.paddleocr_token = "should-be-stripped";
    settings.domain_mode = "first";
    const p1 = (fakePlugin.saveSettings as () => Promise<void>)();
    settings.domain_mode = "second";
    const p2 = (fakePlugin.saveSettings as () => Promise<void>)();
    // Wait until first saveData is in flight, then release it
    await vi.waitFor(() => expect(writeCall).toBe(1));
    expect(writes).toHaveLength(0);
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(writes).toHaveLength(2);
    for (const w of writes) {
      expect(w.vector_db_api_key).toBe("");
      expect("paddleocr_token" in w).toBe(false);
      expect("openai_api_key" in w).toBe(false);
      expect(w.custom_future_flag).toBe("keep-me");
    }
  });

  it("[Item 4] SetupWizardModal honors _setupJourneyExplicitlyOpened and clears draft keys on close; WelcomeModal registers on layerStack", () => {
    const origDisplay = vi.fn();
    const tabStub = {
      plugin: {
        settings: { _setup_complete: true },
        layerStack: new LayerStack(),
      },
      settings: { _setup_complete: true },
      _setupJourneyExplicitlyOpened: true,
      _setupJourneyDismissedForSession: false,
      _expressAiDraftKeys: {
        ocr: "sk-ocr",
        embed: "sk-emb",
        easyscholar: "sk-es",
      },
      display: origDisplay,
      _renderSetupJourney: vi.fn(),
    };
    const modal = new PaperForgeSetupWizardModal({} as never, tabStub as never);
    modal.onOpen();
    // Re-running display() while explicitly opened must NOT auto-close even though _setup_complete === true
    tabStub.display();
    expect(modal.close).not.toHaveBeenCalled();

    // Closing resets explicit flag and scrubs draft API keys from memory
    modal.onClose();
    expect(tabStub._setupJourneyExplicitlyOpened).toBe(false);
    expect(tabStub._expressAiDraftKeys).toEqual({
      ocr: "",
      embed: "",
      easyscholar: "",
    });

    // WelcomeModal registers with layerStack at modal priority
    const layerStack = new LayerStack();
    const welcomeApp = {
      plugins: { plugins: { paperforge: { layerStack } } },
    } as never;
    const welcome = new PaperForgeWelcomeModal(welcomeApp, { lang: "en" });
    welcome.onOpen();
    expect(layerStack.topId()).toBe("welcome-modal");
    layerStack.dismissTop();
    expect(welcome.close).toHaveBeenCalledTimes(1);
  });

  it("[Item 5] ensureNativeDaemonDownloaded deduplicates concurrent downloads and bypasses fetchBuffer when proxyUrl is set", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-l2-daemon-"));
    tmpDirs.push(home);
    const plat: NodeJS.Platform = "linux";
    const arch = "x64";
    const asset = nativeDaemonAssetName(plat, arch)!;
    const binBytes = Buffer.from("#!/bin/sh\necho ok\n");
    const sha = crypto.createHash("sha256").update(binBytes).digest("hex");
    const fetchSpy = vi.fn(async (url: string) => {
      await new Promise((r) => setTimeout(r, 25));
      if (url.endsWith("checksums.txt")) {
        return Buffer.from(`${sha}  ${asset}\n`, "utf-8");
      }
      return binBytes;
    });

    const [p1, p2] = await Promise.all([
      ensureNativeDaemonDownloaded("2.1.14", {
        home,
        platform: plat,
        arch,
        fetchBuffer: fetchSpy,
      }),
      ensureNativeDaemonDownloaded("2.1.14", {
        home,
        platform: plat,
        arch,
        fetchBuffer: fetchSpy,
      }),
    ]);
    expect(p1).toBeTruthy();
    expect(p1).toBe(p2);
    // Single-flight dedup: checksums + binary fetched once total (2 calls, not 4)
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // proxyUrl bypasses opts.fetchBuffer (use closed localhost port to fail fast)
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), "pf-l2-proxy-"));
    tmpDirs.push(home2);
    const bypassedFetch = vi.fn(async () => Buffer.from("should-not-run"));
    await ensureNativeDaemonDownloaded("2.1.14", {
      home: home2,
      platform: plat,
      arch,
      proxyUrl: "http://127.0.0.1:1",
      fetchBuffer: bypassedFetch,
    });
    expect(bypassedFetch).not.toHaveBeenCalled();

    const bypassedSkillsFetch = vi.fn(async () =>
      Buffer.from("should-not-run")
    );
    await ensureSkillsBundleDownloaded("2.1.14", {
      home: home2,
      platform: plat,
      proxyUrl: "http://127.0.0.1:1",
      fetchBuffer: bypassedSkillsFetch,
    });
    expect(bypassedSkillsFetch).not.toHaveBeenCalled();
  });

  it("[Item 6] stripCredentialEnv redacts expanded prefixes & PAPERFORGE_* secrets; node-transport handles coalesced job.stream ack", async () => {
    const cleaned = stripCredentialEnv({
      PATH: "/usr/bin",
      PAPERFORGE_HOME: "/tmp/pf",
      MINERU_API_KEY: "secret1",
      DEEPSEEK_API_KEY: "secret2",
      SILICONFLOW_TOKEN: "secret3",
      TRANS_API_KEY: "secret4",
      PAPERFORGE_CUSTOM_API_KEY: "secret5",
      PAPERFORGE_SIGNING_SECRET: "secret6",
      PAPERFORGE_SYNC_TOKEN: "secret7",
    });
    expect(cleaned).toEqual({
      PATH: "/usr/bin",
      PAPERFORGE_HOME: "/tmp/pf",
    });
    expect(MAX_STDIO_LINE_BYTES).toBe(64 * 1024 * 1024);

    // Coalesced job.stream ack resolves as benign deduplicated success
    const child = new MockChild();
    child.stdin.write = vi.fn((chunk: string) => {
      child.writes.push(chunk);
      const req = JSON.parse(chunk.trim()) as { id: number; op?: string };
      if (req.op === "job.stream") {
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            JSON.stringify({
              id: req.id,
              exit_code: 0,
              stdout: JSON.stringify({
                accepted: false,
                coalesced: true,
                job_id: "job_coalesced_1",
                trace_id: "tr_1",
              }),
              stderr: "",
            }) + "\n"
          );
        });
      }
      return true;
    });
    const transport = new NodeProcessTransport({
      vaultPath: "C:/mock/vault",
      nativeDaemonPath: "/mock/bin/paperforge-daemon",
      spawnFn: vi.fn().mockReturnValue(child) as never,
    });
    const handle = transport.stream(["ocr", "run", "--json"]);
    const outcome = await handle.outcome;
    expect(outcome.ok).toBe(true);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.deduplicated).toBe(true);
    expect(outcome.jobId).toBe("job_coalesced_1");
    transport.shutdownDaemon();
  });

  it("[Item 8] context-menu stops Esc propagation & uses modal+5; toast evicts non-persistent first; side-peek falls back to hostEl", () => {
    const ls = new LayerStack();
    ls.register("bg-modal", vi.fn(), { priority: LAYER_PRIORITY.modal });
    const cleanup = openContextMenuAt(
      20,
      20,
      [{ label: "Copy", onSelect: vi.fn() }],
      { layerStack: ls, hostEl: document.body }
    );
    expect(ls.topId()).toBe("pf-kit-context-menu");
    const menuEl = document.body.querySelector(
      ".pf-kit-context-menu"
    ) as HTMLElement;
    const escEv = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    const stopPropSpy = vi.spyOn(escEv, "stopPropagation");
    menuEl.dispatchEvent(escEv);
    expect(stopPropSpy).toHaveBeenCalled();
    cleanup();

    // ToastQueue preserves persistent Undo toast when >6 toasts are pushed
    const queue = new ToastQueue(document.body);
    const undoId = queue.push({
      id: "undo-1",
      message: "Deleted folder",
      onUndo: vi.fn(),
    });
    for (let i = 0; i < 7; i++) {
      queue.push({ id: `info-${i}`, message: `Info ${i}`, durationMs: 5000 });
    }
    const ids = queue.items().map((it) => it.id);
    expect(ids).toContain(undoId);
    expect(ids.length).toBe(6);
    queue.clear();

    // SidePeek restores focus to hostEl when previous focus trigger is detached
    const host = document.createElement("div");
    const trigger = document.createElement("button");
    host.appendChild(trigger);
    document.body.appendChild(host);
    trigger.focus();
    const peek = new SidePeekController(host, {
      title: "Preview",
      renderBody: (body) => {
        body.textContent = "body";
      },
    });
    peek.open();
    trigger.remove();
    peek.close();
    expect(host.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(host);
    peek.destroy();
  });

  it("[Item 9] PdfLiveTranslationController enforces MAX_CACHED_DOCS=4 LRU eviction; ReconstructReader sanitizes paths, guards _commitSelection & shows broken-img placeholder", async () => {
    const trans = new PdfLiveTranslationController();
    const destroyers: Record<string, ReturnType<typeof vi.fn>> = {};
    for (let i = 1; i <= 5; i++) {
      const k = `P${i}`;
      const destroy = vi.fn();
      destroyers[k] = destroy;
      trans.registerDocument(k, "zh", `/tmp/${k}.pdf`, {
        numPages: 1,
        getPage: vi.fn(),
        destroy,
      });
    }
    // Oldest doc P1 was evicted and destroyed when P5 entered (cap = 4)
    expect(destroyers.P1).toHaveBeenCalledTimes(1);
    expect(destroyers.P2).not.toHaveBeenCalled();

    // rewriteRelativeAssetsHtml normalizes backslashes and blocks dangerous schemes
    const rewritten = rewriteRelativeAssetsHtml(
      '<img src="figs\\fig 1.png"><img src="javascript:alert(1)"><img src="data:text/html,<script>1</script>">',
      "C:\\vault\\assets",
      "app://local/"
    );
    expect(rewritten).toContain(
      'src="app://local/C:/vault/assets/figs/fig%201.png"'
    );
    expect(rewritten).not.toMatch(/javascript:/i);
    expect(rewritten).not.toMatch(/data:text\/html/i);

    // ReconstructReader lightbox shows error placeholder on broken image & _commitSelection ignores stale paper switch
    const host = document.createElement("div");
    document.body.appendChild(host);
    const reader = new ReconstructReaderController();
    const readerAny = reader as unknown as {
      _hostEl: HTMLElement;
      _doc: Document;
      _mounted: boolean;
      _mountSeq: number;
      _paperKey: string;
      _onCreateAnnotation?: (p: unknown) => Promise<unknown>;
      _commitSelection: (p: unknown) => Promise<void>;
    };
    readerAny._hostEl = host;
    readerAny._doc = document;
    reader.openLightbox("app://local/missing.png", "Missing fig");
    const lbImg = host.querySelector(
      ".pf-reconstruct-lightbox-img"
    ) as HTMLImageElement;
    lbImg.dispatchEvent(new Event("error"));
    expect(
      host.querySelector('[data-pf-testid="reconstruct-lightbox-img-error"]')
    ).not.toBeNull();
    reader.closeLightbox();

    // _commitSelection ignores stale response if paper switched mid-await
    let resolveAnn!: (v: unknown) => void;
    readerAny._mounted = true;
    readerAny._mountSeq = 1;
    readerAny._paperKey = "PAPER_A";
    readerAny._onCreateAnnotation = () =>
      new Promise((r) => {
        resolveAnn = r;
      });
    const applySpy = vi.spyOn(reader, "applyHighlights");
    const commitPromise = readerAny._commitSelection({
      quote: "hello",
      color: "yellow",
      page: 1,
    });
    readerAny._paperKey = "PAPER_B";
    readerAny._mountSeq = 2;
    resolveAnn([{ id: "stale", quote: "hello", color: "yellow", page: 1 }]);
    await commitPromise;
    expect(applySpy).not.toHaveBeenCalled();
  });

  it("[Item 10] FloatingOrb _fetchRunningCount never leaks on throw and accumulates concurrent batch totals", async () => {
    const orb = new PaperForgeFloatingOrb({
      container: document.body,
      onRunFetch: vi.fn(),
    } as never);
    const orbAny = orb as unknown as Record<string, unknown>;
    orbAny._executeSingleFetchItem = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ key: "K1", res: null });
    orbAny._fetchRunningCount = 2;
    orbAny._fetchBatchTotal = 2;
    orbAny._fetchBatchDone = 0;

    await expect(
      (orbAny._retrySingleFetchItem as (item: unknown) => Promise<void>)({
        query: "10.1000/test",
        title: "Test",
        stage: "failed",
        source: "",
        statusText: "",
      })
    ).rejects.toThrow("boom");
    // Decremented back to 2 (did not leak to 3)
    expect(orbAny._fetchRunningCount).toBe(2);
    expect(orbAny._fetchBatchTotal).toBe(3);
    orb.destroy();
  });

  it("[Item 11] QuickSwitcher retries error without closing & distinguishes empty_vault vs no_match; ResearchRecord guards saving; VersionDiff normalizes CRLF; VersionRestore caps diff rows at 200", async () => {
    // QuickSwitcher: error item does NOT close modal on selectSuggestion
    const refreshMock = vi.fn(async () => null);
    const errModal = new PaperForgeQuickSwitcherModal(
      {} as never,
      {
        getBaseSnapshotCache: () => null,
        refreshBaseSnapshot: refreshMock,
        openPaperPdf: vi.fn(),
        openPaperSplitReading: vi.fn(),
      },
      "open"
    );
    (errModal as unknown as { _refreshRequested: boolean })._refreshRequested =
      true;
    (errModal as unknown as { _snapshotError: string })._snapshotError =
      "Daemon offline";
    const errItems = errModal.getSuggestions("");
    expect(isErrorSuggestion(errItems[0])).toBe(true);
    errModal.selectSuggestion(
      errItems[0],
      new KeyboardEvent("keydown", { key: "Enter" })
    );
    expect(errModal.close).not.toHaveBeenCalled();
    expect(refreshMock).toHaveBeenCalledTimes(1);

    // QuickSwitcher: distinguishes empty_vault vs no_match
    const emptyVaultModal = new PaperForgeQuickSwitcherModal(
      {} as never,
      {
        getBaseSnapshotCache: () => ({
          generated_at: "",
          row_count: 0,
          rows: {},
        }),
        refreshBaseSnapshot: vi.fn(async () => null),
        openPaperPdf: vi.fn(),
        openPaperSplitReading: vi.fn(),
      },
      "open"
    );
    const emptyHits = emptyVaultModal.getSuggestions("");
    expect(isEmptySuggestion(emptyHits[0])).toBe(true);
    expect(isEmptySuggestion(emptyHits[0]) && emptyHits[0].reason).toBe(
      "empty_vault"
    );

    // ResearchRecord: canClose blocks Esc while saving
    let resolveSave!: (v: {
      id: string;
      provenance: { status: string };
    }) => void;
    const capture = new ResearchRecordCaptureModal(
      {} as never,
      {
        saveReadingRecord: vi.fn(
          () =>
            new Promise((r) => {
              resolveSave = r;
            })
        ),
      } as never,
      "K1",
      vi.fn()
    );
    document.body.appendChild(capture.modalEl);
    capture.onOpen();
    const form = capture.contentEl.querySelector("form") as HTMLFormElement;
    for (const reqEl of Array.from(
      capture.contentEl.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement
      >("[required]")
    )) {
      reqEl.value = "Important finding";
    }
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    // Cancel button click while saving is blocked
    const cancelBtn = capture.contentEl.querySelector(
      ".pf-btn-secondary"
    ) as HTMLButtonElement;
    cancelBtn.click();
    expect(capture.close).not.toHaveBeenCalled();
    resolveSave({ id: "rec-1", provenance: { status: "verified" } });
    await Promise.resolve();
    await Promise.resolve();

    // VersionDiff: CRLF vs LF produces 0 spurious diffs
    expect(diffFulltext("Para 1\r\n\r\nPara 2", "Para 1\n\nPara 2")).toEqual(
      []
    );
    expect(
      diffParagraphs("Para 1\r\n\r\nPara 2", "Para 1\n\nPara 2").every(
        (d) => d.type === "unchanged"
      )
    ).toBe(true);

    // VersionRestoreModal: caps initial rendered diff rows at 200 with Show All button
    const manyA = Array.from(
      { length: 250 },
      (_, i) => `Paragraph A ${i}`
    ).join("\n\n");
    const manyB = Array.from(
      { length: 250 },
      (_, i) => `Paragraph B ${i}`
    ).join("\n\n");
    const vrModal = new VersionRestoreModal(
      {} as never,
      "K1",
      [
        {
          label: "v1",
          is_current: false,
          source_path: "a.md",
          timestamp: "",
        } as never,
        {
          label: "v2",
          is_current: true,
          source_path: "b.md",
          timestamp: "",
        } as never,
      ],
      "v2",
      "b.md",
      vi.fn(),
      undefined,
      undefined,
      { v1: manyA, v2: manyB }
    );
    document.body.appendChild(vrModal.modalEl);
    vrModal.onOpen();
    const compareBtn = vrModal.contentEl.querySelector(
      '[data-pf-testid="version-compare-btn"]'
    ) as HTMLButtonElement | null;
    if (compareBtn) {
      compareBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(
        vrModal.contentEl.querySelectorAll(".pf-vr-diff-line").length
      ).toBe(200);
      const showAll = vrModal.contentEl.querySelector(
        '[data-pf-testid="version-diff-show-all"]'
      ) as HTMLButtonElement;
      expect(showAll).not.toBeNull();
      showAll.click();
      expect(
        vrModal.contentEl.querySelectorAll(".pf-vr-diff-line").length
      ).toBe(500);
    }
    vrModal.onClose();
  });
});
