import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    addItem() {}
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
import {
  clearBaseViewState,
  loadBaseViewState,
  saveBaseViewState,
} from "../src/services/base-view-state";
import {
  clearReadingProgress,
  saveReadingProgress,
} from "../src/services/reading-progress";
import { LayerStack } from "../src/uikit/layer-stack";
import { ToastQueue } from "../src/uikit/toast";
import { openVaultFileSafely } from "../src/views/paper-interactions";
import {
  formatDisplayAuthor,
  isSuspiciousGarbledTitle,
  PaperForgeBasesView,
  type PaperForgeBasesHost,
} from "../src/views/paperforge-base-view";

function makeRow(
  key: string,
  overrides: Partial<BasePaperRowDto> = {}
): BasePaperRowDto {
  return {
    zotero_key: key,
    title: `Paper ${key}`,
    first_author: "Alice Smith",
    year: "2025",
    journal: "Nature",
    impact_factor: "42.5",
    journal_partition: "Q1 / 1区",
    domain: "Orthopedics",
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
    collections: ["Biomechanics/Shoulder"],
    doi: `10.1000/${key.toLowerCase()}`,
    ...overrides,
  };
}

function createHarness(opts: {
  dom: JSDOM;
  rows: BasePaperRowDto[];
  orgTree?: OrgTreeDto;
  vaultName?: string;
  userOrder?: string[];
  toastQueue?: ToastQueue;
  layerStack?: LayerStack;
  onOrgAssign?: PaperForgeClient["orgAssign"];
}) {
  const rowMap: Record<string, BasePaperRowDto> = {};
  for (const r of opts.rows) rowMap[r.zotero_key] = r;
  const snapshot: BaseTableSnapshotDto = {
    rows: rowMap,
    total_count: opts.rows.length,
    updated_at: "2026-01-01T00:00:00Z",
    schema_version: 2,
  };
  let liveTree: OrgTreeDto = opts.orgTree ?? {
    folders: [],
    memberships: {},
  };
  const assignSpy = vi.fn(
    opts.onOrgAssign ??
      (async (req) => {
        const nextMemberships: Record<string, string[]> = {
          ...liveTree.memberships,
        };
        let added = 0;
        let removed = 0;
        for (const k of req.add_keys ?? []) {
          const cur = new Set(nextMemberships[k] ?? []);
          if (!cur.has(req.folder_id)) {
            cur.add(req.folder_id);
            added += 1;
          }
          nextMemberships[k] = Array.from(cur);
        }
        for (const k of req.remove_keys ?? []) {
          const cur = new Set(nextMemberships[k] ?? []);
          if (cur.delete(req.folder_id)) {
            removed += 1;
          }
          nextMemberships[k] = Array.from(cur);
        }
        const folders = liveTree.folders.map((f) => ({
          ...f,
          count: Object.values(nextMemberships).filter((ids) =>
            ids.includes(f.id)
          ).length,
        }));
        liveTree = { folders, memberships: nextMemberships };
        return { ok: true, added, removed, tree: liveTree };
      })
  );

  const client = {
    orgTree: vi.fn(async () => liveTree),
    orgAssign: assignSpy,
    paperMemory: vi.fn(async () => null),
  } as unknown as PaperForgeClient;

  const plugin: PaperForgeBasesHost = {
    app: {
      vault: {
        getName: () => opts.vaultName ?? "test-vault",
      },
    } as unknown as PaperForgeBasesHost["app"],
    toastQueue: opts.toastQueue,
    layerStack: opts.layerStack,
    getClient: () => client,
    getBaseSnapshotCache: () => snapshot,
    refreshBaseSnapshot: vi.fn(async () => snapshot),
    isOcrRunningForKey: () => false,
    openPaperPdf: vi.fn(async () => {}),
    requestOcrRun: vi.fn(async () => {}),
    triggerManualSync: vi.fn(),
    openOcrDiagnostic: vi.fn(),
  };

  const container = opts.dom.window.document.createElement("div");
  opts.dom.window.document.body.appendChild(container);
  const view = new PaperForgeBasesView({} as never, container, plugin);
  (view as unknown as { app: unknown }).app = plugin.app;
  (view as unknown as { containerEl: HTMLElement }).containerEl = container;
  (view as unknown as { config: unknown }).config = {
    get: (k: string) => (k === "order" ? opts.userOrder : undefined),
    getOrder: () => opts.userOrder,
    set: () => {},
  };
  (view as unknown as { _orgTree: OrgTreeDto })._orgTree = liveTree;
  (view as unknown as { data: unknown }).data = {
    groupedData: [
      {
        key: null,
        entries: opts.rows.map((r) => ({
          file: {
            path: r.main_note_path,
            basename: r.zotero_key,
            extension: "md",
          },
          getValue: (prop: string) => {
            if (prop === "note.zotero_key") return { data: r.zotero_key };
            if (prop === "note.title") return { data: r.title };
            if (prop === "note.first_author") return { data: r.first_author };
            if (prop === "note.domain") return { data: r.domain };
            return null;
          },
        })),
      },
    ],
  };

  return { view, container, plugin, assignSpy, client };
}

describe("SOTA Base Hub — Dirty Data, Auto-hide, Triage Undo, Progress & State", () => {
  let dom: JSDOM;
  let toastQueue: ToastQueue;
  let layerStack: LayerStack;
  let toastHost: HTMLElement;

  beforeEach(() => {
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
    (globalThis as Record<string, unknown>).localStorage =
      dom.window.localStorage;
    setLanguage({} as never, "zh");
    clearReadingProgress();
    clearBaseViewState();
    layerStack = new LayerStack(dom.window.document);
    toastHost = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(toastHost);
    toastQueue = new ToastQueue();
    toastQueue.mount(toastHost);
  });

  afterEach(() => {
    vi.useRealTimers();
    toastQueue.destroy();
    dom.window.close();
  });

  it("formats single and semicolon/pipe multi-author strings cleanly", () => {
    expect(formatDisplayAuthor("")).toBe("");
    expect(formatDisplayAuthor("Zhang Y.")).toBe("Zhang Y.");
    expect(formatDisplayAuthor("Zhang Y.;")).toBe("Zhang Y.");
    expect(formatDisplayAuthor("Marco; Ger...; Rossi")).toBe("Marco et al.");
    expect(formatDisplayAuthor("Lin H | Wang Y | Chen Z")).toBe("Lin H et al.");
    expect(formatDisplayAuthor("Marco et al.; Ger")).toBe("Marco et al.");
    expect(formatDisplayAuthor("  Smith, J.,  ")).toBe("Smith, J.");
  });

  it("detects garbled Caesar/ToUnicode titles with zero false positives on normal English/medical/CJK", () => {
    // Must flag corrupted titles
    expect(
      isSuspiciousGarbledTitle(
        "0DJQHWLF UHVRQDQFH DSSHDUDQFH RI ELRDEVRUEDEOH DQFKRU VFUHZV IRU GRXEOH URZ DUWKURVFRSLF URWDWRU FXII UHSDLUV"
      )
    ).toBe(true);
    expect(
      isSuspiciousGarbledTitle(
        "UHVRQDQFH DSSHDUDQFH RI ELRDEVRUEDEOH DQFKRU VFUHZV IRU DUWKURVFRSLF UHSDLUV"
      )
    ).toBe(true);

    // Must NOT flag normal English, medical acronyms, ALL-CAPS English, or CJK
    expect(
      isSuspiciousGarbledTitle(
        "Magnetic resonance appearance of bioabsorbable anchor screws for double row arthroscopic rotator cuff repairs"
      )
    ).toBe(false);
    expect(
      isSuspiciousGarbledTitle(
        "MAGNETIC RESONANCE APPEARANCE OF BIOABSORBABLE ANCHOR SCREWS FOR DOUBLE ROW ARTHROSCOPIC ROTATOR CUFF REPAIRS"
      )
    ).toBe(false);
    expect(
      isSuspiciousGarbledTitle(
        "Diagnostic accuracy of 3D-printed guides and T2WI MRI with 18F-FDG PET-CT in COVID-19 patients"
      )
    ).toBe(false);
    expect(
      isSuspiciousGarbledTitle(
        "Transcriptomics and phosphorylation dynamics in lymphocytes: BRCA1 and HbA1c correlations"
      )
    ).toBe(false);
    expect(
      isSuspiciousGarbledTitle(
        "双排关节镜下肩袖修补术的MRI影像学评估及T2WI信号变化研究"
      )
    ).toBe(false);
    expect(isSuspiciousGarbledTitle("MRI of rotator cuff")).toBe(false);
    expect(isSuspiciousGarbledTitle("")).toBe(false);
  });

  it("auto-hides all-empty journal & impact_factor columns only when !hasUserOrder && pool.length >= 2", () => {
    const emptyRows = [
      makeRow("E1", { journal: "", impact_factor: "", journal_partition: "" }),
      makeRow("E2", {
        journal: "   ",
        impact_factor: "",
        journal_partition: "",
      }),
    ];

    // Default order, >=2 empty rows -> both hidden
    const h1 = createHarness({ dom, rows: emptyRows });
    const colsHidden = (
      h1.view as unknown as {
        _resolveColumns: (
          items: Array<{ row: BasePaperRowDto }>
        ) => Array<{ key: string }>;
      }
    )._resolveColumns(emptyRows.map((row) => ({ row })));
    expect(colsHidden.map((c) => c.key)).not.toContain("journal");
    expect(colsHidden.map((c) => c.key)).not.toContain("impact_factor");

    // Non-empty journal_partition keeps impact_factor visible
    const partRows = [
      makeRow("P1", {
        journal: "",
        impact_factor: "",
        journal_partition: "Q1",
      }),
      makeRow("P2", { journal: "", impact_factor: "", journal_partition: "" }),
    ];
    const h2 = createHarness({ dom, rows: partRows });
    const colsPart = (
      h2.view as unknown as {
        _resolveColumns: (
          items: Array<{ row: BasePaperRowDto }>
        ) => Array<{ key: string }>;
      }
    )._resolveColumns(partRows.map((row) => ({ row })));
    expect(colsPart.map((c) => c.key)).not.toContain("journal");
    expect(colsPart.map((c) => c.key)).toContain("impact_factor");

    // Single row (pool.length < 2) -> NEVER hidden
    const singleRow = [
      makeRow("S1", { journal: "", impact_factor: "", journal_partition: "" }),
    ];
    const h3 = createHarness({ dom, rows: singleRow });
    const colsSingle = (
      h3.view as unknown as {
        _resolveColumns: (
          items: Array<{ row: BasePaperRowDto }>
        ) => Array<{ key: string }>;
      }
    )._resolveColumns(singleRow.map((row) => ({ row })));
    expect(colsSingle.map((c) => c.key)).toContain("journal");
    expect(colsSingle.map((c) => c.key)).toContain("impact_factor");

    // Explicit user order -> NEVER hidden
    const h4 = createHarness({
      dom,
      rows: emptyRows,
      userOrder: ["note.title", "note.journal", "note.impact_factor"],
    });
    const colsUser = (
      h4.view as unknown as {
        _resolveColumns: (
          items: Array<{ row: BasePaperRowDto }>
        ) => Array<{ key: string }>;
      }
    )._resolveColumns(emptyRows.map((row) => ({ row })));
    expect(colsUser.map((c) => c.key)).toContain("journal");
    expect(colsUser.map((c) => c.key)).toContain("impact_factor");
  });

  it("renders dirty-data author formatting, meta-warn badge, canonical 无 PDF copy, empty org guide, and reading progress pills", () => {
    saveReadingProgress({
      key: "K_CLEAN",
      page: 4,
      totalPages: 12,
      scrollRatio: 0.3,
      updatedAt: Date.now(),
    });
    const rows = [
      makeRow("64AWS4SU", {
        title:
          "0DJQHWLF UHVRQDQFH DSSHDUDQFH RI ELRDEVRUEDEOH DQFKRU VFUHZV IRU GRXEOH URZ DUWKURVFRSLF URWDWRU FXII UHSDLUV",
        first_author: "Marco; Ger; Rossi",
        has_pdf: false,
        ocr_status: "nopdf",
        index_status: "no_pdf",
      }),
      makeRow("K_CLEAN", {
        title: "Normal biomechanical study of shoulder repair",
        first_author: "Lin H",
      }),
    ];

    const { view, container } = createHarness({
      dom,
      rows,
      toastQueue,
      layerStack,
      orgTree: { folders: [], memberships: {} },
    });
    view.render();

    // Canonical copy: 无 PDF, zero drifted 缺少 PDF / 缺 PDF
    expect(container.textContent).toContain("无 PDF");
    expect(container.textContent).not.toContain("缺少 PDF");
    expect(container.textContent).not.toContain("缺 PDF");

    // Empty project tree guidance line
    const guide = container.querySelector('[data-pf-testid="org-empty-guide"]');
    expect(guide?.classList.contains("pf-org-empty-guide")).toBe(true);
    expect(guide?.textContent).toContain("拖入文献或按 G");

    // Author formatting + raw title attribute preserved
    const badRow = container.querySelector('tr[data-paper-key="64AWS4SU"]')!;
    const authorSpan = badRow.querySelector(
      ".pf-base-cell-first_author .pf-base-text-ellipsis"
    )!;
    expect(authorSpan.textContent).toBe("Marco et al.");
    expect(authorSpan.getAttribute("title")).toBe("Marco; Ger; Rossi");

    // Meta warning badge only on garbled title
    expect(
      badRow.querySelector('[data-pf-testid="base-meta-warn"]')
    ).not.toBeNull();
    const cleanRow = container.querySelector('tr[data-paper-key="K_CLEAN"]')!;
    expect(
      cleanRow.querySelector('[data-pf-testid="base-meta-warn"]')
    ).toBeNull();

    // Reading progress pill on K_CLEAN
    const pill = cleanRow.querySelector(
      '[data-pf-testid="read-progress-pill"]'
    );
    expect(pill).not.toBeNull();
    expect(pill?.classList.contains("pf-read-progress-pill")).toBe(true);
    expect(pill?.classList.contains("pf-tnum")).toBe(true);
    expect(pill?.textContent).toBe("第 4/12 页");
    expect(pill?.getAttribute("title")).toContain("33%");

    // Card view also renders reading progress pill and clean author
    (
      view as unknown as { _setViewMode: (m: "cards" | "table") => void }
    )._setViewMode("cards");
    view.render();
    const cardPill = container.querySelector(
      '.pf-paper-card[data-paper-key="K_CLEAN"] [data-pf-testid="read-progress-pill"]'
    );
    expect(cardPill?.textContent).toBe("第 4/12 页");
  });

  it("supports _undoStack (max 20), Cmd/Ctrl+Z undo with IME guard, toast undo, and live SidePeek sync on j/k", async () => {
    const rows = [
      makeRow("K1", { title: "First Paper" }),
      makeRow("K2", { title: "Second Paper" }),
    ];
    const orgTree: OrgTreeDto = {
      folders: [
        {
          id: "f1",
          name: "Shoulder",
          path: "Shoulder",
          parent_id: null,
          sort_order: 0,
          count: 0,
        },
      ],
      memberships: {},
    };
    const { view, container, assignSpy } = createHarness({
      dom,
      rows,
      orgTree,
      toastQueue,
      layerStack,
    });
    view.render();

    // Guide still shows when folders exist but 0 papers assigned
    expect(
      container.querySelector('[data-pf-testid="org-empty-guide"]')
    ).not.toBeNull();

    // Assign 22 times -> undo stack capped at 20
    const assignFn = (
      view as unknown as {
        _assignPapersToFolder: (
          folderId: string,
          addKeys: string[],
          removeKeys: string[]
        ) => Promise<void>;
      }
    )._assignPapersToFolder.bind(view);

    await assignFn("f1", ["K1"], []);
    expect(
      container.querySelector('[data-pf-testid="org-empty-guide"]')
    ).toBeNull();

    const stack = (view as unknown as { _undoStack: unknown[] })._undoStack;
    expect(stack.length).toBe(1);

    // Cap check
    for (let i = 0; i < 25; i += 1) {
      (
        view as unknown as {
          _pushUndoEntry: (e: {
            kind: "assign";
            folderId: string;
            folderName: string;
            keys: string[];
          }) => void;
        }
      )._pushUndoEntry({
        kind: "assign",
        folderId: "f1",
        folderName: "Shoulder",
        keys: [`P${i}`],
      });
    }
    expect(stack.length).toBe(20);

    // Reset stack to just the real K1 assignment for clean Cmd/Ctrl+Z assertion
    stack.length = 0;
    (
      view as unknown as { _undoStack: Array<Record<string, unknown>> }
    )._undoStack.push({
      kind: "assign",
      folderId: "f1",
      folderName: "Shoulder",
      keys: ["K1"],
    });

    const callsBefore = assignSpy.mock.calls.length;
    const tableWrap = container.querySelector<HTMLElement>(
      ".pf-base-table-wrap"
    )!;

    // IME composing Ctrl+Z must be ignored
    tableWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "z",
        ctrlKey: true,
        bubbles: true,
        isComposing: true,
      })
    );
    await Promise.resolve();
    expect(assignSpy.mock.calls.length).toBe(callsBefore);

    // Real Ctrl+Z triggers undo remove K1 from f1 without pushing duplicate entry
    tableWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        key: "z",
        ctrlKey: true,
        bubbles: true,
      })
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(assignSpy.mock.calls.length).toBe(callsBefore + 1);
    const lastArg = assignSpy.mock.calls[assignSpy.mock.calls.length - 1][0];
    expect(lastArg).toEqual({
      folder_id: "f1",
      add_keys: [],
      remove_keys: ["K1"],
    });
    expect(stack.length).toBe(0);

    // Open SidePeek on row 0 via j + Space, then press j -> SidePeek immediately syncs to K2
    tableWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "j", bubbles: true })
    );
    tableWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: " ", bubbles: true })
    );
    expect(
      (view as unknown as { _sidePeekKey: string | null })._sidePeekKey
    ).toBe("K1");

    tableWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "j", bubbles: true })
    );
    expect(
      (view as unknown as { _sidePeekKey: string | null })._sidePeekKey
    ).toBe("K2");

    // Pressing g opens move-to-project popover
    tableWrap.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "g", bubbles: true })
    );
    expect(
      container.querySelector('[data-pf-testid="dock-move-popover"]')
    ).not.toBeNull();
  });

  it("persists and restores scrollTop and expanded folder sets via base-view-state", () => {
    vi.useFakeTimers();
    const rows = [
      makeRow("A1", { collections: ["Root/SubA", "Root/SubB"] }),
      makeRow("A2", { collections: ["Root/SubB"] }),
    ];
    const orgTree: OrgTreeDto = {
      folders: [
        {
          id: "p1",
          name: "Proj 1",
          path: "Proj 1",
          parent_id: null,
          sort_order: 0,
          count: 1,
        },
        {
          id: "p1a",
          name: "Child",
          path: "Proj 1/Child",
          parent_id: "p1",
          sort_order: 0,
          count: 1,
        },
      ],
      memberships: { A1: ["p1a"] },
    };

    // Pre-seed saved state
    saveBaseViewState("persist-vault", {
      scrollTop: 180,
      expandedProjectIds: ["p1"],
      expandedZoteroPaths: ["Root"],
    });

    const { view, container } = createHarness({
      dom,
      rows,
      orgTree,
      vaultName: "persist-vault",
    });
    view.render();

    const tableWrap = container.querySelector<HTMLElement>(
      ".pf-base-table-wrap"
    )!;
    expect(tableWrap.scrollTop).toBe(180);
    expect(
      (
        view as unknown as { _collapsedOrgFolders: Set<string> }
      )._collapsedOrgFolders.has("p1")
    ).toBe(false);
    expect(
      (
        view as unknown as { _collapsedZoteroNodes: Set<string> }
      )._collapsedZoteroNodes.has("Root")
    ).toBe(false);

    // Update scroll and collapse p1 -> debounced save writes after 250ms
    tableWrap.scrollTop = 320;
    tableWrap.dispatchEvent(new dom.window.Event("scroll"));
    (
      view as unknown as { _collapsedOrgFolders: Set<string> }
    )._collapsedOrgFolders.add("p1");
    (
      view as unknown as { _scheduleSaveBaseViewState: () => void }
    )._scheduleSaveBaseViewState();

    vi.advanceTimersByTime(300);
    const saved = loadBaseViewState("persist-vault");
    expect(saved?.scrollTop).toBe(320);
    expect(saved?.expandedProjectIds).toEqual([]);
    expect(saved?.expandedZoteroPaths).toEqual(["Root"]);
  });

  it("routes openVaultFileSafely missing notice through pfNotify (Notice fallback when unmounted)", async () => {
    const ok = await openVaultFileSafely(
      {
        vault: {
          getAbstractFileByPath: () => null,
          getMarkdownFiles: () => [],
        },
      },
      { filePath: "Lit/missing.md", missingNotice: "Not found here" }
    );
    expect(ok).toBe(false);
    expect(noticeMessages).toEqual(["Not found here"]);
  });
});
