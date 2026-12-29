import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const menuItemsCapture: Array<{
  title: string;
  icon?: string;
  cb: () => void;
}> = [];
const noticeMessages: string[] = [];

vi.mock("obsidian", () => {
  class Notice {
    constructor(msg: string) {
      noticeMessages.push(String(msg));
    }
  }
  class Component {
    load() {}
    unload() {}
  }
  class Menu {
    addItem(
      fn: (item: {
        setTitle: (s: string) => unknown;
        setIcon: (i: string) => unknown;
        onClick: (cb: () => void) => unknown;
      }) => void
    ) {
      const rec: { title: string; icon?: string; cb: () => void } = {
        title: "",
        cb: () => {},
      };
      fn({
        setTitle: (s: string) => {
          rec.title = s;
        },
        setIcon: (i: string) => {
          rec.icon = i;
        },
        onClick: (cb: () => void) => {
          rec.cb = cb;
        },
      });
      menuItemsCapture.push(rec);
    }
    addSeparator() {}
    showAtMouseEvent() {}
  }
  return { Notice, Component, Menu };
});

import type {
  BasePaperRowDto,
  BaseTableSnapshotDto,
  OrgTreeDto,
  PaperForgeClient,
} from "../src/client/paperforge-client";
import { setLanguage } from "../src/i18n";
import { LayerStack } from "../src/uikit/layer-stack";
import { ToastQueue } from "../src/uikit/toast";
import { openUnifiedPaperContextMenu } from "../src/views/paper-interactions";
import {
  buildReviewEvidenceMatrixMarkdown,
  PaperForgeBasesView,
  type PaperForgeBasesHost,
} from "../src/views/paperforge-base-view";
import { VirtualList } from "../src/views/virtual-list";

function makeRow(
  key: string,
  overrides: Partial<BasePaperRowDto> = {}
): BasePaperRowDto {
  return {
    zotero_key: key,
    title: `Paper ${key}`,
    first_author: "Alice",
    year: "2025",
    journal: "Nature",
    impact_factor: "42.5",
    journal_partition: "Q1 / 1区",
    domain: "Biology",
    has_pdf: true,
    do_ocr: false,
    analyze: false,
    ocr_status: "done",
    index_status: "indexed",
    deep_reading_status: "pending",
    main_note_path: `Lit/${key}.md`,
    user_ann_count: 1,
    agent_ann_count: 0,
    memory_facet_count: 1,
    memory_updated_at: "",
    needs_diagnostic: false,
    collections: ["Biology/Neuro"],
    doi: `10.1000/${key.toLowerCase()}`,
    ...overrides,
  };
}

describe("Wave 1/2/3 UX Audit Closure — Base, Organizer, Interactions & VirtualList", () => {
  let dom: JSDOM;
  let toastQueue: ToastQueue;
  let layerStack: LayerStack;
  let toastHost: HTMLElement;

  beforeEach(() => {
    menuItemsCapture.length = 0;
    noticeMessages.length = 0;
    dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "http://localhost/",
    });
    (globalThis as Record<string, unknown>).window = dom.window;
    (globalThis as Record<string, unknown>).document = dom.window.document;
    (globalThis as Record<string, unknown>).HTMLElement =
      dom.window.HTMLElement;
    (globalThis as Record<string, unknown>).HTMLButtonElement =
      dom.window.HTMLButtonElement;
    (globalThis as Record<string, unknown>).HTMLInputElement =
      dom.window.HTMLInputElement;
    (globalThis as Record<string, unknown>).Element = dom.window.Element;
    (globalThis as Record<string, unknown>).Node = dom.window.Node;
    (globalThis as Record<string, unknown>).MouseEvent = dom.window.MouseEvent;
    (globalThis as Record<string, unknown>).KeyboardEvent =
      dom.window.KeyboardEvent;
    (globalThis as Record<string, unknown>).Event = dom.window.Event;

    setLanguage({} as any, "zh");
    toastQueue = new ToastQueue();
    toastHost = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(toastHost);
    toastQueue.mount(toastHost);
    layerStack = new LayerStack();
  });

  afterEach(() => {
    toastQueue.destroy();
    dom.window.close();
  });

  function createView(opts?: {
    snapshot?: BaseTableSnapshotDto | null;
    orgTree?: OrgTreeDto;
    clientOverrides?: Record<string, unknown>;
    hostOverrides?: Partial<PaperForgeBasesHost>;
    configOverrides?: Record<string, unknown>;
  }) {
    const triggerSpy = vi.fn();
    const openPaperPdf = vi.fn().mockResolvedValue(undefined);
    const openPaperSplitReading = vi.fn().mockResolvedValue(undefined);
    const requestOcrRun = vi.fn().mockResolvedValue(undefined);
    const requestIndexRun = vi.fn().mockResolvedValue(undefined);
    const openOcrDiagnostic = vi.fn();
    const triggerManualSync = vi.fn();
    const openLinkText = vi.fn().mockResolvedValue(undefined);

    const snapshot: BaseTableSnapshotDto | null =
      opts && "snapshot" in opts
        ? (opts.snapshot ?? null)
        : {
            seq: 1,
            updated_at: "2026-12-29T00:00:00Z",
            rows: {
              K_NO_PDF: makeRow("K_NO_PDF", {
                has_pdf: false,
                ocr_status: "nopdf",
                index_status: "no_pdf",
              }),
              K_PDF_ONLY: makeRow("K_PDF_ONLY", {
                has_pdf: true,
                ocr_status: "pending",
                index_status: "pdf_only",
              }),
              K_REPAIR: makeRow("K_REPAIR", {
                has_pdf: true,
                ocr_status: "done_incomplete",
                index_status: "needs_repair",
                needs_diagnostic: true,
              }),
              K_OCR_ONLY: makeRow("K_OCR_ONLY", {
                has_pdf: true,
                ocr_status: "done",
                index_status: "indexed_text_only",
                valid_vector_count: 0,
              }),
              K_INDEXING: makeRow("K_INDEXING", {
                has_pdf: true,
                ocr_status: "processing",
                index_status: "indexing",
              }),
              K_INDEXED: makeRow("K_INDEXED", {
                has_pdf: true,
                ocr_status: "done",
                index_status: "indexed",
                valid_vector_count: 12,
              }),
            },
          };

    const orgTree: OrgTreeDto = opts?.orgTree ?? {
      folders: [
        {
          id: "f_root",
          parent_id: null,
          name: "生物力学",
          color: "",
          sort_order: 0,
          path: "生物力学",
          count: 2,
        },
        {
          id: "f_child",
          parent_id: "f_root",
          name: "肩袖修复",
          color: "",
          sort_order: 0,
          path: "生物力学/肩袖修复",
          count: 1,
        },
        {
          id: "f_other",
          parent_id: null,
          name: "水凝胶",
          color: "",
          sort_order: 1,
          path: "水凝胶",
          count: 0,
        },
      ],
      memberships: {
        K_INDEXED: ["f_root", "f_child"],
        K_NO_PDF: ["f_root"],
      },
      counts: { total: 6, uncategorized: 4, missing_pdf: 1 },
    };

    const client = {
      orgTree: vi.fn().mockResolvedValue(orgTree),
      orgFolderCreate: vi.fn(),
      orgFolderRename: vi.fn(),
      orgFolderDelete: vi.fn(),
      orgAssign: vi.fn(),
      nativeFetchRun: vi.fn(),
      sync: vi.fn().mockResolvedValue({ ok: true }),
      getMemoryCard: vi.fn().mockResolvedValue({ facets: [], facet_count: 0 }),
      daemonTriggerAutoEmbed: vi.fn().mockResolvedValue(undefined),
      ...opts?.clientOverrides,
    };

    const app = {
      workspace: {
        trigger: triggerSpy,
        on: vi.fn(() => ({ id: "ref" })),
        offref: vi.fn(),
        openLinkText,
      },
      vault: {
        getAbstractFileByPath: vi.fn(() => null),
        getMarkdownFiles: vi.fn(() => []),
      },
    };

    let currentSnap = snapshot;
    const host: PaperForgeBasesHost = {
      app: app as any,
      layerStack,
      toastQueue,
      getClient: () => client as unknown as PaperForgeClient,
      getBaseSnapshotCache: () => currentSnap,
      refreshBaseSnapshot: vi.fn().mockResolvedValue(currentSnap),
      isOcrRunningForKey: () => false,
      openPaperPdf,
      openPaperSplitReading,
      requestOcrRun,
      requestIndexRun,
      triggerManualSync,
      openOcrDiagnostic,
      ...opts?.hostOverrides,
    };

    const container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    const view = new PaperForgeBasesView({} as any, container, host);
    (view as any).app = app;
    if (opts?.configOverrides) {
      (view as any).config = {
        get: (k: string) => opts.configOverrides?.[k],
        set: vi.fn(),
        getOrder: () => opts.configOverrides?.order,
        getDisplayName: (id: string) => id,
      };
    }
    return {
      view,
      container,
      host,
      client,
      orgTree,
      spies: {
        triggerSpy,
        openPaperPdf,
        openPaperSplitReading,
        requestOcrRun,
        requestIndexRun,
        openOcrDiagnostic,
        triggerManualSync,
        openLinkText,
      },
      setSnapshot: (next: BaseTableSnapshotDto | null) => {
        currentSnap = next;
      },
    };
  }

  it("W1-05: maps status & year filter enums to localized labels and emits narrow-only pills for Q1/1区/仅PDF", () => {
    const { view, container } = createView();
    view.onload();

    (view as any)._updateFilters({
      status: "needs_repair",
      year: "3y",
      quartile: "Q1",
      casZone: "1区",
      hasPdfOnly: true,
    });

    const pillsWrap = container.querySelector(".pf-active-filter-pills")!;
    const text = pillsWrap.textContent || "";
    expect(text).not.toContain("needs_repair");
    expect(text).not.toContain("3y");
    expect(text).toContain("待修复");
    expect(text).toContain("近 3 年");

    // Narrow-only pills keep Q1, 1区, and 仅 PDF visible & clearable at <780px
    const q1Pill = pillsWrap.querySelector<HTMLButtonElement>(
      '[data-pf-filter-pill="quartile"].pf-kit-filterbar-pill--narrow-only'
    );
    const casPill = pillsWrap.querySelector<HTMLButtonElement>(
      '[data-pf-filter-pill="casZone"].pf-kit-filterbar-pill--narrow-only'
    );
    const pdfPill = pillsWrap.querySelector<HTMLButtonElement>(
      '[data-pf-filter-pill="hasPdfOnly"].pf-kit-filterbar-pill--narrow-only'
    );
    expect(q1Pill).not.toBeNull();
    expect(casPill).not.toBeNull();
    expect(pdfPill).not.toBeNull();

    // Clicking the narrow-only hasPdfOnly pill clears the filter
    pdfPill!.click();
    expect((view as any)._getFilters().hasPdfOnly).toBeFalsy();

    // Verify English locale mapping as well (`ocr_only` & `5y`)
    setLanguage({} as any, "en");
    (view as any)._updateFilters({ status: "ocr_only", year: "5y" });
    const enText =
      container.querySelector(".pf-active-filter-pills")?.textContent || "";
    expect(enText).not.toContain("ocr_only");
    expect(enText).not.toContain("5y");
    expect(enText).toContain("OCR Done");
    expect(enText).toContain("Last 5 yrs");

    view.onunload();
  });

  it("W1-06: protects folder deletion with confirm dialog, clears descendant active selection, and reports RPC failures honestly without local_* fakes", async () => {
    const deleteSpy = vi.fn().mockResolvedValue({
      ok: true,
      tree: {
        folders: [
          {
            id: "f_other",
            parent_id: null,
            name: "水凝胶",
            color: "",
            sort_order: 1,
            path: "水凝胶",
            count: 0,
          },
        ],
        memberships: {},
        counts: { total: 6, uncategorized: 6, missing_pdf: 1 },
      },
    });
    const createFailSpy = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const renameFailSpy = vi.fn().mockRejectedValue(new Error("offline"));
    const assignFailSpy = vi.fn().mockRejectedValue(new Error("offline"));

    const { view, container, orgTree } = createView({
      clientOverrides: {
        orgFolderDelete: deleteSpy,
        orgFolderCreate: createFailSpy,
        orgFolderRename: renameFailSpy,
        orgAssign: assignFailSpy,
      },
    });
    view.onload();
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="org-folder-f_child"]')
      ).not.toBeNull();
    });

    // Activate child folder `f_child`, then request delete on parent `f_root`
    (view as any)._updateFilters({ orgFolderId: "f_child" });
    expect((view as any)._getFilters().orgFolderId).toBe("f_child");

    (view as any)._requestDeleteOrgFolder(orgTree.folders[0]);
    // Must NOT delete immediately before confirmation!
    expect(deleteSpy).not.toHaveBeenCalled();
    const confirmModal = container.querySelector(
      '[data-pf-testid="org-delete-confirm-modal"]'
    );
    expect(confirmModal).not.toBeNull();
    expect(confirmModal?.textContent).toContain("1 个子文件夹");

    // Cancel closes dialog without calling delete
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="org-delete-cancel-btn"]'
      )!
      .click();
    expect(deleteSpy).not.toHaveBeenCalled();

    // Open again and Confirm -> deletes parent AND recursively clears child active selection `f_child`
    (view as any)._requestDeleteOrgFolder(orgTree.folders[0]);
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="org-delete-confirm-btn"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith("f_root");
      expect((view as any)._getFilters().orgFolderId).toBeUndefined();
    });

    // Backend offline/reject on create/rename/assign must NOT fabricate local_* folders or show success
    const created = await (view as any)._createOrgFolder("FakeOffline", null);
    expect(created).toBeNull();
    expect(
      ((view as any)._orgTree?.folders ?? []).some((f: { id: string }) =>
        f.id.startsWith("local_")
      )
    ).toBe(false);
    expect(
      toastQueue
        .items()
        .some((it) => it.tone === "danger" && Boolean(it.onUndo))
    ).toBe(true);

    toastQueue.clear();
    await (view as any)._renameOrgFolder("f_other", "Renamed");
    expect(toastQueue.items().some((it) => it.tone === "danger")).toBe(true);
    expect(
      ((view as any)._orgTree?.folders ?? []).find(
        (f: { id: string }) => f.id === "f_other"
      )?.name
    ).toBe("水凝胶");

    toastQueue.clear();
    await (view as any)._assignPapersToFolder("f_other", ["K_INDEXED"], []);
    expect(toastQueue.items().some((it) => it.tone === "danger")).toBe(true);

    view.onunload();
  });

  it("W1-07: implements WAI-ARIA TreeView keyboard navigation and preserves focused node across sidebar re-renders", async () => {
    const { view, container } = createView();
    view.onload();
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="org-folder-f_root"]')
      ).not.toBeNull();
    });

    const projTree = container.querySelector(
      '[data-pf-testid="org-projects-scroll"]'
    )!;
    expect(projTree.getAttribute("role")).toBe("tree");

    const rootNode = projTree.querySelector<HTMLElement>(
      '[data-pf-org-folder="f_root"]'
    )!;
    const childNode = projTree.querySelector<HTMLElement>(
      '[data-pf-org-folder="f_child"]'
    )!;
    expect(rootNode.getAttribute("role")).toBe("treeitem");
    expect(rootNode.getAttribute("aria-expanded")).toBe("true");
    expect(rootNode.tabIndex).toBe(0);
    expect(childNode.tabIndex).toBe(-1);

    // ArrowDown moves roving focus from f_root to f_child
    rootNode.focus();
    rootNode.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
      })
    );
    expect(dom.window.document.activeElement).toBe(childNode);
    expect(childNode.tabIndex).toBe(0);
    expect(rootNode.tabIndex).toBe(-1);

    // ArrowLeft on leaf child jumps focus back to parent f_root
    childNode.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "ArrowLeft",
        bubbles: true,
      })
    );
    expect(dom.window.document.activeElement).toBe(rootNode);

    // ArrowLeft on expanded parent collapses it AND restores focus to f_root after DOM rebuild
    rootNode.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "ArrowLeft",
        bubbles: true,
      })
    );
    const rebuiltRoot = container.querySelector<HTMLElement>(
      '[data-pf-org-folder="f_root"]'
    )!;
    expect(rebuiltRoot.getAttribute("aria-expanded")).toBe("false");
    expect(dom.window.document.activeElement).toBe(rebuiltRoot);

    // Enter selects f_root and restores focus to f_root after filter re-render
    rebuiltRoot.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    const selectedRoot = container.querySelector<HTMLElement>(
      '[data-pf-org-folder="f_root"]'
    )!;
    expect(selectedRoot.getAttribute("aria-selected")).toBe("true");
    expect(dom.window.document.activeElement).toBe(selectedRoot);

    // Zotero tree also has role="tree", role="treeitem", and ArrowDown navigation
    const zotTree = container.querySelector(
      '[data-pf-testid="org-zotero-scroll"]'
    )!;
    expect(zotTree.getAttribute("role")).toBe("tree");
    const zotItems = zotTree.querySelectorAll<HTMLElement>('[role="treeitem"]');
    expect(zotItems.length).toBeGreaterThanOrEqual(2);
    zotItems[0].focus();
    zotItems[0].dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
      })
    );
    expect(dom.window.document.activeElement).toBe(zotItems[1]);

    view.onunload();
  });

  it("W1-08: isolates per-item _fillMissingPdfs errors, supports Retry Failed and mid-batch Cancel without stuck toast", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({ fetch: { status: "FETCHED_OA" } })
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ fetch: { status: "FETCHED_OA" } })
      .mockResolvedValueOnce({ fetch: { status: "FETCHED_OA" } }); // for retry of item 2

    const { view, container } = createView({
      clientOverrides: { nativeFetchRun: fetchSpy },
    });
    view.onload();

    const r1 = makeRow("M1", { has_pdf: false, doi: "10.1/m1" });
    const r2 = makeRow("M2", { has_pdf: false, doi: "10.1/m2" });
    const r3 = makeRow("M3", { has_pdf: false, doi: "10.1/m3" });
    await (view as any)._fillMissingPdfs([r1, r2, r3]);

    // Item 2 throwing MUST NOT abort item 3!
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    const summary = toastQueue
      .items()
      .find((it) => it.id === "pf-fill-pdf-progress");
    expect(summary).toBeDefined();
    expect(summary!.message).toContain("2/3");
    expect(summary!.message).toContain("1 篇失败");
    expect(summary!.durationMs).toBeLessThan(60000);
    expect(typeof summary!.onUndo).toBe("function");

    // Clicking Retry Failed retries ONLY M2
    summary!.onUndo!();
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(4);
      expect(fetchSpy).toHaveBeenNthCalledWith(4, "10.1/m2", {
        autoSync: false,
        targetZoteroKey: "M2",
      });
    });

    // Mid-batch Cancel via dock cancel button stops remaining items
    let releaseFirst!: (v: unknown) => void;
    const cancelFetchSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        })
    );
    const cancelCase = createView({
      clientOverrides: { nativeFetchRun: cancelFetchSpy },
    });
    cancelCase.view.onload();
    (cancelCase.view as any)._selectedKeys.add("K_NO_PDF");
    (cancelCase.view as any)._syncSelectionUi();
    const p = (cancelCase.view as any)._fillMissingPdfs([r1, r2]);
    const cancelBtn = cancelCase.container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="dock-fill-pdf-cancel"]'
    );
    expect(cancelBtn).not.toBeNull();
    cancelBtn!.click();
    releaseFirst({ fetch: { status: "FETCHED_OA" } });
    await p;
    expect(cancelFetchSpy).toHaveBeenCalledTimes(1);
    expect(
      toastQueue.items().some((it) => it.message.includes("已取消补抓"))
    ).toBe(true);

    view.onunload();
    cancelCase.view.onunload();
  });

  it("W1-09: cleanly separates Offline Degraded Banner, Truly Empty Library, and Filtered Zero Matches", async () => {
    // 1. Offline / snapshot load failure
    const refreshMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("daemon connection refused"))
      .mockResolvedValueOnce({ seq: 2, updated_at: "", rows: {} });
    const offline = createView({
      snapshot: null,
      hostOverrides: { refreshBaseSnapshot: refreshMock },
    });
    offline.view.onload();
    await vi.waitFor(() => {
      expect(
        offline.container.querySelector(
          '[data-pf-testid="base-offline-banner"]'
        )
      ).not.toBeNull();
    });
    expect(offline.container.querySelector(".pf-base-empty")).toBeNull();

    // Retry button triggers refreshBaseSnapshot and transitions to truly empty library
    offline.setSnapshot({ seq: 2, updated_at: "", rows: {} });
    offline.container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-offline-retry"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(
        offline.container.querySelector('[data-pf-empty-kind="empty-library"]')
      ).not.toBeNull();
    });
    expect(
      offline.container.querySelector('[data-pf-testid="base-sync-library"]')
    ).not.toBeNull();
    offline.view.onunload();

    // 3. Filtered zero matches preserves active project folder when clearing filter-bar conditions
    const filtered = createView();
    filtered.view.onload();
    await vi.waitFor(() => {
      expect(
        filtered.container.querySelector('[data-pf-testid="org-folder-f_root"]')
      ).not.toBeNull();
    });
    (filtered.view as any)._updateFilters({
      orgFolderId: "f_root",
      query: "no-such-paper-xyz",
    });
    expect(
      filtered.container.querySelector('[data-pf-empty-kind="filtered"]')
    ).not.toBeNull();
    filtered.container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-reset-filters-empty"]'
      )!
      .click();
    expect((filtered.view as any)._getFilters().query).toBeUndefined();
    expect((filtered.view as any)._getFilters().orgFolderId).toBe("f_root");
    filtered.view.onunload();
  });

  it("W2-01: closes all 6 status badge actions in Table & Card views, Card keyboard nav/More/no_pdf/row_click_action, Table narrow width/_resolveColumns/th sort/Zotero overflow, Dock disable & SidePeek error retry", async () => {
    const memCardSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error("memory timeout"))
      .mockResolvedValueOnce({
        paper_id: "K_NO_PDF",
        updated_at: "",
        facet_count: 1,
        facets: [
          {
            facet: "method",
            label: "方法",
            content: "Recovered facet",
            revision: 1,
            updated_at: "",
          },
        ],
      });

    const { view, container, spies } = createView({
      clientOverrides: { getMemoryCard: memCardSpy },
      configOverrides: { row_click_action: "open_pdf" },
    });
    view.onload();

    // 1. All 6 Table status badges are clickable buttons with SVG icons and trigger §4.1 actions
    const tableBadges = container.querySelectorAll<HTMLButtonElement>(
      "tbody button.pf-badge-outline.is-clickable"
    );
    expect(tableBadges.length).toBe(6);
    for (const b of Array.from(tableBadges)) {
      expect(b.querySelector("svg")).not.toBeNull();
    }
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-status-no-pdf"]'
      )!
      .click();
    expect(spies.triggerSpy).toHaveBeenCalledWith(
      "paperforge:open-orb-tool",
      expect.objectContaining({ tool: "fetch" })
    );
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-status-pdf-only"]'
      )!
      .click();
    expect(spies.requestOcrRun).toHaveBeenCalledWith({
      kind: "papers",
      keys: ["K_PDF_ONLY"],
    });
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="base-status-diag"]')!
      .click();
    expect(spies.openOcrDiagnostic).toHaveBeenCalledWith("K_REPAIR");
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-status-ocr-only"]'
      )!
      .click();
    expect(spies.requestIndexRun).toHaveBeenCalledWith({
      kind: "papers",
      keys: ["K_OCR_ONLY"],
    });
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-status-indexing"]'
      )!
      .click();
    expect(spies.triggerSpy).toHaveBeenCalledWith("paperforge:open-orb-tool", {
      tool: "queue",
    });
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-status-indexed"]'
      )!
      .click();
    expect(spies.openOcrDiagnostic).toHaveBeenCalledWith("K_INDEXED");

    // 2. Sortable <th> supports tabindex=0 + Enter/Space sorting + aria-sort
    const yearTh = container.querySelector<HTMLElement>(
      'thead th[data-pf-col="year"]'
    )!;
    expect(yearTh.tabIndex).toBe(0);
    expect(yearTh.getAttribute("aria-sort")).toBe("none");
    yearTh.focus();
    yearTh.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    const sortedYearTh = container.querySelector<HTMLElement>(
      'thead th[data-pf-col="year"]'
    )!;
    expect(sortedYearTh.getAttribute("aria-sort")).toBe("ascending");
    expect(dom.window.document.activeElement).toBe(sortedYearTh);

    // 3. Dock disables parse button when all selected papers are no_pdf & removes Frontmatter jargon
    (view as any)._selectedKeys.add("K_NO_PDF");
    (view as any)._syncSelectionUi();
    const parseBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="base-run-selected-ocr"]'
    )!;
    expect(parseBtn.disabled).toBe(true);
    expect(parseBtn.title).toContain("缺少 PDF");

    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="dock-move-folder-btn"]'
      )!
      .click();
    const movePop = container.querySelector(
      '[data-pf-testid="dock-move-popover"]'
    )!;
    expect(movePop.textContent).not.toContain("Frontmatter");
    expect(
      movePop.querySelector('[data-pf-testid="dock-fill-missing-pdf-btn"]')
    ).toBeNull();

    // Right-click Assign to Project preserves existing multi-selection
    const rowEl = container.querySelector<HTMLElement>(
      'tr[data-paper-key="K_INDEXED"]'
    )!;
    rowEl.dispatchEvent(
      new dom.window.MouseEvent("contextmenu", { bubbles: true })
    );
    const assignItem = menuItemsCapture.find((m) =>
      m.title.includes("归入项目")
    );
    expect(assignItem).toBeDefined();
    assignItem!.cb();
    expect((view as any)._selectedKeys.has("K_NO_PDF")).toBe(true);
    expect((view as any)._selectedKeys.has("K_INDEXED")).toBe(true);
    expect(parseBtn.disabled).toBe(false);

    // 4. Switch to Card View: keyboard nav, 6 clickable status buttons, More button, no_pdf Fetch button, row_click_action
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-view-mode-cards"]'
      )!
      .click();
    const cardsWrap = container.querySelector<HTMLElement>(
      ".pf-base-cards-wrap"
    )!;
    expect(cardsWrap.tabIndex).toBe(0);
    const cardStatusBtns = cardsWrap.querySelectorAll<HTMLButtonElement>(
      "button.pf-card-status.is-clickable"
    );
    expect(cardStatusBtns.length).toBe(6);
    expect(
      cardsWrap.querySelector('[data-pf-testid="card-fetch-pdf"]')
    ).not.toBeNull();
    expect(
      cardsWrap.querySelectorAll('[data-pf-testid="card-more"]').length
    ).toBe(6);

    // Card keyboard ArrowDown highlights first card, Space opens SidePeek
    cardsWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
      })
    );
    expect(
      cardsWrap
        .querySelector('.pf-paper-card[data-flat-idx="0"]')
        ?.classList.contains("is-kb-active")
    ).toBe(true);

    // Clicking title on K_INDEXED card respects row_click_action="open_pdf"
    const indexedCardTitle = cardsWrap.querySelector<HTMLAnchorElement>(
      '.pf-paper-card[data-paper-key="K_INDEXED"] [data-pf-testid="base-open-note"]'
    )!;
    indexedCardTitle.click();
    expect(spies.openPaperPdf).toHaveBeenCalledWith("K_INDEXED");

    // 5. SidePeek for K_NO_PDF shows Fetch PDF CTA in header and Retry banner on memory failure
    (view as any)._openSidePeek(
      (view as any)._currentFlatItems.find(
        (it: { row: BasePaperRowDto }) => it.row.zotero_key === "K_NO_PDF"
      ).row
    );
    expect(
      container.querySelector('[data-pf-testid="sidepeek-fetch-pdf-btn"]')
    ).not.toBeNull();
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="sidepeek-memory-error"]')
      ).not.toBeNull();
    });
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="sidepeek-memory-retry"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="base-sidepeek-memory"]')
          ?.textContent
      ).toContain("Recovered facet");
    });

    // 6. Narrow <=540px main pane clears inline tableEl.style.width & explicit user column order is respected
    const narrow = createView({
      configOverrides: {
        view_mode: "table",
        order: ["note.title", "note.year"],
      },
    });
    narrow.view.onload();
    const thCols = Array.from(
      narrow.container.querySelectorAll<HTMLElement>("thead th[data-pf-col]")
    ).map((th) => th.getAttribute("data-pf-col"));
    expect(thCols).toEqual(["title", "year"]);
    const mainPane =
      narrow.container.querySelector<HTMLElement>(".pf-org-main-pane")!;
    Object.defineProperty(mainPane, "clientWidth", {
      value: 480,
      configurable: true,
    });
    (narrow.view as any)._persistColumnSizes({
      "note.title": 320,
      "note.year": 80,
    });
    narrow.view.render();
    const tableEl = narrow.container.querySelector<HTMLTableElement>(
      "table.pf-base-table"
    )!;
    expect(tableEl.style.width).toBe("");

    // 7. Zotero out-of-scope overflow count bug fix (onlyOutOfScope maxPills=1 with 3 items -> +2)
    const overflowHost = dom.window.document.createElement("div");
    const multiOutRow = makeRow("K_OUT", {
      collections: [],
      out_of_scope_collections: ["Archive/A", "Archive/B", "Archive/C"],
      zotero_out_of_scope: true,
    });
    (view as any)._renderZoteroSourcePills(
      overflowHost,
      multiOutRow,
      false,
      true
    );
    expect(
      overflowHost.querySelector('[data-pf-testid="zcol-overflow-pill"]')
        ?.textContent
    ).toBe("+2");
    expect(overflowHost.querySelector(".pf-zcol-pill svg")).not.toBeNull();

    // 8. English Review Evidence Matrix has no Chinese `分区`
    setLanguage({} as any, "en");
    const mdEn = buildReviewEvidenceMatrixMarkdown([makeRow("K_EN")]);
    expect(mdEn).toContain("Journal (IF / Partition)");
    expect(mdEn).not.toContain("分区");

    // 9. Dragging papers over collapsed Project Tree card auto-expands it
    vi.useFakeTimers();
    try {
      (view as any)._projectsCardCollapsed = true;
      (view as any)._sidebarSig = "";
      (view as any)._renderSidebar(
        (view as any)._lastRawItems,
        (view as any)._getFilters()
      );
      const projCard = container.querySelector<HTMLElement>(
        '[data-pf-testid="org-card-projects"]'
      )!;
      expect(projCard.classList.contains("is-panel-collapsed")).toBe(true);
      (view as any)._dragPaperKeys = ["K_INDEXED"];
      projCard.dispatchEvent(
        new dom.window.Event("dragenter", { bubbles: true })
      );
      vi.advanceTimersByTime(350);
      expect((view as any)._projectsCardCollapsed).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    view.onunload();
    narrow.view.onunload();
  });

  it("W2-01 (paper-interactions.ts): uses getActiveLang() + i18n keys and catches clipboard.writeText rejection cleanly", async () => {
    setLanguage({} as any, "en");
    const writeText = vi.fn().mockRejectedValue(new Error("permission denied"));
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText } },
      configurable: true,
    });

    const ev = new dom.window.MouseEvent("contextmenu", { bubbles: true });
    openUnifiedPaperContextMenu(ev, {
      key: "K_COPY",
      hasPdf: false,
      indexStatus: "no_pdf",
      onFetchPdf: vi.fn(),
      onAssignProject: vi.fn(),
    });
    expect(menuItemsCapture.some((m) => m.title === "Fetch PDF")).toBe(true);
    expect(menuItemsCapture.some((m) => m.title === "Assign to Project…")).toBe(
      true
    );
    const copyItem = menuItemsCapture.find((m) => m.title.includes("K_COPY"))!;
    copyItem.cb();
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("K_COPY");
      expect(
        noticeMessages.some((m) => m.toLowerCase().includes("clipboard"))
      ).toBe(true);
    });
  });

  it("W2-04 (VirtualList): stops infinite retry storms on fetchPage error, exposes inline Retry row, sets ARIA list/listitem, and protects focus on recycling", async () => {
    const parent = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(parent);

    const fetchPage = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(
        Array.from({ length: 100 }, (_, i) => `Row ${100 + i}`)
      );

    const vlist = new VirtualList<string>(parent, {
      rowHeight: 30,
      overscan: 2,
      maxHeightPx: 120,
      ariaLabel: "Paper files",
      renderRow: (rowEl, item) => {
        const btn = dom.window.document.createElement("button");
        btn.textContent = item;
        rowEl.appendChild(btn);
      },
    });

    expect(vlist.root.getAttribute("role")).toBe("list");
    expect(vlist.root.getAttribute("aria-label")).toBe("Paper files");

    vlist.setRemoteSource(
      200,
      0,
      Array.from({ length: 100 }, (_, i) => `Row ${i}`),
      fetchPage
    );

    const firstRow = vlist.root.querySelector<HTMLElement>(
      '.pf-vlist-row[data-vlist-index="0"]'
    )!;
    expect(firstRow.getAttribute("role")).toBe("listitem");
    expect(firstRow.getAttribute("aria-posinset")).toBe("1");
    expect(firstRow.getAttribute("aria-setsize")).toBe("200");

    // Focus button inside row 0, then scroll far down to page 2 (rows 100+) ->
    // recycling row 0 protects focus on vlist.root instead of dropping to body
    firstRow.querySelector("button")!.focus();
    expect(dom.window.document.activeElement).toBe(
      firstRow.querySelector("button")
    );

    vlist.root.scrollTop = 105 * 30;
    vlist.root.dispatchEvent(new dom.window.Event("scroll"));
    await vi.waitFor(() => {
      expect(fetchPage).toHaveBeenCalledTimes(1);
      expect(
        vlist.root.querySelector('[data-pf-testid="vlist-retry-btn"]')
      ).not.toBeNull();
    });
    expect(dom.window.document.activeElement).toBe(vlist.root);

    // Additional scroll events inside the failed page MUST NOT trigger infinite retry storm
    vlist.root.scrollTop = 108 * 30;
    vlist.root.dispatchEvent(new dom.window.Event("scroll"));
    vlist.root.scrollTop = 112 * 30;
    vlist.root.dispatchEvent(new dom.window.Event("scroll"));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchPage).toHaveBeenCalledTimes(1);

    // Clicking Retry button fetches page 100 and renders real rows
    vlist.root
      .querySelector<HTMLButtonElement>('[data-pf-testid="vlist-retry-btn"]')!
      .click();
    await vi.waitFor(() => {
      expect(fetchPage).toHaveBeenCalledTimes(2);
      expect(vlist.root.textContent).toContain("Row 112");
    });

    vlist.destroy();
  });
});
