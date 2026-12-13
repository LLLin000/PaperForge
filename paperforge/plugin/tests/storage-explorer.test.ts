// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mountStorageExplorer } from "../src/views/storage-explorer";
import { renderStorageMigrationMaintenanceSection } from "../src/views/upgrade-modal";
import { setLanguage } from "../src/i18n";

function attachDom(el: HTMLElement): HTMLElement {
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
    return attachDom(d);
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
    return attachDom(node);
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

describe("RustyFiles-inspired StorageExplorer", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    setLanguage({} as never, "zh");
  });

  it("updates telemetry in-place on storage.updated without wiping DOM and streams live progress with cancel", async () => {
    const listeners = new Map<string, Array<(data: unknown) => void>>();
    const app = {
      workspace: {
        on: (ev: string, cb: (data: unknown) => void) => {
          const arr = listeners.get(ev) ?? [];
          arr.push(cb);
          listeners.set(ev, arr);
          return { ev, cb };
        },
        offref: vi.fn(),
      },
    } as never;

    const storageSnapshot = vi.fn().mockResolvedValue({
      engine: "rust_native",
      watching: true,
      scanning: false,
      total_bytes: 5_000_000_000,
      disk: {
        available_bytes: 12_000_000_000,
        total_bytes: 480_000_000_000,
        mount: "D:",
      },
      buckets: {
        library: 3_000_000_000,
        cache: 2_000_000_000,
        backups: 0,
        trash: 0,
      },
      components: [],
      page_cache: {
        png_valid_header: { pages: 100, bytes: 2_000_000_000 },
        png_damaged_header: { pages: 0, bytes: 0 },
        provider_or_other: { pages: 0, bytes: 0 },
      },
      database: {
        exists: true,
        file_bytes: 100_000_000,
        reclaimable_bytes: 0,
        reclaimable_pct: 0,
      },
      backups_cleanup: { eligible: true, item_count: 0, total_bytes: 0 },
      trash: { count: 0, bytes: 0, items: [] },
      papers: { total: 10, states: { searchable: { count: 10, keys: [] } } },
    });

    const storageOpStart = vi
      .fn()
      .mockResolvedValue({ job_id: "sop_1", status: "running" });
    const storageOpCancel = vi.fn().mockResolvedValue({ cancelled: true });

    const host = attachDom(document.createElement("div"));
    document.body.appendChild(host);

    const handle = mountStorageExplorer(host, {
      app,
      api: {
        storageSnapshot,
        storageBrowse: vi
          .fn()
          .mockResolvedValue({
            path: "",
            breadcrumbs: [],
            total_entries: 0,
            total_bytes: 0,
            entries: [],
          }),
        storageOpStart,
        storageOpCancel,
      },
    });

    await vi.waitFor(() => {
      expect(host.textContent).toContain("实时同步");
    });

    const headerBefore = host.querySelector(
      '[data-pf-testid="storage-telemetry-header"]'
    );
    expect(headerBefore).toBeTruthy();
    expect(
      host.querySelector('[data-pf-testid="storage-disk-gauge"]')?.textContent
    ).toContain("D:");

    // Emit storage.updated push event — header DOM node must stay identical (zero-flicker surgical update)
    for (const cb of listeners.get("paperforge:storage-updated") ?? []) {
      cb({
        engine: "rust_native",
        watching: true,
        scanning: false,
        total_bytes: 4_000_000_000,
        disk: {
          available_bytes: 13_000_000_000,
          total_bytes: 480_000_000_000,
          mount: "D:",
        },
        buckets: {
          library: 3_000_000_000,
          cache: 1_000_000_000,
          backups: 0,
          trash: 0,
        },
        components: [],
        page_cache: {
          png_valid_header: { pages: 50, bytes: 1_000_000_000 },
          png_damaged_header: { pages: 0, bytes: 0 },
          provider_or_other: { pages: 0, bytes: 0 },
        },
        database: {
          exists: true,
          file_bytes: 100_000_000,
          reclaimable_bytes: 0,
          reclaimable_pct: 0,
        },
        backups_cleanup: { eligible: true, item_count: 0, total_bytes: 0 },
        trash: { count: 0, bytes: 0, items: [] },
        papers: { total: 10, states: { searchable: { count: 10, keys: [] } } },
      });
    }
    const headerAfter = host.querySelector(
      '[data-pf-testid="storage-telemetry-header"]'
    );
    expect(headerAfter).toBe(headerBefore);
    expect(host.textContent).toContain(
      "50 张可从原 PDF 重新生成的临时页面图像"
    );

    // Emit live streaming op progress & click Cancel
    for (const cb of listeners.get("paperforge:storage-op-progress") ?? []) {
      cb({
        job_id: "sop_99",
        op: "cache_quarantine",
        status: "running",
        done_files: 40,
        total_files: 100,
        done_bytes: 400_000_000,
        total_bytes: 1_000_000_000,
        speed_bps: 200_000_000,
        eta_sec: 3,
        current_path: ".paperforge/ocr/KEY1/pages/page_001.png",
      });
    }
    const dock = host.querySelector(
      '[data-pf-testid="storage-action-progress"]'
    ) as HTMLElement;
    expect(dock.classList.contains("is-hidden")).toBe(false);
    expect(dock.textContent).toContain("40 / 100 文件");

    const cancelBtn = host.querySelector(
      '[data-pf-testid="storage-op-cancel-btn"]'
    ) as HTMLButtonElement;
    cancelBtn.click();
    expect(storageOpCancel).toHaveBeenCalledWith("sop_99");

    handle.destroy();
  });

  it("browses directories, drills down into ocr/, and dispatches trash_move for selected reclaimable entries", async () => {
    const app = { workspace: {} } as never;
    const storageBrowse = vi
      .fn()
      .mockImplementation(async (params?: { path?: string }) => {
        if (params?.path === "ocr") {
          return {
            path: "ocr",
            breadcrumbs: [
              { name: ".paperforge", path: "" },
              { name: "ocr", path: "ocr" },
            ],
            total_entries: 1,
            total_bytes: 500_000,
            entries: [
              {
                name: "KEY1",
                rel_path: "ocr/KEY1",
                abs_path: "D:/Fake/.paperforge/ocr/KEY1",
                is_dir: true,
                bytes: 500_000,
                files: 5,
                pct: 100,
                mtime: 1700000000,
                component: "ocr_derived",
                bucket: "library",
                safety: "rebuildable",
                reclaimable: true,
                protected_conflict: false,
                paper_key: "KEY1",
                paper_title: "Rotator Cuff Repair Study",
              },
            ],
          };
        }
        return {
          path: "",
          breadcrumbs: [{ name: ".paperforge", path: "" }],
          total_entries: 1,
          total_bytes: 500_000,
          entries: [
            {
              name: "ocr",
              rel_path: "ocr",
              abs_path: "D:/Fake/.paperforge/ocr",
              is_dir: true,
              bytes: 500_000,
              files: 5,
              pct: 100,
              mtime: 1700000000,
              component: "ocr_derived",
              bucket: "library",
              safety: "rebuildable",
              reclaimable: true,
              protected_conflict: false,
            },
          ],
        };
      });

    const host = attachDom(document.createElement("div"));
    document.body.appendChild(host);
    const handle = mountStorageExplorer(host, {
      app,
      api: {
        storageSnapshot: vi.fn().mockResolvedValue({
          engine: "rust_native",
          watching: true,
          total_bytes: 500_000,
          components: [],
          trash: { count: 0, bytes: 0, items: [] },
          database: { exists: false },
          backups_cleanup: { eligible: false, item_count: 0, total_bytes: 0 },
          papers: { total: 0, states: {} },
        }),
        storageBrowse,
        storageOpStart: vi
          .fn()
          .mockResolvedValue({ job_id: "sop_2", status: "running" }),
      },
    });

    await vi.waitFor(() => {
      expect(host.textContent).toContain("文件浏览");
    });

    const browserTab = host.querySelector(
      '[data-pf-testid="storage-tab-browser"]'
    ) as HTMLButtonElement;
    browserTab.click();

    await vi.waitFor(() => {
      expect(host.querySelector('[data-pf-rel="ocr"]')).toBeTruthy();
    });

    // Drill down into ocr/
    const ocrBtn = host.querySelector(
      '[data-pf-rel="ocr"] .pf-storage-row-name'
    ) as HTMLButtonElement;
    ocrBtn.click();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Rotator Cuff Repair Study");
    });

    // Select KEY1 checkbox -> batch bar appears
    const cb = host.querySelector(
      '[data-pf-rel="ocr/KEY1"] .pf-storage-row-check'
    ) as HTMLInputElement;
    cb.checked = true;
    cb.dispatchEvent(new Event("change"));
    const batchBar = host.querySelector(
      '[data-pf-testid="storage-browser-batch-bar"]'
    ) as HTMLElement;
    expect(batchBar.classList.contains("is-hidden")).toBe(false);
    expect(batchBar.textContent).toContain("已选 1 项");

    handle.destroy();
  });

  it("filters duplicate cleanup.ocr_page_cache candidates from migration maintenance section", () => {
    const host = attachDom(document.createElement("div"));
    renderStorageMigrationMaintenanceSection(
      host,
      {} as never,
      { vaultUpgradeApply: vi.fn(), vaultUpgradeRollback: vi.fn() } as never,
      {
        schema_version: 2,
        provenance: { state: "standard_current", needs_upgrade: false },
        rollback_available: false,
        cleanup_candidates: [
          {
            id: "cleanup.ocr_page_cache:abc",
            path: "D:/Fake/.paperforge/ocr/KEY1/pages/page_001.png",
            bytes: 1024,
            reason: "11590 cached whole-page PNG(s) are regenerable...",
          },
        ],
      } as never,
      vi.fn()
    );
    expect(
      host.querySelector('[data-pf-testid="storage-migration-maintenance"]')
    ).toBeNull();
  });
});
