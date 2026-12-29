// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const noticeCalls = vi.hoisted(() => [] as string[]);

vi.mock("obsidian", async (importOriginal) => ({
  ...(await importOriginal<typeof import("obsidian")>()),
  Notice: class {
    constructor(msg: string) {
      noticeCalls.push(String(msg));
    }
  },
}));

import { PaperForgeClient } from "../src/client/paperforge-client";
import {
  PaperForgeFloatingOrb,
  classifyFetchOutcome,
} from "../src/views/floating-orb";
import {
  isCanonicalFetchLoginWall,
  isCanonicalFetchSuccess,
} from "../src/views/paper-interactions";
import { renderV21FetchTab } from "../src/settings-v21-layout";
import { PaperForgeStatusView } from "../src/views/dashboard";
import { setLanguage } from "../src/i18n";

function makeRpcClient(rpcImpl: (payload: Record<string, unknown>) => Promise<string>) {
  const rpc = vi.fn(rpcImpl);
  const client = new PaperForgeClient({
    vaultPath: "/vault/demo",
    transport: {
      rpc,
      getVaultPath: () => "/vault/demo",
      execute: vi.fn(async () => ({ stdout: "{}", stderr: "", exitCode: 0 })),
    } as never,
  });
  return { client, rpc };
}

describe("Spec #2 (Fetch × WebVPN × Fuzzy Search × Single-Retry) Closed-Loop Regressions", () => {
  beforeEach(() => {
    noticeCalls.length = 0;
    setLanguage(undefined, "zh");
    document.body.innerHTML = "";
  });

  it("Frozen Contract: isCanonicalFetchSuccess and isCanonicalFetchLoginWall cover all canonical statuses", () => {
    for (const status of [
      "OK",
      "SUCCESS",
      "SUCCEEDED",
      "DOWNLOADED",
      "SAVED",
      "FETCHED",
      "CACHED",
      "COMPLETED",
      "WRITTEN",
      "FOUND_LOCAL",
      "FETCHED_OA",
      "FETCHED_CHROME_INSTITUTIONAL",
    ]) {
      expect(isCanonicalFetchSuccess({ fetch: { status } })).toBe(true);
      expect(isCanonicalFetchSuccess({ outcome: status })).toBe(true);
      expect(isCanonicalFetchSuccess({ code: status })).toBe(true);
    }
    expect(isCanonicalFetchSuccess({ pdf_downloaded: true })).toBe(true);
    expect(isCanonicalFetchSuccess({ local_pdf_archived: true })).toBe(true);
    expect(isCanonicalFetchSuccess({ ok: false, status: "OK" })).toBe(false);
    expect(isCanonicalFetchSuccess(null)).toBe(false);

    for (const status of [
      "WEBVPN_EXPIRED",
      "BLOCKED_BY_HOST",
      "MANUAL_REQUIRED",
      "NEEDS_LOGIN",
      "LOGIN_REQUIRED",
      "CAPTCHA_REQUIRED",
      "CHALLENGE_REQUIRED",
    ]) {
      expect(isCanonicalFetchLoginWall({ fetch: { status } })).toBe(true);
    }
    expect(isCanonicalFetchLoginWall({ fetch: { needs_login: true } })).toBe(true);
    expect(isCanonicalFetchLoginWall({ webvpn_expired: true })).toBe(true);
    expect(isCanonicalFetchLoginWall({ fetch: { status: "OK" } })).toBe(false);
  });

  it("GAP-FETCH-02 & GAP-FETCH-03: cold-open autoSubmit preserves orgFolderId and targetZoteroKey skips fuzzy search diversion", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const nativeFetchSearch = vi.fn(async () => ({
      query: "x",
      count: 0,
      elapsed_ms: 5,
      hits: [],
    }));
    const nativeFetchRun = vi.fn(async () => ({
      query: "Attention Is All You Need",
      auto_sync: false,
      synced: false,
      resolved_zotero_key: "ZKEY9999",
      fetch: { status: "SAVED", source: "PMC OA" },
    }));
    const onFetchBatchComplete = vi.fn(async () => ({
      resolvedKeys: ["ZKEY9999"],
      resolvedKeyByQuery: { "Attention Is All You Need": "ZKEY9999" },
      assignedFolderId: "proj-cold-42",
    }));

    const orb = new PaperForgeFloatingOrb({
      container,
      isZh: true,
      getClient: () =>
        ({
          nativeFetchStatus: vi.fn(async () => ({ available: true })),
          nativeFetchDiagnostics: vi.fn(async () => ({ available: true })),
          nativeFetchSearch,
          nativeFetchRun,
        }) as never,
      // Simulate cold open: orgTree hasn't resolved yet so <select> only has "" option
      getOrgTree: () => new Promise(() => {}),
      onFetchBatchComplete,
      onOpenPaper: vi.fn(),
    });

    orb.openTool("fetch", {
      orgFolderId: "proj-cold-42",
      prefillQueries: ["Attention Is All You Need"],
      autoSubmit: true,
      targetZoteroKey: "ZKEY9999",
    });

    await vi.waitFor(() => {
      expect(nativeFetchRun).toHaveBeenCalledTimes(1);
    });
    // Fuzzy title search MUST be skipped because targetZoteroKey was provided
    expect(nativeFetchSearch).not.toHaveBeenCalled();
    // Cold-open orgFolderId and targetZoteroKey are BOTH preserved!
    expect(nativeFetchRun).toHaveBeenCalledWith(
      "Attention Is All You Need",
      expect.objectContaining({
        orgFolderId: "proj-cold-42",
        targetZoteroKey: "ZKEY9999",
      })
    );

    // GAP-FETCH-09: onFetchBatchComplete backfill populates Open PDF button & project status text
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="floating-orb-fetch-row-open-pdf"]')
      ).not.toBeNull();
    });
    expect(
      container.querySelector(".pf-orb-fetch-row-stage")?.textContent
    ).toBe("已入库并归入项目");

    orb.destroy();
  });

  it("GAP-FETCH-04: client preserves structured RPC error_code/error_message and classifyFetchOutcome surfaces ERP + Settings CTA", async () => {
    const { client } = makeRpcClient(async (payload) => {
      if (payload.op === "native.fetch.run") {
        return JSON.stringify({
          ok: false,
          error: {
            code: "FETCH_UNAVAILABLE",
            message: "paperforge-fetch binary missing",
          },
        });
      }
      if (payload.op === "native.fetch.search") {
        return JSON.stringify({
          ok: false,
          error_code: "FETCH_UNAVAILABLE",
          error_message: "paperforge-fetch not installed",
        });
      }
      if (payload.op === "native.fetch.unlock") {
        return JSON.stringify({
          ok: false,
          error_code: "TIMEOUT",
          error_message: "Chrome unlock timed out",
        });
      }
      return "not-json";
    });

    const runRes = await client.nativeFetchRun("10.1000/abc");
    expect(runRes).not.toBeNull();
    expect(runRes?.ok).toBe(false);
    expect(runRes?.error_code).toBe("FETCH_UNAVAILABLE");
    expect(runRes?.error_message).toContain("binary missing");

    const classified = classifyFetchOutcome(runRes);
    expect(classified.stage).toBe("failed");
    expect(classified.needsSettingsCta).toBe(true);
    expect(classified.statusTextZh).toContain("文献抓取组件未安装");

    const searchRes = await client.nativeFetchSearch("attention");
    expect(searchRes?.ok).toBe(false);
    expect(searchRes?.error_code).toBe("FETCH_UNAVAILABLE");

    const unlockRes = await client.nativeFetchUnlock({
      doi: "10.1000/abc",
      wait: true,
    });
    expect(unlockRes?.ok).toBe(false);
    expect(unlockRes?.launched).toBe(false);
    expect(unlockRes?.error_code).toBe("TIMEOUT");
    expect(unlockRes?.error).toContain("timed out");
  });

  it("GAP-FETCH-06 & GAP-FETCH-10: Settings WebVPN polling does not self-amplify, and Proxy/Key save invalidates + re-checks + broadcasts", async () => {
    vi.useFakeTimers();
    try {
      const mount = document.createElement("div");
      document.body.appendChild(mount);

      let webvpnValid = false;
      const nativeFetchDiagnostics = vi.fn(async () => ({
        available: true,
        network_mode: webvpnValid ? "webvpn" : "webvpn_expired",
        school_id: "zju",
        webvpn_base: "https://webvpn.zju.edu.cn",
        webvpn_valid: webvpnValid,
        chrome_ready: true,
        details: { webvpn_state: webvpnValid ? "valid" : "expired" },
      }));
      const nativeFetchConfigure = vi.fn(async () => ({ ok: true }));
      const nativeFetchLogin = vi.fn(async () => ({
        launched: true,
        kind: "webvpn",
      }));

      const cleanups: Array<() => void> = [];
      const host = {
        app: {} as never,
        settings: { language: "zh" } as never,
        isZh: true,
        getClient: () =>
          ({
            nativeFetchDiagnostics,
            nativeFetchSchools: vi.fn(async () => ({ schools: [] })),
            nativeFetchConfigure,
            nativeFetchLogin,
          }) as never,
        saveSettings: vi.fn(async () => undefined),
        getCachedCollections: () => [],
        registerCleanup: (fn: () => void) => cleanups.push(fn),
      };

      renderV21FetchTab(mount, host as never);
      await vi.advanceTimersByTimeAsync(10);

      const broadcastSpy = vi.fn();
      window.addEventListener("paperforge:fetch-status-changed", broadcastSpy);

      // Click Chrome Login to start WebVPN polling
      const loginBtn = mount.querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-fetch-chrome-login-btn"]'
      );
      expect(loginBtn).not.toBeNull();
      loginBtn!.click();
      await vi.advanceTimersByTimeAsync(10);

      const diagCountBeforePoll = nativeFetchDiagnostics.mock.calls.length;
      broadcastSpy.mockClear();

      // Steady-state poll tick (still webvpn_valid: false) -> NO broadcast, 1 diag call (zero 3x amplification!)
      await vi.advanceTimersByTimeAsync(3100);
      expect(nativeFetchDiagnostics.mock.calls.length).toBe(
        diagCountBeforePoll + 1
      );
      expect(broadcastSpy).not.toHaveBeenCalled();

      // Now login completes -> transitions to webvpn_valid: true -> broadcasts ONCE & ignores own broadcast!
      webvpnValid = true;
      const beforeTransition = nativeFetchDiagnostics.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3100);
      expect(broadcastSpy).toHaveBeenCalledTimes(1);
      // Must NOT self-retrigger a second nativeFetchDiagnostics call on its own broadcast!
      expect(nativeFetchDiagnostics.mock.calls.length).toBe(
        beforeTransition + 1
      );

      // GAP-FETCH-10: saving Proxy triggers invalidate + runDiag(true) + broadcast
      broadcastSpy.mockClear();
      const diagBeforeProxy = nativeFetchDiagnostics.mock.calls.length;
      const proxyInput = mount.querySelector<HTMLInputElement>(
        '[data-pf-testid="v21-fetch-proxy-input"]'
      )!;
      proxyInput.value = "http://127.0.0.1:7890";
      proxyInput.dispatchEvent(new Event("change"));
      await vi.advanceTimersByTimeAsync(50);
      expect(nativeFetchConfigure).toHaveBeenCalledWith({
        network_proxy: "http://127.0.0.1:7890",
      });
      expect(nativeFetchDiagnostics.mock.calls.length).toBe(diagBeforeProxy + 1);
      expect(broadcastSpy).toHaveBeenCalledTimes(1);

      // Saving Publisher API key triggers invalidate + runDiag(true) + broadcast
      broadcastSpy.mockClear();
      const diagBeforeKey = nativeFetchDiagnostics.mock.calls.length;
      const keyInput = mount.querySelector<HTMLInputElement>(
        '[data-pf-testid="v21-fetch-key-elsevier-input"]'
      )!;
      const keySave = mount.querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-fetch-key-elsevier-save"]'
      )!;
      keyInput.value = "secret-elsevier-key";
      keySave.click();
      await vi.advanceTimersByTimeAsync(50);
      expect(nativeFetchConfigure).toHaveBeenCalledWith({
        elsevier_api_key: "secret-elsevier-key",
      });
      expect(nativeFetchDiagnostics.mock.calls.length).toBe(diagBeforeKey + 1);
      expect(broadcastSpy).toHaveBeenCalledTimes(1);

      window.removeEventListener("paperforge:fetch-status-changed", broadcastSpy);
      for (const fn of cleanups) fn();
    } finally {
      vi.useRealTimers();
    }
  });

  it("GAP-FETCH-07: Companion Fetch PDF refreshes Base snapshot and re-renders current Paper Mode view", async () => {
    const refreshBaseSnapshot = vi.fn(async () => null);
    const loadDashboardData = vi.fn(async () => undefined);
    const refreshCurrentMode = vi.fn(async () => undefined);
    const nativeFetchRun = vi.fn(async () => ({
      query: "10.1000/comp",
      auto_sync: true,
      synced: true,
      fetch: { status: "SAVED", source: "PMC OA" },
    }));

    const view = Object.create(PaperForgeStatusView.prototype) as Record<
      string,
      unknown
    >;
    view._currentMode = "paper";
    view._currentPaperKey = "P_COMP";
    view._zh = () => true;
    view._getClient = () => ({ nativeFetchRun });
    view._pf = () => ({
      refreshBaseSnapshot,
      setLocalFetchTask: vi.fn(),
    });
    view._loadDashboardData = loadDashboardData;
    view._refreshCurrentMode = refreshCurrentMode;

    // Render missing PDF card via _renderNextStepCard
    const card = document.createElement("div");
    const attachHelpers = (el: HTMLElement) => {
      (el as unknown as Record<string, unknown>).createEl = (
        tag: string,
        opts?: { cls?: string; text?: string; attr?: Record<string, string> }
      ) => {
        const child = document.createElement(tag);
        if (opts?.cls) child.className = opts.cls;
        if (opts?.text) child.textContent = opts.text;
        if (opts?.attr) {
          for (const [k, v] of Object.entries(opts.attr)) {
            child.setAttribute(k, v);
          }
        }
        attachHelpers(child);
        el.appendChild(child);
        return child;
      };
      (el as unknown as Record<string, unknown>).setText = (txt: string) => {
        el.textContent = txt;
      };
    };
    attachHelpers(card);

    (
      view._renderNextStepCard as (
        parent: HTMLElement,
        entry: Record<string, unknown>,
        key: string
      ) => void
    )(
      card,
      {
        zotero_key: "P_COMP",
        title: "Companion Paper",
        doi: "10.1000/comp",
        has_pdf: false,
        ocr_status: "no_pdf",
      },
      "P_COMP"
    );

    const btn = card.querySelector<HTMLButtonElement>(
      '[data-pf-testid="companion-fetch-pdf"]'
    );
    expect(btn).not.toBeNull();
    btn!.click();

    await vi.waitFor(() => {
      expect(refreshCurrentMode).toHaveBeenCalledTimes(1);
    });
    expect(refreshBaseSnapshot).toHaveBeenCalledWith(["P_COMP"]);
    expect(loadDashboardData).toHaveBeenCalledWith(true);
  });

  it("GAP-FETCH-10, 11, 15: unlock broadcasts status, single retry resets counter, >20 batch Stop cancels all items, ARIA & closePopover cleanup", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const resolvers: Array<(val: unknown) => void> = [];
    const nativeFetchRun = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );
    const nativeFetchSearch = vi.fn(async () => ({
      ok: true,
      query: "transformer",
      count: 2,
      elapsed_ms: 10,
      hits: [
        { title: "Paper A", doi: "10.1000/a" },
        { title: "Paper B", doi: "10.1000/b" },
      ],
    }));
    const nativeFetchUnlock = vi.fn(async () => ({
      ok: true,
      launched: true,
      unlocked: true,
      completed: true,
    }));

    const orb = new PaperForgeFloatingOrb({
      container,
      isZh: true,
      getClient: () =>
        ({
          nativeFetchStatus: vi.fn(async () => ({ available: true })),
          nativeFetchDiagnostics: vi.fn(async () => ({ available: true })),
          nativeFetchRun,
          nativeFetchSearch,
          nativeFetchUnlock,
        }) as never,
      onOpenSettings: vi.fn(),
    });

    orb.openPopover("fetch");

    // GAP-FETCH-15: Combobox ARIA + aria-live regions
    const input = container.querySelector<HTMLTextAreaElement>(
      '[data-pf-testid="floating-orb-fetch-input"]'
    )!;
    const candEl = container.querySelector<HTMLElement>(
      '[data-pf-testid="floating-orb-fetch-candidates"]'
    )!;
    const priorityEl = container.querySelector<HTMLElement>(
      '[data-pf-testid="floating-orb-fetch-priority"]'
    )!;
    const batchBarEl = container.querySelector<HTMLElement>(
      '[data-pf-testid="floating-orb-fetch-batch-bar"]'
    )!;
    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-controls")).toBe(candEl.id);
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(priorityEl.getAttribute("aria-live")).toBe("polite");
    expect(batchBarEl.getAttribute("aria-live")).toBe("polite");

    // Fuzzy search populates aria-expanded & aria-activedescendant on ArrowDown
    input.value = "transformer";
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="floating-orb-fetch-submit"]')!
      .click();
    await vi.waitFor(() => {
      expect(input.getAttribute("aria-expanded")).toBe("true");
    });
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(input.getAttribute("aria-activedescendant")).toBeTruthy();

    // GAP-FETCH-11: Dispatch batch of 25 items -> all 25 retained & Stop cancels all pending (including 21..25)
    const twentyFive = Array.from({ length: 25 }, (_, i) => `10.1000/item-${i + 1}`);
    input.value = twentyFive.join("\n");
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="floating-orb-fetch-submit"]')!
      .click();
    await vi.waitFor(() => {
      expect(container.querySelectorAll(".pf-orb-fetch-row").length).toBe(25);
    });
    const stopBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-fetch-cancel"]'
    )!;
    stopBtn.click();
    // Resolve the 1 in-flight item as needs_login
    resolvers[0]({
      query: "10.1000/item-1",
      auto_sync: false,
      synced: false,
      fetch: { status: "NEEDS_LOGIN" },
    });
    await vi.waitFor(() => {
      expect(
        container.querySelectorAll('.pf-orb-fetch-row[data-stage="failed"]').length
      ).toBe(24);
      expect(
        container.querySelector('[data-pf-testid="floating-orb-fetch-row-unlock"]')
      ).not.toBeNull();
    });

    // GAP-FETCH-10 + GAP-FETCH-11: Unlock broadcasts fetch-status-changed & single retry resets batch counter to 1 / 1
    const statusBroadcast = vi.fn();
    window.addEventListener("paperforge:fetch-status-changed", statusBroadcast);
    const unlockBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-fetch-row-unlock"]'
    )!;
    unlockBtn.click();
    await vi.waitFor(() => {
      expect(statusBroadcast).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(batchBarEl.textContent).toContain("1 / 1");
    });
    resolvers[1]({
      query: "10.1000/item-1",
      auto_sync: false,
      synced: true,
      fetch: { status: "OK" },
    });
    await vi.waitFor(() => {
      expect(
        container.querySelectorAll('.pf-orb-fetch-row[data-stage="done"]').length
      ).toBe(1);
    });
    window.removeEventListener("paperforge:fetch-status-changed", statusBroadcast);

    // GAP-FETCH-15: closePopover removes pf-orb-fetch-popover class
    document.body.classList.add("pf-reduce-motion");
    orb.closePopover();
    const popoverEl = container.querySelector(".pf-orb-popover");
    expect(popoverEl?.classList.contains("pf-orb-fetch-popover")).toBe(false);
    document.body.classList.remove("pf-reduce-motion");

    orb.destroy();
  });
});
