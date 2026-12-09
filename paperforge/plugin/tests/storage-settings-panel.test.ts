// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PaperForgeSettingTab } from "../src/settings";
import { PaperForgeConfirmModal } from "../src/views/modals";

function attachObsidianDom(el: HTMLElement): HTMLElement {
  const anyEl = el as unknown as Record<string, unknown>;
  anyEl.empty = function () {
    el.innerHTML = "";
  };
  anyEl.createDiv = function (opts?: {
    cls?: string;
    text?: string;
    attr?: Record<string, string>;
  }) {
    const d = document.createElement("div");
    if (opts?.cls) d.className = opts.cls;
    if (opts?.text) d.textContent = opts.text;
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) d.setAttribute(k, v);
    }
    el.appendChild(d);
    return attachObsidianDom(d);
  };
  anyEl.createEl = function (
    tag: string,
    opts?: {
      cls?: string;
      text?: string;
      type?: string;
      attr?: Record<string, string>;
    }
  ) {
    const node = document.createElement(tag);
    if (opts?.cls) node.className = opts.cls;
    if (opts?.text) node.textContent = opts.text;
    if (opts?.type && "type" in node)
      (node as HTMLButtonElement).type = opts.type;
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) node.setAttribute(k, v);
    }
    el.appendChild(node);
    return attachObsidianDom(node);
  };
  anyEl.createSpan = function (opts?: { cls?: string; text?: string }) {
    return (anyEl.createEl as (t: string, o?: unknown) => HTMLElement)(
      "span",
      opts
    );
  };
  anyEl.setAttr = function (k: string, v: string) {
    el.setAttribute(k, v);
  };
  anyEl.addClass = function (cls: string) {
    el.classList.add(cls);
  };
  return el;
}

describe("Settings Storage & Lifecycle panel", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    (globalThis as unknown as Record<string, unknown>).createDiv = (opts?: {
      cls?: string;
    }) => {
      const d = document.createElement("div");
      if (opts?.cls) d.className = opts.cls;
      return attachObsidianDom(d);
    };
  });

  it("renders component breakdown, never_ocr paper state, compaction, and trash actions", async () => {
    const storageReport = vi.fn().mockResolvedValue({
      schema_version: 1,
      generated_at: "2026-12-01T12:00:00+0800",
      cached: true,
      total_bytes: 1_000_000_000,
      components: [
        {
          id: "ocr_raw",
          label: "Raw OCR",
          kind: "permanent",
          bytes: 400_000_000,
          files: 100,
          pct: 40.0,
        },
        {
          id: "ocr_pages",
          label: "Page rasters",
          kind: "cache",
          bytes: 600_000_000,
          files: 200,
          pct: 60.0,
        },
      ],
      page_cache: {
        png_valid_header: { pages: 10, bytes: 1000 },
        png_damaged_header: { pages: 5, bytes: 500 },
        provider_or_other: { pages: 20, bytes: 2000 },
      },
      trash: {
        count: 1,
        bytes: 1024,
        groups: { page_cache_quarantine: { count: 1, bytes: 1024 } },
        items: [
          {
            trash_id: "tid-1",
            operation: "upgrade_quarantine:cleanup.ocr_page_cache:abc",
            group: "page_cache_quarantine",
            paper_key: "KEY1",
            trashed_at: "2026-12-01",
            original_path: ".paperforge/ocr/KEY1/pages/page_001.png",
            bytes: 1024,
          },
        ],
        truncated: false,
      },
      database: {
        exists: true,
        file_bytes: 100_000_000,
        reclaimable_bytes: 50_000_000,
        reclaimable_pct: 50.0,
      },
      papers: {
        total: 10,
        states: {
          searchable: { count: 8, keys: ["A"], truncated: false },
          never_ocr: {
            count: 2,
            keys: ["NO_OCR_1", "NO_OCR_2"],
            truncated: false,
          },
          ocr_incomplete: { count: 0, keys: [], truncated: false },
          ocr_done_no_text_units: { count: 0, keys: [], truncated: false },
          pdf_missing: { count: 0, keys: [], truncated: false },
        },
      },
    });

    const mockClient = {
      storageReport,
      storageCompact: vi.fn().mockResolvedValue({ applied: true }),
      storageTrashPurge: vi
        .fn()
        .mockResolvedValue({ purged: 1, disk_free_delta: 1024 }),
      storageTrashRestore: vi.fn().mockResolvedValue({ trash_id: "tid-1" }),
      storageCacheQuarantine: vi
        .fn()
        .mockResolvedValue({ applied: false, candidate: null }),
    };

    const app = {
      vault: { adapter: { basePath: "D:/FakeVault" } },
      workspace: {},
    } as never;
    const plugin = {
      app,
      settings: { language: "zh" },
      manifest: { version: "2.0.17" },
      getClient: () => mockClient,
    } as never;

    const tab = new PaperForgeSettingTab(app, plugin);
    const host = attachObsidianDom(document.createElement("div"));
    document.body.appendChild(host);
    (
      tab as unknown as { _renderStorageSection: (el: HTMLElement) => void }
    )._renderStorageSection(host);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("文献与检索数据");
    });

    expect(storageReport).toHaveBeenCalledWith(false);
    expect(host.textContent).toContain("页面缓存");
    expect(host.textContent).toContain("未 OCR 2");
    expect(host.textContent).toContain("立即优化");
    expect(host.textContent).toContain("按住清空回收站");
    expect(host.textContent).toContain("放回原处");
    expect(host.textContent).toContain("开发者存储明细");

    // Clicking the never_ocr pill expands the keys drawer cleanly
    const pill = host.querySelector<HTMLButtonElement>(
      'button[data-pf-paper-state="never_ocr"]'
    );
    expect(pill).toBeTruthy();
    pill?.click();
    expect(host.textContent).toContain("NO_OCR_1, NO_OCR_2");
  });

  it("renders dedicated Storage tab with merged migration maintenance & working hold-to-empty trash", async () => {
    const storageTrashPurge = vi
      .fn()
      .mockResolvedValue({ purged: 1, bytes: 2048, disk_free_delta: 2048 });
    const storageReport = vi.fn().mockResolvedValue({
      summary: { total_bytes: 2048, total_human: "2.0 KB", categories: [] },
      papers: { total: 1, states: { searchable: { count: 1, keys: [] } } },
      trash: {
        count: 1,
        bytes: 2048,
        items: [
          {
            trash_id: "t-hold-1",
            paper_key: "HOLD1",
            category: "other",
            operation: "library.prune",
            bytes: 2048,
            timestamp: "20261206T000000Z",
          },
        ],
      },
      compaction: { reclaimable_bytes: 0, should_compact: false },
    });
    const reconcileVault = vi.fn().mockResolvedValue({ ok: true });
    const mockClient = {
      storageReport,
      storageTrashPurge,
      reconcileVault,
    };
    const app = {
      vault: { adapter: { basePath: "D:/FakeVault" } },
      workspace: {},
    } as never;
    const plugin = {
      app,
      settings: { language: "zh" },
      manifest: { version: "2.0.22" },
      getClient: () => mockClient,
      getUpgradePlanCache: () => ({
        schema_version: 2,
        provenance: { state: "canonical", needs_upgrade: false },
        rollback_available: true,
        cleanup_candidates: [],
      }),
    } as never;

    const tab = new PaperForgeSettingTab(app, plugin);
    const host = attachObsidianDom(document.createElement("div"));
    document.body.appendChild(host);
    (
      tab as unknown as { _renderStorageTab: (el: HTMLElement) => void }
    )._renderStorageTab(host);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("按住清空回收站");
    });

    expect(
      host.querySelector('[data-pf-testid="storage-migration-maintenance"]')
    ).toBeTruthy();
    expect(
      host.querySelector('[data-pf-testid="reconcile-local-cache-section"]')
    ).toBeTruthy();

    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
        return window.setTimeout(() => cb(16), 16) as unknown as number;
      });
      const holdBtn = host.querySelector(
        ".pf-kit-hold-btn"
      ) as HTMLButtonElement;
      expect(holdBtn).toBeTruthy();
      holdBtn.dispatchEvent(
        new MouseEvent("mousedown", { button: 0, bubbles: true })
      );
      vi.setSystemTime(2000);
      vi.advanceTimersByTime(32);
      expect(storageTrashPurge).toHaveBeenCalledWith({
        all: true,
        yes: true,
      });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("blocks historical backup cleanup until migration is healthy, and quarantines backups to Trash once eligible", async () => {
    const app = {
      vault: { adapter: { basePath: "D:/FakeVault" } },
      workspace: {},
    } as never;
    const storageBackupsQuarantine = vi.fn().mockResolvedValue({
      applied: true,
      quarantined: 2,
      bytes: 104857600,
    });
    const baseReport = (eligible: boolean, blockedReason: string | null) => ({
      total_bytes: 200_000_000,
      components: [
        {
          id: "database_backups",
          label: "数据库备份",
          kind: "recovery",
          bytes: 100_000_000,
          files: 1,
          pct: 50,
        },
        {
          id: "backups",
          label: "引擎备份",
          kind: "recovery",
          bytes: 4_857_600,
          files: 1,
          pct: 2,
        },
      ],
      database: {
        exists: true,
        file_bytes: 50_000_000,
        reclaimable_bytes: 0,
        reclaimable_pct: 0,
      },
      trash: { count: 0, bytes: 0, items: [] },
      backups_cleanup: {
        eligible,
        blocked_code: eligible ? null : "backup_cleanup.heal_pending",
        blocked_reason: blockedReason,
        item_count: 2,
        total_bytes: 104857600,
        items: [],
      },
      papers: { total: 10, states: { searchable: { count: 10, keys: [] } } },
    });

    const storageReportBlocked = vi
      .fn()
      .mockResolvedValue(
        baseReport(
          false,
          "迁移后结构整理仍在进行中，请等待整理完成后再清理历史备份。"
        )
      );
    const pluginBlocked = {
      app,
      settings: { language: "zh" },
      manifest: { version: "2.0.27" },
      getClient: () => ({
        storageReport: storageReportBlocked,
        storageBackupsQuarantine,
      }),
    } as never;
    const tabBlocked = new PaperForgeSettingTab(app, pluginBlocked);
    const hostBlocked = attachObsidianDom(document.createElement("div"));
    document.body.appendChild(hostBlocked);
    (
      tabBlocked as unknown as {
        _renderStorageSection: (el: HTMLElement) => void;
      }
    )._renderStorageSection(hostBlocked);

    await vi.waitFor(() => {
      expect(
        hostBlocked.querySelector(
          '[data-pf-testid="storage-backups-cleanup-btn"]'
        )
      ).toBeTruthy();
    });
    const blockedBtn = hostBlocked.querySelector(
      '[data-pf-testid="storage-backups-cleanup-btn"]'
    ) as HTMLButtonElement;
    expect(blockedBtn.disabled).toBe(true);
    expect(hostBlocked.textContent).toContain("迁移后结构整理仍在进行中");
    blockedBtn.click();
    expect(storageBackupsQuarantine).not.toHaveBeenCalled();

    // Now simulate eligible & healthy migrated vault
    const openSpy = vi
      .spyOn(PaperForgeConfirmModal.prototype, "open")
      .mockImplementation(function (this: PaperForgeConfirmModal) {
        attachObsidianDom(this.contentEl as unknown as HTMLElement);
        document.body.appendChild(this.contentEl as unknown as HTMLElement);
        this.onOpen();
      });
    try {
      const storageReportReady = vi
        .fn()
        .mockResolvedValue(baseReport(true, null));
      const pluginReady = {
        app,
        settings: { language: "zh" },
        manifest: { version: "2.0.27" },
        getClient: () => ({
          storageReport: storageReportReady,
          storageBackupsQuarantine,
        }),
      } as never;
      const tabReady = new PaperForgeSettingTab(app, pluginReady);
      const hostReady = attachObsidianDom(document.createElement("div"));
      document.body.appendChild(hostReady);
      (
        tabReady as unknown as {
          _renderStorageSection: (el: HTMLElement) => void;
        }
      )._renderStorageSection(hostReady);

      await vi.waitFor(() => {
        expect(
          hostReady.querySelector(
            '[data-pf-testid="storage-backups-cleanup-btn"]'
          )
        ).toBeTruthy();
      });
      const readyBtn = hostReady.querySelector(
        '[data-pf-testid="storage-backups-cleanup-btn"]'
      ) as HTMLButtonElement;
      expect(readyBtn.disabled).toBe(false);
      readyBtn.click();

      const confirmBtn = document.body.querySelector(
        ".paperforge-confirm-actions button.mod-warning"
      ) as HTMLButtonElement;
      expect(confirmBtn).toBeTruthy();
      confirmBtn.click();

      await vi.waitFor(() => {
        expect(storageBackupsQuarantine).toHaveBeenCalledWith(true);
      });
    } finally {
      openSpy.mockRestore();
    }
  });
});
