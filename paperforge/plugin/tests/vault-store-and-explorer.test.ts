// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { setLanguage } from "../src/i18n";
import { VaultStateStore } from "../src/state/vault-store";
import { mountStorageExplorer } from "../src/views/storage-explorer";

function attachDom<T extends HTMLElement>(el: T): T {
  const anyEl = el as unknown as Record<string, unknown>;
  anyEl.empty = function (this: HTMLElement) {
    this.innerHTML = "";
  };
  anyEl.createDiv = function (
    this: HTMLElement,
    opts?:
      | string
      | { cls?: string; text?: string; attr?: Record<string, string> }
  ) {
    const o = typeof opts === "string" ? { cls: opts } : (opts ?? {});
    const d = attachDom(document.createElement("div"));
    if (o.cls) d.className = o.cls;
    if (o.text !== undefined) d.textContent = o.text;
    if (o.attr)
      for (const [k, v] of Object.entries(o.attr)) d.setAttribute(k, v);
    this.appendChild(d);
    return d;
  };
  anyEl.createSpan = function (
    this: HTMLElement,
    opts?:
      | string
      | { cls?: string; text?: string; attr?: Record<string, string> }
  ) {
    const o = typeof opts === "string" ? { cls: opts } : (opts ?? {});
    const s = attachDom(document.createElement("span"));
    if (o.cls) s.className = o.cls;
    if (o.text !== undefined) s.textContent = o.text;
    if (o.attr)
      for (const [k, v] of Object.entries(o.attr)) s.setAttribute(k, v);
    this.appendChild(s);
    return s;
  };
  anyEl.createEl = function (
    this: HTMLElement,
    tag: string,
    opts?:
      | string
      | { cls?: string; text?: string; attr?: Record<string, string> }
  ) {
    const o = typeof opts === "string" ? { cls: opts } : (opts ?? {});
    const c = attachDom(document.createElement(tag));
    if (o.cls) c.className = o.cls;
    if (o.text !== undefined) c.textContent = o.text;
    if (o.attr)
      for (const [k, v] of Object.entries(o.attr)) c.setAttribute(k, v);
    this.appendChild(c);
    return c;
  };
  anyEl.setText = function (this: HTMLElement, txt: string) {
    this.textContent = txt;
  };
  anyEl.setAttr = function (this: HTMLElement, k: string, v: string) {
    this.setAttribute(k, v);
  };
  return el;
}

function flushPromises(): Promise<void> {
  return new Promise((r) => setTimeout(r, 10));
}

describe("VaultStateStore + v2 StorageExplorer contracts", () => {
  it("deduplicates terminal activity settlement notifications (zero toast spam)", () => {
    const store = new VaultStateStore();
    const settled = vi.fn();
    store.onSettled(settled);

    store.applyProgress({
      activity_id: "act_cache_quarantine_7",
      op: "cache_quarantine",
      kind: "storage",
      status: "running",
      done_files: 500,
      total_files: 11997,
    });
    expect(store.activeStorageOp).not.toBeNull();

    // Terminal event arrives repeatedly from settled + snapshot + progress
    for (let i = 0; i < 12; i++) {
      store.applySettled({
        activity_id: "act_cache_quarantine_7",
        op: "cache_quarantine",
        status: "succeeded",
        moved_count: 11997,
        failed_count: 0,
      });
    }
    expect(settled).toHaveBeenCalledTimes(1);
    expect(store.activeStorageOp).toBeNull();
  });

  it("preserves hold-to-confirm Empty Trash button DOM across rapid live pushes and rolls up 11997 items", async () => {
    setLanguage({} as never, "zh");
    const host = attachDom(document.createElement("div"));
    const store = new VaultStateStore();
    const storageTrashItems = vi.fn().mockResolvedValue({
      group_id: "legacy:page_cache:2026-12-12",
      total: 11997,
      offset: 0,
      limit: 100,
      items: [
        {
          trash_id: "t1",
          display_name: "page_001.png",
          paper_key: "23T2B8ZX",
          bytes: 430000,
        },
      ],
    });
    const storageOpStart = vi
      .fn()
      .mockResolvedValue({ ok: true, job_id: "act_purge_1" });
    const snap = {
      vault: "/Users/lin/Literature-hub",
      vault_path: "/Users/lin/Literature-hub",
      revision: 1,
      total_bytes: 19 * 1024 * 1024 * 1024,
      disk_free_bytes: 50 * 1024 * 1024 * 1024,
      disk_total_bytes: 500 * 1024 * 1024 * 1024,
      watcher_active: true,
      components: [
        {
          id: "ocr_pages",
          bytes: 2580 * 1024 * 1024,
          files: 4807,
          pct: 13.5,
          kind: "cache",
        },
        {
          id: "trash",
          bytes: 5390 * 1024 * 1024,
          files: 11997,
          pct: 28.2,
          kind: "recovery",
        },
      ],
      page_cache: {
        png_valid_header: { pages: 4807, bytes: 2580 * 1024 * 1024 },
        png_damaged_header: { pages: 0, bytes: 0 },
        provider_or_other: { pages: 0, bytes: 0 },
      },
      papers: {
        total: 972,
        states: {
          searchable: { count: 952, keys: [], truncated: false },
        },
      },
      trash: {
        total_items: 11997,
        total_bytes: 5390 * 1024 * 1024,
        group_count: 1,
        groups: [
          {
            group_id: "legacy:page_cache:2026-12-12",
            display_name: "页面缓存清理（2026-12-12）",
            category: "page_cache",
            date_label: "2026-12-12",
            item_count: 11997,
            total_bytes: 5390 * 1024 * 1024,
            is_batch: false,
            sample_keys: ["23T2B8ZX"],
          },
        ],
      },
    };

    const handle = mountStorageExplorer(host, {
      app: {} as never,
      vaultStore: store,
      api: {
        storageSnapshot: vi.fn().mockResolvedValue(snap),
        storageBrowse: vi
          .fn()
          .mockResolvedValue({
            path: "",
            breadcrumbs: [],
            total_entries: 0,
            total_bytes: 0,
            entries: [],
          }),
        storageTrashItems,
        storageOpStart,
        storageOpCancel: vi.fn(),
      },
    });
    await flushPromises();

    // Cross-platform non-Windows disk label never prints "/:"
    expect(host.textContent).toContain("磁盘剩余");
    expect(host.textContent).not.toContain("/:");
    expect(host.textContent).toContain("已就绪 952");
    expect(host.textContent).toContain("页面缓存清理（2026-12-12） · 11997 项");

    const holdBtnBefore = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("按住清空回收站")
    );
    expect(holdBtnBefore).toBeTruthy();

    // Push 10 rapid snapshots; exact button DOM reference MUST stay identical!
    for (let r = 2; r <= 11; r++) {
      handle.applySnapshot({ ...snap, revision: r });
    }
    const holdBtnAfter = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("按住清空回收站")
    );
    expect(holdBtnAfter).toBe(holdBtnBefore);

    // Expanding the 11997-item group mounts VirtualList and fetches page 0
    const expandBtn = host.querySelector(
      '[data-pf-testid="trash-group-expand-btn"]'
    ) as HTMLButtonElement;
    expandBtn.click();
    await flushPromises();
    expect(storageTrashItems).toHaveBeenCalledWith({
      groupId: "legacy:page_cache:2026-12-12",
      query: "",
      offset: 0,
      limit: 100,
    });
    expect(host.textContent).toContain("page_001.png");
    handle.destroy();
  });
});
