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
import { FilterBarState, renderFilterBar } from "../src/uikit/filter-bar";
import { LayerStack } from "../src/uikit/layer-stack";
import { ToastQueue } from "../src/uikit/toast";
import { formatCanonicalIndexStatusLabel } from "../src/views/paper-interactions";
import {
  PaperForgeBasesView,
  type BaseFilterState,
  type PaperForgeBasesHost,
} from "../src/views/paperforge-base-view";

function makeRow(
  key: string,
  overrides: Partial<BasePaperRowDto> & { pdf_file_missing?: boolean } = {}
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
    projects: [],
    org_folder_ids: [],
    doi: `10.1000/${key.toLowerCase()}`,
    ...overrides,
  } as BasePaperRowDto;
}

describe("Spec #4 Base Organizer & Spec #1/#2 Base Closed-Loop Regressions", () => {
  let dom: JSDOM;

  beforeEach(() => {
    menuItemsCapture.length = 0;
    noticeMessages.length = 0;
    dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "https://obsidian.local",
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("Event", dom.window.Event);
    vi.stubGlobal("MouseEvent", dom.window.MouseEvent);
    vi.stubGlobal("KeyboardEvent", dom.window.KeyboardEvent);
    vi.stubGlobal("localStorage", dom.window.localStorage);
    dom.window.localStorage.clear();
    setLanguage({} as any, "zh");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function mountView(opts: {
    rows?: Record<string, BasePaperRowDto>;
    snapshot?: BaseTableSnapshotDto | null;
    lastBaseSnapshotError?: string | null;
    orgTree?: OrgTreeDto | null;
    clientOverrides?: Partial<PaperForgeClient> & Record<string, unknown>;
    hostOverrides?: Partial<PaperForgeBasesHost>;
    configOverrides?: Record<string, unknown>;
  }) {
    let currentSnapshot: BaseTableSnapshotDto | null =
      opts.snapshot !== undefined
        ? opts.snapshot
        : {
            seq: 1,
            updated_at: "2026-12-29T00:00:00Z",
            rows: opts.rows ?? {
              P1: makeRow("P1"),
              P2: makeRow("P2", {
                title: "Paper P2",
                year: "2023",
                impact_factor: "12.0",
              }),
            },
          };

    const listeners = new Map<string, Array<(payload?: unknown) => void>>();
    const triggerSpy = vi.fn((name: string, payload?: unknown) => {
      for (const cb of listeners.get(name) ?? []) cb(payload);
    });
    const emitWorkspace = (name: string, payload?: unknown) => {
      for (const cb of listeners.get(name) ?? []) cb(payload);
    };

    const layerStack = new LayerStack();
    const toastQueue = new ToastQueue();
    const savedFilters = new Map<string, BaseFilterState>();

    const orgTreeMock = vi.fn().mockResolvedValue(
      opts.orgTree !== undefined
        ? opts.orgTree
        : {
            folders: [],
            memberships: {},
            counts: { total: 0, uncategorized: 0, missing_pdf: 0 },
          }
    );

    const clientObj = {
      orgTree: orgTreeMock,
      orgAssign: vi.fn().mockResolvedValue({
        folder_id: "f1",
        added: 1,
        removed: 0,
      }),
      orgFolderDelete: vi.fn().mockResolvedValue({
        deleted_ids: ["f1"],
        updated_notes: 1,
      }),
      getMemoryCard: vi.fn().mockResolvedValue({
        facets: [{ facet: "method", label: "方法", content: "Sample facet" }],
        facet_count: 1,
      }),
      ...opts.clientOverrides,
    } as unknown as PaperForgeClient;

    const refreshBaseSnapshot = vi.fn(async () => currentSnapshot);
    const requestIndexRun = vi.fn(async () => {});
    const requestOcrRun = vi.fn(async () => {});
    const openOcrDiagnostic = vi.fn();
    const triggerManualSync = vi.fn();
    const runningKeys = new Set<string>();

    const host: PaperForgeBasesHost = {
      app: {
        workspace: {
          on: (name: string, cb: (payload?: unknown) => void) => {
            if (!listeners.has(name)) listeners.set(name, []);
            listeners.get(name)!.push(cb);
            return { name, cb } as any;
          },
          offref: (ref: any) => {
            const arr = listeners.get(ref?.name);
            if (!arr) return;
            const idx = arr.indexOf(ref.cb);
            if (idx >= 0) arr.splice(idx, 1);
          },
          trigger: triggerSpy,
        },
        vault: {
          getAbstractFileByPath: () => null,
        },
      } as any,
      layerStack,
      toastQueue,
      lastBaseSnapshotError: opts.lastBaseSnapshotError ?? null,
      getClient: () => clientObj,
      getBaseSnapshotCache: () => currentSnapshot,
      getBaseFilters: (k) => savedFilters.get(k) ?? {},
      setBaseFilters: (k, v) => {
        savedFilters.set(k, v);
      },
      refreshBaseSnapshot,
      isOcrRunningForKey: (k) => runningKeys.has(k),
      openPaperPdf: vi.fn(async () => {}),
      openPaperSplitReading: vi.fn(async () => {}),
      requestOcrRun,
      requestIndexRun,
      triggerManualSync,
      openOcrDiagnostic,
      ...opts.hostOverrides,
    };

    const cfgValues: Record<string, unknown> = {
      show_checkboxes: true,
      show_filter_bar: true,
      ...(opts.configOverrides ?? {}),
    };

    const container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    const view = new PaperForgeBasesView({} as any, container, host);
    (view as any).config = {
      name: "Hub",
      get: (k: string) => cfgValues[k],
      set: (k: string, v: unknown) => {
        cfgValues[k] = v;
      },
      getOrder: () => cfgValues.order,
      getSort: () => cfgValues.sort,
      getDisplayName: () => "",
    };
    view.onload();

    return {
      view,
      container,
      host,
      layerStack,
      toastQueue,
      clientObj,
      orgTreeMock,
      triggerSpy,
      emitWorkspace,
      refreshBaseSnapshot,
      requestIndexRun,
      requestOcrRun,
      openOcrDiagnostic,
      triggerManualSync,
      runningKeys,
      setSnapshot: (next: BaseTableSnapshotDto | null) => {
        currentSnapshot = next;
      },
    };
  }

  it("GAP-BASE-01: renders reachable base-offline-banner via lastBaseSnapshotError even when refreshBaseSnapshot resolves null (never disguised as empty library)", async () => {
    const ctx = mountView({
      snapshot: null,
      lastBaseSnapshotError: "Daemon connection refused",
    });

    await vi.waitFor(() => {
      const banner = ctx.container.querySelector(
        '[data-pf-testid="base-offline-banner"]'
      );
      expect(banner).not.toBeNull();
    });
    expect(
      ctx.container.querySelector('[data-pf-testid="base-sync-library"]')
    ).toBeNull();
    expect(
      ctx.container.querySelector('[data-pf-empty-kind="empty-library"]')
    ).toBeNull();

    // Clicking Retry recovers when daemon comes back online
    const recoveredSnap: BaseTableSnapshotDto = {
      seq: 2,
      updated_at: "2026-12-29T00:01:00Z",
      rows: { P1: makeRow("P1", { title: "Recovered Paper" }) },
    };
    ctx.setSnapshot(recoveredSnap);
    ctx.host.lastBaseSnapshotError = null;
    ctx.container
      .querySelector<HTMLButtonElement>('[data-pf-testid="base-offline-retry"]')!
      .click();

    await vi.waitFor(() => {
      expect(
        ctx.container.querySelector('[data-pf-testid="base-offline-banner"]')
      ).toBeNull();
      expect(ctx.container.textContent).toContain("Recovered Paper");
    });

    ctx.view.onunload();
  });

  it("GAP-BASE-02: treats loaded _orgTree.memberships as authoritative and patches cached snapshot rows so unassigning last folder or deleting only folder leaves zero ghost pills", async () => {
    const rowP1 = makeRow("P1", {
      org_folder_ids: ["f_only"],
      projects: ["Only Project"],
    });
    const tree: OrgTreeDto = {
      folders: [
        {
          id: "f_only",
          parent_id: null,
          name: "Only Project",
          color: "#3b6fd8",
          sort_order: 0,
          path: "Only Project",
          count: 1,
        },
      ],
      memberships: { P1: ["f_only"] },
      counts: { total: 1, uncategorized: 0, missing_pdf: 0 },
    };

    const orgAssign = vi.fn().mockResolvedValue({
      folder_id: "f_only",
      added: 0,
      removed: 1,
      tree: {
        folders: [{ ...tree.folders[0], count: 0 }],
        memberships: { P1: [] },
        counts: { total: 1, uncategorized: 1, missing_pdf: 0 },
      },
    });
    const orgFolderDelete = vi.fn().mockResolvedValue({
      deleted_ids: ["f_only"],
      tree: {
        folders: [],
        memberships: {},
        counts: { total: 1, uncategorized: 1, missing_pdf: 0 },
      },
    });

    const ctx = mountView({
      rows: { P1: rowP1 },
      orgTree: tree,
      clientOverrides: { orgAssign, orgFolderDelete },
    });
    await vi.waitFor(() => {
      expect(
        ctx.container.querySelector('[data-pf-testid="proj-tag-jump"]')
      ).not.toBeNull();
    });

    // 1. Unassign P1 from its last folder -> zero ghost pills, snapshot row patched immediately
    await (ctx.view as any)._assignPapersToFolder("f_only", [], ["P1"]);
    expect(rowP1.org_folder_ids).toEqual([]);
    expect(rowP1.projects).toEqual([]);
    expect(
      ctx.container.querySelector('[data-pf-testid="proj-tag-jump"]')
    ).toBeNull();
    expect((ctx.view as any)._isPaperUncategorized(rowP1)).toBe(true);
    expect((ctx.view as any)._isPaperInFolder(rowP1, "f_only")).toBe(false);

    // 2. Simulate stale snapshot row still carrying projects/org_folder_ids while _orgTree has empty memberships
    rowP1.org_folder_ids = ["f_only"];
    rowP1.projects = ["Only Project"];
    expect((ctx.view as any)._folderIdsForPaper(rowP1)).toEqual([]);
    expect((ctx.view as any)._folderNamesForPaper(rowP1)).toEqual([]);
    expect((ctx.view as any)._isPaperUncategorized(rowP1)).toBe(true);

    // 3. Delete the only folder -> cached snapshot rows immediately cleaned
    await (ctx.view as any)._deleteOrgFolder(tree.folders[0]);
    expect(rowP1.org_folder_ids).toEqual([]);
    expect(rowP1.projects).toEqual([]);
    expect(
      ctx.container.querySelector('[data-pf-testid="proj-tag-jump"]')
    ).toBeNull();

    ctx.view.onunload();
  });

  it("GAP-BASE-03: updates visible .pf-paper-card live in Cards view on changedKeys & progressOnly without hidden tbody hijacking", async () => {
    const rowP1 = makeRow("P1", {
      ocr_status: "pending",
      index_status: "pdf_only",
      valid_vector_count: 0,
      user_ann_count: 0,
    });
    const ctx = mountView({
      rows: { P1: rowP1 },
      configOverrides: { view_mode: "cards" },
    });

    await vi.waitFor(() => {
      expect(
        ctx.container.querySelector('.pf-paper-card[data-paper-key="P1"]')
      ).not.toBeNull();
    });
    // Hidden tbody is still connected in DOM!
    expect((ctx.view as any)._tbodyEl?.isConnected).toBe(true);
    expect(
      ctx.container.querySelector('[data-pf-testid="card-status-pdf-only"]')
    ).not.toBeNull();

    // 1. progressOnly tick when P1 starts indexing -> card updates to "索引中"
    ctx.runningKeys.add("P1");
    ctx.emitWorkspace("paperforge:state-changed", {
      progressOnly: true,
      changedKeys: ["P1"],
    });
    expect(
      ctx.container.querySelector('[data-pf-testid="card-status-indexing"]')
        ?.textContent
    ).toContain("索引中");

    // 2. Completion state-changed with changedKeys -> card updates to "已索引" and new annotation count
    ctx.runningKeys.delete("P1");
    ctx.setSnapshot({
      seq: 2,
      updated_at: "2026-12-29T00:02:00Z",
      rows: {
        P1: makeRow("P1", {
          ocr_status: "done",
          index_status: "indexed",
          valid_vector_count: 12,
          user_ann_count: 5,
        }),
      },
    });
    ctx.emitWorkspace("paperforge:state-changed", {
      changedKeys: ["P1"],
    });
    const updatedCard = ctx.container.querySelector(
      '.pf-paper-card[data-paper-key="P1"]'
    )!;
    expect(
      updatedCard.querySelector('[data-pf-testid="card-status-indexed"]')
        ?.textContent
    ).toContain("已索引");
    expect(updatedCard.textContent).toContain("5 条批注");

    ctx.view.onunload();
  });

  it("GAP-BASE-04: reloads _orgTree on state-changed, detects org/out-of-scope diffs in _rowNeedsFullRender, and refreshes open SidePeek in-place", async () => {
    const rowP1 = makeRow("P1", {
      ocr_status: "pending",
      index_status: "pdf_only",
    });
    let treeVersion = 1;
    const orgTreeMock = vi.fn(async (): Promise<OrgTreeDto> => {
      if (treeVersion === 1) {
        return {
          folders: [
            {
              id: "f1",
              parent_id: null,
              name: "Alpha",
              color: "#3b6fd8",
              sort_order: 0,
              path: "Alpha",
              count: 0,
            },
          ],
          memberships: {},
          counts: { total: 1, uncategorized: 1, missing_pdf: 0 },
        };
      }
      return {
        folders: [
          {
            id: "f1",
            parent_id: null,
            name: "Alpha",
            color: "#3b6fd8",
            sort_order: 0,
            path: "Alpha",
            count: 1,
          },
        ],
        memberships: { P1: ["f1"] },
        counts: { total: 1, uncategorized: 0, missing_pdf: 0 },
      };
    });

    const ctx = mountView({
      rows: { P1: rowP1 },
      clientOverrides: { orgTree: orgTreeMock },
    });
    await vi.waitFor(() => {
      expect(orgTreeMock).toHaveBeenCalledTimes(1);
    });

    // Verify _rowNeedsFullRender covers projects, org_folder_ids, collections, zotero_out_of_scope
    expect(
      (ctx.view as any)._rowNeedsFullRender(
        makeRow("X", { projects: ["A"] }),
        makeRow("X", { projects: ["B"] }),
        {}
      )
    ).toBe(true);
    expect(
      (ctx.view as any)._rowNeedsFullRender(
        makeRow("X", { org_folder_ids: ["f1"] }),
        makeRow("X", { org_folder_ids: [] }),
        {}
      )
    ).toBe(true);
    expect(
      (ctx.view as any)._rowNeedsFullRender(
        makeRow("X", { collections: ["C1"] }),
        makeRow("X", { collections: ["C2"] }),
        {}
      )
    ).toBe(true);
    expect(
      (ctx.view as any)._rowNeedsFullRender(
        makeRow("X", { zotero_out_of_scope: false }),
        makeRow("X", { zotero_out_of_scope: true }),
        {}
      )
    ).toBe(true);

    // Open SidePeek for P1
    (ctx.view as any)._openSidePeek(rowP1);
    expect(
      ctx.container.querySelector('[data-pf-testid="base-sidepeek-body"]')
        ?.textContent
    ).toContain("仅 PDF");

    // External org + status mutation arrives via paperforge:state-changed
    treeVersion = 2;
    ctx.setSnapshot({
      seq: 3,
      updated_at: "2026-12-29T00:03:00Z",
      rows: {
        P1: makeRow("P1", {
          ocr_status: "done",
          index_status: "indexed",
          valid_vector_count: 8,
        }),
      },
    });
    ctx.emitWorkspace("paperforge:state-changed", { changedKeys: ["P1"] });

    await vi.waitFor(() => {
      expect(orgTreeMock).toHaveBeenCalledTimes(2);
      const bodyText =
        ctx.container.querySelector('[data-pf-testid="base-sidepeek-body"]')
          ?.textContent ?? "";
      expect(bodyText).toContain("已索引");
      expect(bodyText).toContain("Alpha");
    });

    ctx.view.onunload();
  });

  it("GAP-BASE-07: displays deduplicated subtree counts identically in left sidebar and Selection Dock Move popover", async () => {
    const tree: OrgTreeDto = {
      folders: [
        {
          id: "f_parent",
          parent_id: null,
          name: "Parent",
          color: "#3b6fd8",
          sort_order: 0,
          path: "Parent",
          count: 99, // Stale raw backend count with orphans
        },
        {
          id: "f_child",
          parent_id: "f_parent",
          name: "Child",
          color: "#2f7a4f",
          sort_order: 1,
          path: "Parent/Child",
          count: 77,
        },
      ],
      memberships: {
        // P1 is in BOTH parent and child -> deduplicated subtree count for Parent must be 2 (P1 + P2), NOT 3 and NOT 99!
        P1: ["f_parent", "f_child"],
        P2: ["f_child"],
        ORPHAN_DELETED: ["f_parent"],
      },
      counts: { total: 2, uncategorized: 0, missing_pdf: 0 },
    };
    const ctx = mountView({
      rows: { P1: makeRow("P1"), P2: makeRow("P2") },
      orgTree: tree,
    });
    await vi.waitFor(() => {
      expect(
        ctx.container.querySelector('[data-pf-testid="org-folder-f_parent"]')
      ).not.toBeNull();
    });

    const sidebarParentCount = ctx.container
      .querySelector(
        '[data-pf-testid="org-folder-f_parent"] .pf-org-tree-count'
      )
      ?.textContent?.trim();
    const sidebarChildCount = ctx.container
      .querySelector('[data-pf-testid="org-folder-f_child"] .pf-org-tree-count')
      ?.textContent?.trim();
    expect(sidebarParentCount).toBe("2");
    expect(sidebarChildCount).toBe("2");

    // Select P1 and open Dock Move popover
    ctx.container
      .querySelector<HTMLInputElement>('input[data-pf-select-key="P1"]')!
      .click();
    ctx.container
      .querySelector<HTMLButtonElement>('[data-pf-testid="dock-move-folder-btn"]')!
      .click();

    const dockParentCount = ctx.container
      .querySelector(
        '[data-pf-testid="dock-move-folder-f_parent"] .pf-dock-pop-count'
      )
      ?.textContent?.trim();
    const dockChildCount = ctx.container
      .querySelector(
        '[data-pf-testid="dock-move-folder-f_child"] .pf-dock-pop-count'
      )
      ?.textContent?.trim();
    expect(dockParentCount).toBe(sidebarParentCount);
    expect(dockChildCount).toBe(sidebarChildCount);

    ctx.view.onunload();
  });

  it("GAP-BASE-12: uses additive copy drag ghost/dropEffect, reports actual res.added with Undo & already-in-folder toast, restores collapsed sidebar on cancel, and clears _dragExpandTimer on onunload", async () => {
    vi.useFakeTimers();
    const tree: OrgTreeDto = {
      folders: [
        {
          id: "f_root",
          parent_id: null,
          name: "Root",
          color: "#3b6fd8",
          sort_order: 0,
          path: "Root",
          count: 1,
        },
        {
          id: "f_sub",
          parent_id: "f_root",
          name: "Sub",
          color: "#2f7a4f",
          sort_order: 1,
          path: "Root/Sub",
          count: 0,
        },
      ],
      memberships: { P1: ["f_root"] },
      counts: { total: 2, uncategorized: 1, missing_pdf: 0 },
    };

    const orgAssign = vi
      .fn()
      // 1st call: adding [P1, P2] where P1 already in f_root -> actual added = 1
      .mockResolvedValueOnce({
        folder_id: "f_root",
        added: 1,
        removed: 0,
        tree: {
          ...tree,
          memberships: { P1: ["f_root"], P2: ["f_root"] },
        },
      })
      // 2nd call (Undo): removes only newly-added P2
      .mockResolvedValueOnce({
        folder_id: "f_root",
        added: 0,
        removed: 1,
        tree: {
          ...tree,
          memberships: { P1: ["f_root"], P2: [] },
        },
      })
      // 3rd call: adding P1 when already in f_root -> added = 0
      .mockResolvedValueOnce({
        folder_id: "f_root",
        added: 0,
        removed: 0,
        tree: {
          ...tree,
          memberships: { P1: ["f_root"], P2: [] },
        },
      });

    const ctx = mountView({
      rows: { P1: makeRow("P1"), P2: makeRow("P2") },
      orgTree: tree,
      clientOverrides: { orgAssign },
      configOverrides: { org_sidebar_collapsed: true },
    });
    await Promise.resolve();
    await Promise.resolve();
    ctx.view.render();

    // Verify collapsed sidebar auto-expands on dragstart and restores collapsed on cancelled dragend
    expect((ctx.view as any)._sidebarCollapsed).toBe(true);
    const rowEl = ctx.container.querySelector<HTMLElement>(
      'tr.pf-base-row[data-paper-key="P2"]'
    )!;
    let capturedGhostText = "";
    const dt: any = {
      effectAllowed: "",
      dropEffect: "",
      types: ["application/x-paperforge-papers"],
      setData: vi.fn(),
      getData: () => JSON.stringify(["P2"]),
      setDragImage: (el: HTMLElement) => {
        capturedGhostText = el.textContent || "";
      },
    };
    const dragStartEv = new dom.window.Event("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(dragStartEv, "dataTransfer", { value: dt });
    rowEl.dispatchEvent(dragStartEv);

    expect((ctx.view as any)._sidebarCollapsed).toBe(false);
    expect(dt.effectAllowed).toBe("copy");
    expect(capturedGhostText).toContain("加入项目");
    expect(capturedGhostText).not.toContain("移入项目");

    // Dragover on folder sets dropEffect = "copy"
    (ctx.view as any)._collapsedOrgFolders.add("f_root");
    (ctx.view as any)._sidebarSig = "";
    ctx.view.render();
    const folderEl = ctx.container.querySelector<HTMLElement>(
      '[data-pf-testid="org-folder-f_root"]'
    )!;
    const dragEnterEv = new dom.window.Event("dragenter", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(dragEnterEv, "dataTransfer", { value: dt });
    folderEl.dispatchEvent(dragEnterEv);
    expect((ctx.view as any)._dragExpandTimer).not.toBeNull();

    const dragOverEv = new dom.window.Event("dragover", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(dragOverEv, "dataTransfer", { value: dt });
    folderEl.dispatchEvent(dragOverEv);
    expect(dt.dropEffect).toBe("copy");

    // Cancel drag without drop -> sidebar restores back to collapsed!
    rowEl.dispatchEvent(new dom.window.Event("dragend", { bubbles: true }));
    expect((ctx.view as any)._sidebarCollapsed).toBe(true);

    // Verify _assignPapersToFolder reports actual res.added=1 with Undo removing ONLY P2
    await (ctx.view as any)._assignPapersToFolder("f_root", ["P1", "P2"], []);
    const addedToast = ctx.toastQueue.items().at(-1)!;
    expect(addedToast.message).toContain("1 篇文献加入");
    expect(typeof addedToast.onUndo).toBe("function");
    addedToast.onUndo!();
    await Promise.resolve();
    await Promise.resolve();
    expect(orgAssign).toHaveBeenNthCalledWith(2, {
      folder_id: "f_root",
      add_keys: [],
      remove_keys: ["P2"],
    });

    // Verify res.added === 0 reports honest "已在目标项目中"
    await (ctx.view as any)._assignPapersToFolder("f_root", ["P1"], []);
    const dupToast = ctx.toastQueue.items().at(-1)!;
    expect(dupToast.message).toContain("已在目标项目中");
    expect(dupToast.onUndo).toBeUndefined();

    // Verify onunload clears active _dragExpandTimer
    (ctx.view as any)._dragPaperKeys = ["P2"];
    const enter2 = new dom.window.Event("dragenter", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(enter2, "dataTransfer", { value: dt });
    folderEl.dispatchEvent(enter2);
    expect((ctx.view as any)._dragExpandTimer).not.toBeNull();
    ctx.view.onunload();
    expect((ctx.view as any)._dragExpandTimer).toBeNull();
    vi.advanceTimersByTime(1000);
  });

  it("GAP-BASE-13: cancels stale sidebar scroll rAF and ignores transient scrollTop=0 clamping during restore & onunload", async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let rafSeq = 1;
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      const id = rafSeq++;
      rafQueue.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", rafSpy);
    vi.stubGlobal("cancelAnimationFrame", cancelRafSpy);

    const tree: OrgTreeDto = {
      folders: [
        {
          id: "f1",
          parent_id: null,
          name: "Folder 1",
          color: "#3b6fd8",
          sort_order: 0,
          path: "Folder 1",
          count: 1,
        },
      ],
      memberships: { P1: ["f1"] },
      counts: { total: 1, uncategorized: 0, missing_pdf: 0 },
    };

    const ctx = mountView({ rows: { P1: makeRow("P1") }, orgTree: tree });
    await vi.waitFor(() => {
      expect(
        ctx.container.querySelector('[data-pf-testid="org-projects-scroll"]')
      ).not.toBeNull();
    });

    // Simulate user scrolled down to 240
    const projScroll = ctx.container.querySelector<HTMLElement>(
      '[data-pf-testid="org-projects-scroll"]'
    )!;
    projScroll.scrollTop = 240;
    projScroll.dispatchEvent(new dom.window.Event("scroll"));
    expect((ctx.view as any)._projectsScrollTop).toBe(240);

    // Trigger rapid sidebar rebuild #1
    (ctx.view as any)._sidebarSig = "";
    (ctx.view as any)._renderSidebar((ctx.view as any)._lastRawItems, {});
    const firstRafId = (ctx.view as any)._sidebarScrollRafId;
    expect(firstRafId).not.toBeNull();

    // Transient clamp to 0 before rAF fires must NOT overwrite _projectsScrollTop
    const newProjScroll = ctx.container.querySelector<HTMLElement>(
      '[data-pf-testid="org-projects-scroll"]'
    )!;
    newProjScroll.scrollTop = 0;
    newProjScroll.dispatchEvent(new dom.window.Event("scroll"));
    expect((ctx.view as any)._projectsScrollTop).toBe(240);

    // Trigger rapid sidebar rebuild #2 -> cancels firstRafId!
    (ctx.view as any)._sidebarSig = "";
    (ctx.view as any)._renderSidebar((ctx.view as any)._lastRawItems, {});
    expect(cancelRafSpy).toHaveBeenCalledWith(firstRafId);

    // onunload cancels any remaining pending sidebar rAF
    const secondRafId = (ctx.view as any)._sidebarScrollRafId;
    expect(secondRafId).not.toBeNull();
    ctx.view.onunload();
    expect(cancelRafSpy).toHaveBeenCalledWith(secondRafId);
    expect((ctx.view as any)._sidebarScrollRafId).toBeNull();
  });

  it("GAP-BASE-14: omits auto-inserted projects column when 0 folders exist, disables fixed-height virtualization at <=540px, and renders compact project + out-of-scope tags", async () => {
    // 1. Zero project folders -> projects column NOT auto-inserted
    const ctxEmptyOrg = mountView({
      rows: { P1: makeRow("P1") },
      orgTree: {
        folders: [],
        memberships: {},
        counts: { total: 1, uncategorized: 1, missing_pdf: 0 },
      },
    });
    await vi.waitFor(() => {
      expect(ctxEmptyOrg.orgTreeMock).toHaveBeenCalled();
    });
    ctxEmptyOrg.view.render();
    expect(
      ctxEmptyOrg.container.querySelector('th[data-pf-col="projects"]')
    ).toBeNull();
    ctxEmptyOrg.view.onunload();

    // 2. Narrow <=540px with 550 rows -> disables fixed-height virtualization & shows compact project + out-of-scope tags
    const manyRows: Record<string, BasePaperRowDto> = {};
    for (let i = 0; i < 550; i += 1) {
      const k = `K_${i}`;
      manyRows[k] = makeRow(k, {
        zotero_out_of_scope: i === 0,
        out_of_scope_collections: i === 0 ? ["NeuroArchive"] : [],
      });
    }
    const ctxNarrow = mountView({
      rows: manyRows,
      orgTree: {
        folders: [
          {
            id: "f_proj",
            parent_id: null,
            name: "Spine",
            color: "#3b6fd8",
            sort_order: 0,
            path: "Spine",
            count: 1,
          },
        ],
        memberships: { K_0: ["f_proj"] },
        counts: { total: 550, uncategorized: 549, missing_pdf: 0 },
      },
      configOverrides: { virtual_scroll: true },
    });
    await vi.waitFor(() => {
      expect(ctxNarrow.orgTreeMock).toHaveBeenCalled();
    });
    // Simulate <=540px main pane width
    const mainPane = (ctxNarrow.view as any)._mainPaneEl as HTMLElement;
    Object.defineProperty(mainPane, "clientWidth", {
      value: 500,
      configurable: true,
    });
    ctxNarrow.view.render();

    expect((ctxNarrow.view as any)._virtualActive).toBe(false);
    expect(
      ctxNarrow.container.querySelector("tr.pf-base-virtual-spacer")
    ).toBeNull();
    const firstCompactSub = ctxNarrow.container.querySelector(
      'tr.pf-base-row[data-paper-key="K_0"] .pf-base-compact-sub'
    )!;
    expect(firstCompactSub).not.toBeNull();
    expect(
      firstCompactSub.querySelector('[data-pf-testid="base-compact-proj-tag"]')
        ?.textContent
    ).toContain("Spine");
    expect(
      firstCompactSub.querySelector('[data-pf-testid="zcol-out-of-scope-pill"]')
    ).not.toBeNull();

    ctxNarrow.view.onunload();
  });

  it("GAP-BASE-15: renders positive zero-states with CTAs, preserves FilterBar option focus & closes on Reset, preserves Dock search across toggles, unregisters dock LayerStack on empty, and adds Cards toolbar + grid ArrowUp/ArrowDown", async () => {
    // A. FilterBar focus preservation & Reset cleanup
    const filterHost = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(filterHost);
    const fbState = new FilterBarState();
    const fbLayerStack = new LayerStack();
    const fbFields = [
      {
        key: "quartile",
        label: "JCR",
        options: [
          { value: "Q1", label: "Q1" },
          { value: "Q2", label: "Q2" },
        ],
      },
    ];
    const rerenderFb = () => {
      filterHost.textContent = "";
      renderFilterBar(filterHost, {
        state: fbState,
        fields: fbFields,
        layerStack: fbLayerStack,
        layerId: "pf-base-filterbar-picker",
        onChange: rerenderFb,
      });
    };
    rerenderFb();
    filterHost
      .querySelector<HTMLButtonElement>('[data-pf-testid="base-filter-add"]')!
      .click();
    expect(fbState.pickerOpen).toBe(true);
    expect(fbLayerStack.hasOpen()).toBe(true);
    const q2Opt = filterHost.querySelector<HTMLElement>(
      '[data-pf-filter-opt="Q2"]'
    )!;
    q2Opt.click();
    // Focus preserved on re-rendered Q2 option!
    expect(
      dom.window.document.activeElement?.getAttribute("data-pf-filter-opt")
    ).toBe("Q2");
    // Clicking Reset closes pickerOpen and unregisters LayerStack
    filterHost
      .querySelector<HTMLButtonElement>(".pf-kit-filterbar-clear")!
      .click();
    expect(fbState.pickerOpen).toBe(false);
    expect(fbLayerStack.hasOpen()).toBe(false);

    // B. Positive cleared zero-states (inbox, uncategorized, missing_pdf) + Dock LayerStack cleanup + Dock search preservation + Cards parity
    const manyFolders = Array.from({ length: 12 }, (_, i) => ({
      id: `f_${i}`,
      parent_id: null,
      name: i === 11 ? "TargetSpecialFolder" : `Project ${i}`,
      color: "#3b6fd8",
      sort_order: i,
      path: i === 11 ? "TargetSpecialFolder" : `Project ${i}`,
      count: i === 0 ? 4 : 0,
    }));
    const ctx = mountView({
      rows: {
        P1: makeRow("P1", { title: "Alpha", year: "2022", impact_factor: "5.0" }),
        P2: makeRow("P2", { title: "Beta", year: "2025", impact_factor: "30.0" }),
        P3: makeRow("P3", { title: "Gamma", year: "2024", impact_factor: "15.0" }),
        P4: makeRow("P4", { title: "Delta", year: "2023", impact_factor: "20.0" }),
      },
      orgTree: {
        folders: manyFolders,
        memberships: {
          P1: ["f_0"],
          P2: ["f_0"],
          P3: ["f_0"],
          P4: ["f_0"],
        },
        counts: { total: 4, uncategorized: 0, missing_pdf: 0 },
      },
      clientOverrides: {
        orgAssign: vi.fn().mockResolvedValue({
          folder_id: "f_11",
          added: 1,
          removed: 0,
        }),
      },
    });
    await vi.waitFor(() => {
      expect(ctx.orgTreeMock).toHaveBeenCalled();
    });

    // Preserve Dock Move search across checkbox toggle
    ctx.container
      .querySelector<HTMLInputElement>('input[data-pf-select-key="P1"]')!
      .click();
    ctx.container
      .querySelector<HTMLButtonElement>('[data-pf-testid="dock-move-folder-btn"]')!
      .click();
    const searchEl = ctx.container.querySelector<HTMLInputElement>(
      '[data-pf-testid="dock-move-folder-search"]'
    )!;
    searchEl.focus();
    searchEl.value = "TargetSpecial";
    searchEl.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const specialCb = ctx.container.querySelector<HTMLInputElement>(
      '[data-pf-testid="dock-move-folder-f_11"] input[type="checkbox"]'
    )!;
    specialCb.checked = true;
    specialCb.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    const searchAfter = ctx.container.querySelector<HTMLInputElement>(
      '[data-pf-testid="dock-move-folder-search"]'
    )!;
    expect(searchAfter.value).toBe("TargetSpecial");

    // Switching to an empty smartView unregisters pf-base-dock-move from LayerStack!
    expect(ctx.layerStack.hasOpen()).toBe(true);
    (ctx.view as any)._updateFilters({ smartView: "inbox" });
    expect(ctx.layerStack.hasOpen()).toBe(false);
    expect(
      ctx.container.querySelector('[data-pf-empty-kind="empty-inbox"]')
    ).not.toBeNull();
    expect(
      ctx.container.querySelector('[data-pf-testid="base-empty-view-all"]')
    ).not.toBeNull();
    expect(
      ctx.container.querySelector('[data-pf-testid="base-empty-fetch-new"]')
    ).not.toBeNull();

    (ctx.view as any)._updateFilters({ smartView: "uncategorized" });
    expect(
      ctx.container.querySelector('[data-pf-empty-kind="empty-uncategorized"]')
    ).not.toBeNull();
    expect(
      ctx.container.querySelector('[data-pf-testid="base-empty-view-all"]')
    ).not.toBeNull();

    (ctx.view as any)._updateFilters({ smartView: "missing_pdf" });
    expect(
      ctx.container.querySelector('[data-pf-empty-kind="empty-missing-pdf"]')
    ).not.toBeNull();
    ctx.container
      .querySelector<HTMLButtonElement>('[data-pf-testid="base-empty-view-all"]')!
      .click();

    // Cards view parity: Select All, Sort dropdown/dir, and smart 2-col grid ArrowDown/ArrowUp
    ctx.container
      .querySelector<HTMLButtonElement>('[data-pf-testid="base-view-mode-cards"]')!
      .click();
    const selectAllCards = ctx.container.querySelector<HTMLInputElement>(
      '[data-pf-testid="cards-select-all"]'
    )!;
    expect(selectAllCards).not.toBeNull();
    selectAllCards.checked = true;
    selectAllCards.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    expect((ctx.view as any)._selectedKeys.size).toBe(4);

    // Sort by impact_factor DESC -> Beta (30.0) first
    const sortSel = ctx.container.querySelector<HTMLSelectElement>(
      '[data-pf-testid="cards-sort-select"]'
    )!;
    sortSel.value = "impact_factor";
    sortSel.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    expect(
      ctx.container
        .querySelector(".pf-paper-card")
        ?.getAttribute("data-paper-key")
    ).toBe("P2");
    // Flip sort direction via cards-sort-dir -> Alpha (5.0) first
    ctx.container
      .querySelector<HTMLButtonElement>('[data-pf-testid="cards-sort-dir"]')!
      .click();
    expect(
      ctx.container
        .querySelector(".pf-paper-card")
        ?.getAttribute("data-paper-key")
    ).toBe("P1");

    // Smart grid navigation: ArrowDown (-1 -> 0 -> 2), ArrowRight (2 -> 3), ArrowUp (3 -> 1), ArrowLeft (1 -> 0)
    (ctx.view as any)._focusedRowIdx = -1;
    const cardsWrap = (ctx.view as any)._cardsWrapEl as HTMLElement;
    cardsWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
    );
    expect((ctx.view as any)._focusedRowIdx).toBe(0);
    cardsWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
    );
    expect((ctx.view as any)._focusedRowIdx).toBe(2);
    cardsWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
    );
    expect((ctx.view as any)._focusedRowIdx).toBe(3);
    cardsWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })
    );
    expect((ctx.view as any)._focusedRowIdx).toBe(1);
    cardsWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })
    );
    expect((ctx.view as any)._focusedRowIdx).toBe(0);

    ctx.view.onunload();
  });

  it("Spec #1 & #2 Base fixes: GAP-OCR-08 (force OCR), GAP-OCR-13 (pdf_file_missing), GAP-OCR-14 (canonical 6-state Table+Card badges), GAP-FETCH-03 (targetZoteroKey), GAP-FETCH-08 (canonical fetch + login-wall unlock + empty query)", async () => {
    const rows: Record<string, BasePaperRowDto> = {
      K_INDEXED: makeRow("K_INDEXED", {
        has_pdf: true,
        ocr_status: "done",
        index_status: "indexed",
        valid_vector_count: 10,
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
      K_PDF_ONLY: makeRow("K_PDF_ONLY", {
        has_pdf: true,
        ocr_status: "pending",
        index_status: "pdf_only",
      }),
      K_REPAIR: makeRow("K_REPAIR", {
        has_pdf: true,
        ocr_status: "failed",
        index_status: "needs_repair",
      }),
      K_MISSING_FILE: makeRow("K_MISSING_FILE", {
        has_pdf: true,
        pdf_file_missing: true,
        ocr_status: "pending",
        index_status: undefined,
        doi: "10.1000/missing-file",
      }),
    };

    const nativeFetchRun = vi
      .fn()
      .mockResolvedValueOnce({ fetch: { status: "SAVED" } })
      .mockResolvedValueOnce({
        fetch: { status: "WEBVPN_EXPIRED", manual_url: "https://vpn.edu/login" },
      });
    const nativeFetchUnlock = vi
      .fn()
      .mockResolvedValue({ launched: true, completed: true, unlocked: true });

    const ctx = mountView({
      rows,
      clientOverrides: {
        nativeFetchRun,
        nativeFetchUnlock,
        sync: vi.fn().mockResolvedValue({}),
      },
    });

    // GAP-OCR-08: Right-click onRunOcr passes force: true
    menuItemsCapture.length = 0;
    const indexedRowEl = ctx.container.querySelector<HTMLElement>(
      'tr.pf-base-row[data-paper-key="K_INDEXED"]'
    )!;
    indexedRowEl.dispatchEvent(
      new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })
    );
    const rerunItem = menuItemsCapture.find((m) => m.title.includes("重新解析 OCR"));
    expect(rerunItem).toBeDefined();
    rerunItem!.cb();
    expect(ctx.requestIndexRun).toHaveBeenCalledWith({
      kind: "papers",
      keys: ["K_INDEXED"],
      force: true,
    });

    // GAP-OCR-13: pdf_file_missing matches status="no_pdf" and smartView="missing_pdf", excluded from "pending"
    expect(
      (ctx.view as any)._matchesFilters(rows.K_MISSING_FILE, { status: "no_pdf" })
    ).toBe(true);
    expect(
      (ctx.view as any)._matchesFilters(rows.K_MISSING_FILE, {
        smartView: "missing_pdf",
      })
    ).toBe(true);
    expect(
      (ctx.view as any)._matchesFilters(rows.K_MISSING_FILE, { status: "pending" })
    ).toBe(false);
    expect(
      ctx.container
        .querySelector('[data-pf-testid="org-smart-missing_pdf"] .pf-org-tree-count')
        ?.textContent?.trim()
    ).toBe("1");

    // GAP-OCR-14: Table and Card 6-state labels match formatCanonicalIndexStatusLabel in ZH and EN
    const statusKeys = [
      ["K_INDEXED", "indexed"],
      ["K_OCR_ONLY", "indexed_text_only"],
      ["K_INDEXING", "indexing"],
      ["K_PDF_ONLY", "pdf_only"],
      ["K_REPAIR", "needs_repair"],
      ["K_MISSING_FILE", "no_pdf"],
    ] as const;
    for (const lang of ["zh", "en"] as const) {
      setLanguage({} as any, lang);
      (ctx.view as any)._setViewMode("table");
      ctx.view.render();
      for (const [k, st] of statusKeys) {
        const expected = formatCanonicalIndexStatusLabel(st, lang);
        const badgeText = ctx.container.querySelector(
          `tr.pf-base-row[data-paper-key="${k}"] td.pf-base-cell-ocr_status`
        )?.textContent;
        expect(badgeText).toContain(expected);
      }
      (ctx.view as any)._setViewMode("cards");
      ctx.view.render();
      for (const [k, st] of statusKeys) {
        const expected = formatCanonicalIndexStatusLabel(st, lang);
        const cardBadge = ctx.container.querySelector(
          `.pf-paper-card[data-paper-key="${k}"] .pf-card-status`
        )?.textContent;
        expect(cardBadge).toContain(expected);
      }
    }

    // GAP-FETCH-03: _triggerFetchPdfForRow passes targetZoteroKey
    setLanguage({} as any, "zh");
    (ctx.view as any)._triggerFetchPdfForRow(rows.K_MISSING_FILE);
    expect(ctx.triggerSpy).toHaveBeenCalledWith(
      "paperforge:open-orb-tool",
      expect.objectContaining({
        tool: "fetch",
        targetZoteroKey: "K_MISSING_FILE",
        prefillQueries: ["10.1000/missing-file"],
        autoSubmit: true,
      })
    );

    // GAP-FETCH-08: _fillMissingPdfs counts SAVED via isCanonicalFetchSuccess, handles WEBVPN_EXPIRED login-wall with Chrome unlock CTA, and records empty-query failure honestly
    await (ctx.view as any)._fillMissingPdfs([
      makeRow("F_SAVED", { has_pdf: false, doi: "10.1000/saved" }),
      makeRow("F_VPN", { has_pdf: false, doi: "10.1000/vpn" }),
      makeRow("F_EMPTY", { has_pdf: false, doi: "", title: "" }),
    ]);
    const finalToast = ctx.toastQueue.items().at(-1)!;
    expect(finalToast.message).toContain("1/3");
    expect(finalToast.message).toContain("登录/验证墙");
    expect(finalToast.message).toContain("缺少标题/DOI");
    expect(finalToast.undoLabel).toContain("Chrome");
    finalToast.onUndo!();
    await vi.waitFor(() => {
      expect(nativeFetchUnlock).toHaveBeenCalledWith({
        url: "https://vpn.edu/login",
        doi: "10.1000/vpn",
        wait: true,
      });
    });

    ctx.view.onunload();
  });
});
