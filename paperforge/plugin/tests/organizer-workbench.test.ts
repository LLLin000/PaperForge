import { describe, it, expect, vi, beforeEach } from "vitest";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
(globalThis as any).document = dom.window.document;
(globalThis as any).window = dom.window;
(globalThis as any).HTMLElement = dom.window.HTMLElement;
(globalThis as any).KeyboardEvent = dom.window.KeyboardEvent;
(globalThis as any).MouseEvent = dom.window.MouseEvent;

vi.mock("obsidian", () => ({
  Component: class {
    load() {}
    unload() {}
  },
  Notice: class {
    constructor(_msg: string) {}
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
}));

import {
  PaperForgeBasesView,
  buildPapersBibtex,
  buildPapersCitekeys,
  buildPapersCsv,
  buildReviewEvidenceMatrixMarkdown,
  parsePartitionParts,
  type PaperForgeBasesHost,
} from "../src/views/paperforge-base-view";
import {
  PaperForgeClient,
  type BaseTableSnapshotDto,
  type OrgTreeDto,
} from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";
import { LayerStack } from "../src/uikit/layer-stack";
import { ToastQueue } from "../src/uikit/toast";
import { setLanguage } from "../src/i18n";

describe("PaperForgeClient org.* RPC contract", () => {
  it("dispatches org.tree, org.folder.create/rename/delete, and org.assign with vault param", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const mockTree: OrgTreeDto = {
      folders: [
        {
          id: "f1",
          parent_id: null,
          name: "电刺激综述",
          color: "",
          sort_order: 0,
          path: "电刺激综述",
          count: 2,
        },
        {
          id: "f2",
          parent_id: "f1",
          name: "已纳入",
          color: "",
          sort_order: 0,
          path: "电刺激综述/已纳入",
          count: 1,
        },
      ],
      memberships: { P1: ["f2"] },
      counts: { total: 3, uncategorized: 2, missing_pdf: 1 },
    };

    const transport: Transport = {
      execute: vi.fn(),
      stream: vi.fn(),
      getVaultPath: () => "/mock/vault",
      rpc: vi.fn(async (payload: Record<string, unknown>) => {
        sent.push(payload);
        if (payload.op === "org.tree") {
          return JSON.stringify({ ok: true, data: mockTree });
        }
        if (payload.op === "org.folder.create") {
          return JSON.stringify({
            ok: true,
            data: { folder: mockTree.folders[1], tree: mockTree },
          });
        }
        if (payload.op === "org.folder.rename") {
          return JSON.stringify({
            ok: true,
            data: {
              folder: { ...mockTree.folders[1], name: "精读" },
              updated_notes: 1,
              tree: mockTree,
            },
          });
        }
        if (payload.op === "org.folder.delete") {
          return JSON.stringify({
            ok: true,
            data: { deleted_ids: ["f2"], updated_notes: 1, tree: mockTree },
          });
        }
        if (payload.op === "org.assign") {
          return JSON.stringify({
            ok: true,
            data: {
              folder_id: "f2",
              added: 1,
              removed: 0,
              updated_notes: 1,
              tree: mockTree,
            },
          });
        }
        return JSON.stringify({ ok: false });
      }),
    };

    const client = new PaperForgeClient({
      transport,
      vaultPath: "/mock/vault",
    });
    const tree = await client.orgTree();
    expect(tree?.folders).toHaveLength(2);
    expect(tree?.memberships.P1).toEqual(["f2"]);

    const created = await client.orgFolderCreate({
      name: "已纳入",
      parent_id: "f1",
    });
    expect(created?.folder.id).toBe("f2");
    expect(created?.tree?.folders).toHaveLength(2);

    const renamed = await client.orgFolderRename({ id: "f2", name: "精读" });
    expect(renamed?.folder.name).toBe("精读");

    const assigned = await client.orgAssign({
      folder_id: "f2",
      add_keys: ["P1"],
    });
    expect(assigned?.added).toBe(1);

    const deleted = await client.orgFolderDelete("f2");
    expect(deleted?.deleted_ids).toEqual(["f2"]);

    expect(sent.map((p) => p.op)).toEqual([
      "org.tree",
      "org.folder.create",
      "org.folder.rename",
      "org.assign",
      "org.folder.delete",
    ]);
    expect(sent.every((p) => p.vault === "/mock/vault")).toBe(true);
  });
});

describe("Literature Organizer Workbench (Tree, Card View, Export, LayerStack, SidePeek, Fill PDF)", () => {
  let snapshot: BaseTableSnapshotDto;
  let orgTree: OrgTreeDto;
  let layerStack: LayerStack;
  let toastQueue: ToastQueue;
  let host: PaperForgeBasesHost;
  let orgAssignSpy: ReturnType<typeof vi.fn>;
  let orgCreateSpy: ReturnType<typeof vi.fn>;
  let nativeFetchRunSpy: ReturnType<typeof vi.fn>;
  let getMemoryCardSpy: ReturnType<typeof vi.fn>;
  let openPaperPdfSpy: ReturnType<typeof vi.fn>;
  let clipboardWriteSpy: ReturnType<typeof vi.fn>;
  let vaultCreateSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    try {
      globalThis.localStorage?.clear?.();
      dom.window.localStorage?.clear?.();
    } catch {
      // ignore
    }
    setLanguage({} as any, "zh");
    layerStack = new LayerStack();
    toastQueue = new ToastQueue();
    clipboardWriteSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: clipboardWriteSpy } },
      configurable: true,
    });

    snapshot = {
      seq: 10,
      updated_at: "2026-12-25T00:00:00Z",
      rows: {
        P_NAT: {
          zotero_key: "P_NAT",
          citation_key: "Zhang2024NatMater",
          title:
            "Wireless ultrasound-activated barium titanate piezoelectric hydrogels",
          first_author: "Zhang Y",
          year: "2024",
          journal: "Nat Mater",
          impact_factor: "29.1",
          journal_partition: "Q1 / 1区",
          domain: "Ortho",
          collections: ["骨科/电刺激软骨修复综述"],
          projects: ["电刺激综述/已纳入"],
          org_folder_ids: ["f_inc"],
          abstract:
            "Wireless ultrasound activates piezoelectric hydrogels for cartilage regeneration.",
          doi: "10.1038/s41563-024-0001",
          has_pdf: true,
          pdf_path: "Attachments/Zhang2024.pdf",
          pdf_paths: [
            "Attachments/Zhang2024.pdf",
            "Attachments/Zhang2024_SI.pdf",
          ],
          do_ocr: false,
          analyze: false,
          ocr_status: "done",
          index_status: "indexed",
          deep_reading_status: "pending",
          main_note_path: "Resources/Literature/Ortho/P_NAT.md",
          user_ann_count: 5,
          agent_ann_count: 2,
          memory_facet_count: 0,
          memory_updated_at: "",
          needs_diagnostic: false,
        },
        P_STM: {
          zotero_key: "P_STM",
          citation_key: "Liu2022STM",
          title:
            "Biodegradable piezoelectric PLLA nanofibers enable articular cartilage repair",
          first_author: "Liu Y",
          year: "2022",
          journal: "Sci Transl Med",
          impact_factor: "15.8",
          journal_partition: "Q1 / 1区",
          domain: "Ortho",
          collections: ["骨科/电刺激软骨修复综述"],
          projects: [],
          org_folder_ids: [],
          abstract:
            "Biodegradable PLLA nanofiber scaffolds generate local electrical cues under load.",
          doi: "10.1126/scitranslmed.abi7282",
          has_pdf: true,
          do_ocr: false,
          analyze: false,
          ocr_status: "pending",
          index_status: "pdf_only",
          deep_reading_status: "pending",
          main_note_path: "Resources/Literature/Ortho/P_STM.md",
          user_ann_count: 1,
          agent_ann_count: 0,
          memory_facet_count: 0,
          memory_updated_at: "",
          needs_diagnostic: false,
        },
        P_NOPDF: {
          zotero_key: "P_NOPDF",
          citation_key: "Xu2024ACSNano",
          title:
            "Injectable piezoelectric whitlockite hydrogel for osteochondral repair",
          first_author: "Xu T",
          year: "2024",
          journal: "ACS Nano",
          impact_factor: "23.6",
          journal_partition: "Q2 / 2区",
          domain: "Ortho",
          collections: ["骨科"],
          projects: [],
          org_folder_ids: [],
          doi: "10.1021/acsnano.4c0001",
          has_pdf: false,
          do_ocr: false,
          analyze: false,
          ocr_status: "nopdf",
          index_status: "no_pdf",
          deep_reading_status: "pending",
          main_note_path: "Resources/Literature/Ortho/P_NOPDF.md",
          user_ann_count: 0,
          agent_ann_count: 0,
          memory_facet_count: 0,
          memory_updated_at: "",
          needs_diagnostic: false,
        },
      },
    };

    orgTree = {
      folders: [
        {
          id: "f_root",
          parent_id: null,
          name: "电刺激综述",
          color: "",
          sort_order: 0,
          path: "电刺激综述",
          count: 1,
        },
        {
          id: "f_inc",
          parent_id: "f_root",
          name: "已纳入",
          color: "",
          sort_order: 0,
          path: "电刺激综述/已纳入",
          count: 1,
        },
        {
          id: "f_empty",
          parent_id: "f_root",
          name: "动物实验参考",
          color: "",
          sort_order: 1,
          path: "电刺激综述/动物实验参考",
          count: 0,
        },
      ],
      memberships: { P_NAT: ["f_inc"] },
      counts: { total: 3, uncategorized: 2, missing_pdf: 1 },
    };

    orgAssignSpy = vi.fn(
      async ({ folder_id, add_keys = [], remove_keys = [] }) => {
        for (const k of add_keys) {
          orgTree.memberships[k] = Array.from(
            new Set([...(orgTree.memberships[k] ?? []), folder_id])
          );
        }
        for (const k of remove_keys) {
          orgTree.memberships[k] = (orgTree.memberships[k] ?? []).filter(
            (x) => x !== folder_id
          );
        }
        return {
          folder_id,
          added: add_keys.length,
          removed: remove_keys.length,
          tree: orgTree,
        };
      }
    );

    orgCreateSpy = vi.fn(async ({ name, parent_id = null }) => {
      const f = {
        id: "f_new",
        parent_id,
        name,
        color: "",
        sort_order: 2,
        path: name,
        count: 0,
      };
      orgTree.folders.push(f);
      return { folder: f, tree: orgTree };
    });

    nativeFetchRunSpy = vi.fn(async (query: string) => ({
      query,
      auto_sync: true,
      synced: false,
      zotero_offline: true,
      fetch: {
        status: "FETCHED_OA",
        zotero_status: "staged_locally",
      },
    }));

    getMemoryCardSpy = vi.fn(async (paperId: string) => ({
      paper_id: paperId,
      updated_at: "2026-12-25T00:00:00Z",
      facet_count: 2,
      facets: [
        {
          facet: "method",
          label: "研究方法",
          content: "1.0 MHz pulsed ultrasound activates Piezo1/Ca2+ pathway.",
          revision: 1,
          updated_at: "2026-12-25T00:00:00Z",
        },
        {
          facet: "finding",
          label: "核心结论",
          content: "Suppresses MMP-13 and restores COL-II matrix.",
          revision: 1,
          updated_at: "2026-12-25T00:00:00Z",
        },
      ],
    }));

    openPaperPdfSpy = vi.fn().mockResolvedValue(undefined);
    vaultCreateSpy = vi.fn(async (p: string) => ({ path: p }));

    host = {
      app: {
        vault: {
          create: vaultCreateSpy,
          getAbstractFileByPath: () => null,
        },
        workspace: {
          on: () => ({}),
          offref: vi.fn(),
          openLinkText: vi.fn(),
        },
      } as any,
      layerStack,
      toastQueue,
      getClient: () =>
        ({
          orgTree: vi.fn(async () => orgTree),
          orgFolderCreate: orgCreateSpy,
          orgFolderRename: vi.fn(),
          orgFolderDelete: vi.fn(),
          orgAssign: orgAssignSpy,
          nativeFetchRun: nativeFetchRunSpy,
          getMemoryCard: getMemoryCardSpy,
        }) as any,
      getBaseSnapshotCache: () => snapshot,
      refreshBaseSnapshot: vi.fn().mockResolvedValue(snapshot),
      isOcrRunningForKey: () => false,
      openPaperPdf: openPaperPdfSpy,
      openPaperSplitReading: vi.fn().mockResolvedValue(undefined),
      requestOcrRun: vi.fn().mockResolvedValue(undefined),
      triggerManualSync: vi.fn(),
      openOcrDiagnostic: vi.fn(),
    };
  });

  it("renders collapsible Organizer tree (empty folders, Zotero read-only, Smart Views), splits pure Q1-Q4/1区-4区 chips, and sorts IF descending on 1st click", async () => {
    const container = dom.window.document.createElement("div");
    const view = new PaperForgeBasesView({} as any, container, host);
    view.onload();
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="org-folder-f_empty"]')
      ).not.toBeNull();
    });

    // Empty folder hides 0 count badge (TopInspo #38); Missing PDF smart view has Instrument Amber count
    const emptyFolder = container.querySelector(
      '[data-pf-testid="org-folder-f_empty"]'
    )!;
    expect(emptyFolder.textContent).toContain("动物实验参考");
    expect(emptyFolder.querySelector(".pf-org-tree-count")).toBeNull();
    const missingSmart = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="org-smart-missing_pdf"]'
    )!;
    expect(missingSmart.querySelector(".is-amber")).not.toBeNull();

    // Collapse & re-expand sidebar cleanly
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="org-sidebar-collapse"]'
      )!
      .click();
    expect(
      container
        .querySelector('[data-pf-testid="org-sidebar"]')
        ?.classList.contains("is-collapsed")
    ).toBe(true);
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="org-sidebar-expand"]'
      )!
      .click();
    expect(
      container
        .querySelector('[data-pf-testid="org-sidebar"]')
        ?.classList.contains("is-collapsed")
    ).toBe(false);

    // 1st click on IF header sorts DESCENDING (29.1 -> 23.6 -> 15.8)
    const ifTh = container.querySelector<HTMLElement>(
      'th[data-pf-col="impact_factor"]'
    )!;
    ifTh.click();
    expect(
      container
        .querySelector('th[data-pf-col="impact_factor"]')
        ?.getAttribute("aria-sort")
    ).toBe("descending");
    const keys = Array.from(container.querySelectorAll("tr.pf-base-row")).map(
      (tr) => tr.getAttribute("data-paper-key")
    );
    expect(keys).toEqual(["P_NAT", "P_NOPDF", "P_STM"]);

    // IF / 分区 cell renders clean unclipped `29.1 · Q1 · 1区`
    expect(parsePartitionParts("Q1 / 1区").display).toBe("Q1 · 1区");
    expect(parsePartitionParts("生物学2区 · 微生物学2区。").display).toBe(
      "2区"
    );
    expect(parsePartitionParts("核心期刊。").display).toBe("核心期刊");
    const natRow = container.querySelector(
      'tr.pf-base-row[data-paper-key="P_NAT"]'
    )!;
    expect(natRow.textContent).toContain("29.1");
    expect(natRow.textContent).toContain("Q1 · 1区");

    // NULLS LAST invariant: empty journal / IF / year always sort to bottom in BOTH ASC and DESC
    const sortedAscJournal = (
      view as unknown as {
        _sortItems: (
          items: Array<{ row: Record<string, unknown> }>,
          sort: { key: string; dir: "ASC" | "DESC" }
        ) => Array<{ row: Record<string, unknown> }>;
      }
    )._sortItems(
      [
        { row: { zotero_key: "E1", journal: "", impact_factor: "", year: "" } },
        {
          row: {
            zotero_key: "B1",
            journal: "Biomaterials",
            impact_factor: "12.8",
            year: "2024",
          },
        },
        {
          row: {
            zotero_key: "A1",
            journal: "Acta Biomaterialia",
            impact_factor: "9.4",
            year: "2022",
          },
        },
      ],
      { key: "journal", dir: "ASC" }
    );
    expect(sortedAscJournal.map((x) => x.row.zotero_key)).toEqual([
      "A1",
      "B1",
      "E1",
    ]);
    const sortedDescIf = (
      view as unknown as {
        _sortItems: (
          items: Array<{ row: Record<string, unknown> }>,
          sort: { key: string; dir: "ASC" | "DESC" }
        ) => Array<{ row: Record<string, unknown> }>;
      }
    )._sortItems(sortedAscJournal, { key: "impact_factor", dir: "DESC" });
    expect(sortedDescIf.map((x) => x.row.zotero_key)).toEqual([
      "B1",
      "A1",
      "E1",
    ]);
    const sortedAscIf = (
      view as unknown as {
        _sortItems: (
          items: Array<{ row: Record<string, unknown> }>,
          sort: { key: string; dir: "ASC" | "DESC" }
        ) => Array<{ row: Record<string, unknown> }>;
      }
    )._sortItems(sortedAscJournal, { key: "impact_factor", dir: "ASC" });
    expect(sortedAscIf.map((x) => x.row.zotero_key)).toEqual([
      "A1",
      "B1",
      "E1",
    ]);
    const sortedAscYear = (
      view as unknown as {
        _sortItems: (
          items: Array<{ row: Record<string, unknown> }>,
          sort: { key: string; dir: "ASC" | "DESC" }
        ) => Array<{ row: Record<string, unknown> }>;
      }
    )._sortItems(sortedAscJournal, { key: "year", dir: "ASC" });
    expect(sortedAscYear.map((x) => x.row.zotero_key)).toEqual([
      "A1",
      "B1",
      "E1",
    ]);

    // +Filter popover has pure Q1-Q4 & 1区-4区 tabs (no compound strings)
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="base-filter-add"]')!
      .click();
    const qOpts = Array.from(
      container.querySelectorAll(".pf-kit-filterbar-opt-list .pf-kit-list-item")
    ).map((el) => el.textContent?.trim());
    expect(qOpts).toEqual(["Q1", "Q2", "Q3", "Q4"]);
    container
      .querySelector<HTMLButtonElement>('[data-pf-filter-tab="casZone"]')!
      .click();
    const casOpts = Array.from(
      container.querySelectorAll(".pf-kit-filterbar-opt-list .pf-kit-list-item")
    ).map((el) => el.textContent?.trim());
    expect(casOpts).toEqual(["1区", "2区", "3区", "4区"]);

    // Quick [1区] chip filters down to Q1/1区 papers
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="base-chip-cas1"]')!
      .click();
    expect(container.querySelectorAll("tr.pf-base-row")).toHaveLength(2);
    view.onunload();
  });

  it("toggles serene 2-col Card View with HoverEndSlot actions and handles batch org.assign + Fill Missing PDFs with offline notice", async () => {
    const container = dom.window.document.createElement("div");
    const view = new PaperForgeBasesView({} as any, container, host);
    view.onload();
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="org-folder-f_inc"]')
      ).not.toBeNull();
    });

    // Switch to Card View
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-view-mode-cards"]'
      )!
      .click();
    const cards = container.querySelectorAll(
      '[data-pf-testid="base-paper-card"]'
    );
    expect(cards).toHaveLength(3);
    expect(cards[0].textContent).toContain(
      "Wireless ultrasound activates piezoelectric hydrogels"
    );
    expect(
      cards[0].querySelector('[data-pf-testid="card-open-pdf"]')
    ).not.toBeNull();

    // Select P_STM and P_NOPDF -> floating selection dock appears
    const cbStm = container.querySelector<HTMLInputElement>(
      'input[data-pf-select-key="P_STM"]'
    )!;
    cbStm.checked = true;
    cbStm.dispatchEvent(new dom.window.Event("change"));
    const cbNoPdf = container.querySelector<HTMLInputElement>(
      'input[data-pf-select-key="P_NOPDF"]'
    )!;
    cbNoPdf.checked = true;
    cbNoPdf.dispatchEvent(new dom.window.Event("change"));

    // Open [移入课题 ▾] popover -> check folder `f_inc` -> invokes orgAssign
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="dock-move-folder-btn"]'
      )!
      .click();
    expect(
      container.querySelector('[data-pf-testid="dock-move-popover"]')
    ).not.toBeNull();
    const folderCb = container.querySelector<HTMLInputElement>(
      '[data-pf-testid="dock-move-folder-f_inc"] input[type="checkbox"]'
    )!;
    folderCb.checked = true;
    folderCb.dispatchEvent(new dom.window.Event("change"));
    await vi.waitFor(() => {
      expect(orgAssignSpy).toHaveBeenCalledWith({
        folder_id: "f_inc",
        add_keys: ["P_STM", "P_NOPDF"],
        remove_keys: [],
      });
    });

    // Duplicate fill-PDF button inside Move popover was removed (W2-01); use main dock button directly
    expect(
      container.querySelector('[data-pf-testid="dock-fill-missing-pdf-btn"]')
    ).toBeNull();
    const fillBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="dock-fill-pdf-direct"]'
    )!;
    fillBtn.click();
    await vi.waitFor(() => {
      expect(nativeFetchRunSpy).toHaveBeenCalledWith("10.1021/acsnano.4c0001", {
        autoSync: false,
        targetZoteroKey: "P_NOPDF",
      });
      expect(
        toastQueue.items().some((t) => t.message.includes("Zotero 离线"))
      ).toBe(true);
    });
    view.onunload();
  });

  it("exports Review Evidence Matrix (Markdown & .md note), UTF-8 BOM RFC-4180 CSV, BibTeX, and [@citekey]", async () => {
    const rows = [snapshot.rows.P_NAT, snapshot.rows.P_NOPDF];
    const md = buildReviewEvidenceMatrixMarkdown(rows, {
      P_NAT: {
        paper_id: "P_NAT",
        updated_at: "",
        facet_count: 1,
        facets: [
          {
            facet: "method",
            label: "方法",
            content: "Ultrasound Piezo1",
            revision: 1,
            updated_at: "",
          },
        ],
      },
    });
    expect(md).toContain(
      "| Citation | Year | Journal (IF / 分区) | Key Methods / Notes | Links |"
    );
    expect(md).toContain("[@Zhang2024NatMater]");
    expect(md).toContain("Nat Mater (IF 29.1 · Q1 · 1区)");
    expect(md).toContain("Ultrasound Piezo1");

    const csv = buildPapersCsv(rows);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain("Zhang2024NatMater");
    expect(csv).toContain("Q1 · 1区");

    const bib = buildPapersBibtex(rows);
    expect(bib).toContain("@article{Zhang2024NatMater");
    expect(bib).toContain("doi = {10.1038/s41563-024-0001}");
    expect(buildPapersCitekeys(rows)).toBe(
      "[@Zhang2024NatMater; @Xu2024ACSNano]"
    );

    // Trigger via Dock [导出 ▾] popover
    const container = dom.window.document.createElement("div");
    const view = new PaperForgeBasesView({} as any, container, host);
    view.onload();
    const cb = container.querySelector<HTMLInputElement>(
      'input[data-pf-select-key="P_NAT"]'
    )!;
    cb.checked = true;
    cb.dispatchEvent(new dom.window.Event("change"));
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="dock-export-btn"]')!
      .click();
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="export-review-matrix-note"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(vaultCreateSpy).toHaveBeenCalledTimes(1);
    });
    view.onunload();
  });

  it("enforces LIFO LayerStack Escape across FilterBar + SidePeek and upgrades SidePeek (Abstract, Multi-PDF, Copy, live memory count)", async () => {
    const container = dom.window.document.createElement("div");
    const view = new PaperForgeBasesView({} as any, container, host);
    view.onload();

    // 1. Open FilterBar popover (layer 1), then open SidePeek (layer 2)
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="base-filter-add"]')!
      .click();
    expect(layerStack.topId()).toBe("pf-base-filterbar-picker");
    expect(
      container.querySelector('[data-pf-testid="filterbar-popover"]')
    ).not.toBeNull();

    const peekBtn = container.querySelector<HTMLButtonElement>(
      'tr.pf-base-row[data-paper-key="P_NAT"] [data-pf-testid="base-row-peek"]'
    )!;
    peekBtn.click();
    expect(layerStack.topId()).toBe("pf-base-sidepeek");

    // Verify Screening-Grade SidePeek: Abstract, Multi-PDF selector, Copy [@citekey] / DOI, and live memory count fix (0 -> 2)
    expect(
      container.querySelector('[data-pf-testid="sidepeek-abstract"]')
        ?.textContent
    ).toContain("Wireless ultrasound activates piezoelectric hydrogels");
    const pdfSelect = container.querySelector<HTMLSelectElement>(
      '[data-pf-testid="sidepeek-pdf-select"]'
    )!;
    expect(pdfSelect.options).toHaveLength(2);
    pdfSelect.value = "Attachments/Zhang2024_SI.pdf";
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="sidepeek-copy-citekey"]'
      )!
      .click();
    expect(clipboardWriteSpy).toHaveBeenCalledWith("[@Zhang2024NatMater]");
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="sidepeek-copy-doi"]')!
      .click();
    expect(clipboardWriteSpy).toHaveBeenCalledWith("10.1038/s41563-024-0001");

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="sidepeek-memory-count"]')
          ?.textContent
      ).toContain("记忆维度 2");
    });

    // 2. First Escape closes strictly SidePeek (topmost layer); FilterBar popover stays open!
    layerStack.handleKeyDown(
      new dom.window.KeyboardEvent("keydown", { key: "Escape" })
    );
    expect(
      container.querySelector('[data-pf-testid="base-sidepeek-body"]')
    ).toBeNull();
    expect(layerStack.topId()).toBe("pf-base-filterbar-picker");
    expect(
      container.querySelector('[data-pf-testid="filterbar-popover"]')
    ).not.toBeNull();

    // 3. Second Escape closes FilterBar popover cleanly!
    layerStack.handleKeyDown(
      new dom.window.KeyboardEvent("keydown", { key: "Escape" })
    );
    expect(layerStack.hasOpen()).toBe(false);
    expect(
      container.querySelector('[data-pf-testid="filterbar-popover"]')
    ).toBeNull();

    // Multi-PDF open passes selected pdfPath
    peekBtn.click();
    const sel2 = container.querySelector<HTMLSelectElement>(
      '[data-pf-testid="sidepeek-pdf-select"]'
    )!;
    sel2.value = "Attachments/Zhang2024_SI.pdf";
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="sidepeek-pdf-select-open"]'
      )!
      .click();
    expect(openPaperPdfSpy).toHaveBeenCalledWith("P_NAT", {
      pdfPath: "Attachments/Zhang2024_SI.pdf",
    });

    view.onunload();
  });

  it("uses 项目文件树 / 收件箱 (Inbox) terminology, auto-defaults Inbox.base, renders 3-tone Zotero source pills with amber popover, and wires project fetch + base-focus-filter", async () => {
    const wsHandlers = new Map<string, Array<(payload?: unknown) => void>>();
    const triggerSpy = vi.fn();
    const setActiveOrgFolderId = vi.fn();
    const addZoteroCollectionToSyncScope = vi.fn();
    const container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    const layerStack = new LayerStack();

    const inboxSnapshot: BaseTableSnapshotDto = {
      seq: 2,
      updated_at: "2026-12-26T00:00:00Z",
      inbox_collection: "PF-INBOX",
      inbox_base_path: "Bases/PF-INBOX.base",
      inbox_state: {
        slot: "pf_inbox",
        state: "bound_escalated",
        managed_marker: "__pf_managed_inbox_v1__",
        zotero_key: "MGDINBX1",
        zotero_name: "PF-INBOX",
        base_rel_path: "Bases/PF-INBOX.base",
        collision_from: "pf-inbox",
        user_override: false,
        updated_at: "2026-12-26T00:00:00Z",
      },
      selected_zotero_collections: ["骨科"],
      rows: {
        P_SYNCED: {
          zotero_key: "P_SYNCED",
          title: "Synced Ortho Paper",
          first_author: "Li",
          year: "2025",
          journal: "Bone",
          impact_factor: "5.2",
          domain: "Ortho",
          collections: ["骨科"],
          projects: [],
          has_pdf: true,
          do_ocr: false,
          analyze: false,
          ocr_status: "done",
          deep_reading_status: "pending",
          main_note_path: "Papers/Li.md",
          user_ann_count: 0,
          agent_ann_count: 0,
          memory_facet_count: 0,
          memory_updated_at: "",
          needs_diagnostic: false,
        },
        P_INBOX: {
          zotero_key: "P_INBOX",
          title: "PaperForge Managed Inbox Paper",
          first_author: "Wang",
          year: "2025",
          journal: "Nature",
          impact_factor: "50.0",
          domain: "AI",
          collections: ["PF-INBOX"],
          inbox_collection: "PF-INBOX",
          projects: [],
          has_pdf: false,
          do_ocr: false,
          analyze: false,
          ocr_status: "pending",
          deep_reading_status: "pending",
          main_note_path: "Papers/Wang.md",
          user_ann_count: 0,
          agent_ann_count: 0,
          memory_facet_count: 0,
          memory_updated_at: "",
          needs_diagnostic: false,
        },
        P_OOS: {
          zotero_key: "P_OOS",
          title: "Out Of Scope Zotero Paper",
          first_author: "Chen",
          year: "2025",
          journal: "Cell",
          impact_factor: "45.0",
          domain: "Neuro",
          collections: ["神经外科"],
          zotero_out_of_scope: true,
          out_of_scope_collections: ["神经外科"],
          projects: [],
          has_pdf: true,
          do_ocr: false,
          analyze: false,
          ocr_status: "done",
          deep_reading_status: "pending",
          main_note_path: "Papers/Chen.md",
          user_ann_count: 0,
          agent_ann_count: 0,
          memory_facet_count: 0,
          memory_updated_at: "",
          needs_diagnostic: false,
        },
        P_USER_PFINBOX: {
          zotero_key: "P_USER_PFINBOX",
          title: "User Own Lowercase pf-inbox Paper",
          first_author: "Zhao",
          year: "2025",
          journal: "JAMA",
          impact_factor: "60.0",
          domain: "Other",
          collections: ["pf-inbox"],
          zotero_out_of_scope: true,
          out_of_scope_collections: ["pf-inbox"],
          projects: [],
          has_pdf: true,
          do_ocr: false,
          analyze: false,
          ocr_status: "done",
          deep_reading_status: "pending",
          main_note_path: "Papers/Zhao.md",
          user_ann_count: 0,
          agent_ann_count: 0,
          memory_facet_count: 0,
          memory_updated_at: "",
          needs_diagnostic: false,
        },
      },
    };

    const orgTree: OrgTreeDto = {
      folders: [
        {
          id: "f_proj",
          parent_id: null,
          name: "HCC 影像组学",
          color: "",
          sort_order: 0,
          path: "HCC 影像组学",
          count: 0,
        },
      ],
      memberships: {},
      counts: { total: 4, uncategorized: 4, missing_pdf: 1 },
    };

    const mockApp = {
      vault: {
        getAbstractFileByPath: () => null,
        adapter: { getResourcePath: (p: string) => p },
      },
      workspace: {
        on: (name: string, cb: (payload?: unknown) => void) => {
          const list = wsHandlers.get(name) ?? [];
          list.push(cb);
          wsHandlers.set(name, list);
          return { name, cb };
        },
        offref: () => {},
        trigger: triggerSpy,
        getActiveFile: () => ({ path: "Bases/PF-INBOX.base" }),
      },
    };

    const plugin: PaperForgeBasesHost = {
      app: mockApp as any,
      layerStack,
      getBaseSnapshotCache: () => inboxSnapshot,
      refreshBaseSnapshot: vi.fn().mockResolvedValue(inboxSnapshot),
      isOcrRunningForKey: () => false,
      openPaperPdf: vi.fn().mockResolvedValue(undefined),
      requestOcrRun: vi.fn().mockResolvedValue(undefined),
      triggerManualSync: vi.fn(),
      openOcrDiagnostic: vi.fn(),
      setActiveOrgFolderId,
      addZoteroCollectionToSyncScope,
      getClient: () =>
        ({
          orgTree: vi.fn().mockResolvedValue(orgTree),
        }) as unknown as PaperForgeClient,
    };

    const view = new PaperForgeBasesView(
      { file: { path: "Bases/PF-INBOX.base" } } as any,
      container,
      plugin
    );
    (view as any).app = mockApp;
    (view as any).file = { path: "Bases/PF-INBOX.base" };
    view.onload();

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="org-folder-f_proj"]')
      ).not.toBeNull();
    });

    // 1. Standardized Chinese terminology + PF-INBOX.base auto-default to 收件箱 (PF-INBOX) distinct from 未归入项目
    const sidebarText =
      container.querySelector('[data-pf-testid="org-sidebar"]')?.textContent ??
      "";
    expect(sidebarText).toContain("项目文件树");
    expect(sidebarText).toContain("收件箱 (PF-INBOX)");
    expect(sidebarText).toContain("未归入项目");
    expect(sidebarText).not.toContain("我的课题");
    expect(sidebarText).not.toContain("未归类");
    const inboxSmartBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="org-smart-inbox"]'
    )!;
    expect(inboxSmartBtn).not.toBeNull();
    expect(inboxSmartBtn.classList.contains("is-active")).toBe(true);
    expect(inboxSmartBtn.getAttribute("aria-label")).toContain("PF-INBOX");
    expect(inboxSmartBtn.getAttribute("data-tooltip-position")).toBe("bottom");
    const uncatSmartBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="org-smart-uncategorized"]'
    )!;
    expect(uncatSmartBtn).not.toBeNull();
    expect(uncatSmartBtn.classList.contains("is-active")).toBe(false);
    // Disconnected floating cards + click-title panel collapse + independent scroll containers
    expect(
      container.querySelector('[data-pf-testid="org-card-projects"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-pf-testid="org-card-zotero"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-pf-testid="org-projects-scroll"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-pf-testid="org-zotero-scroll"]')
    ).not.toBeNull();

    // 2. 3-tone Zotero collection source pills in Inbox (including strict case isolation of PF-INBOX vs user pf-inbox)
    const managedPill = container.querySelector<HTMLElement>(
      '.pf-zcol-pill.is-inbox[data-pf-zcol-name="PF-INBOX"]'
    );
    expect(managedPill).not.toBeNull();
    expect(managedPill?.getAttribute("data-pf-managed")).toBe(
      "__pf_managed_inbox_v1__"
    );
    expect(managedPill?.getAttribute("title")).toContain("pf-inbox");
    expect(
      container.querySelector(
        '.pf-zcol-pill.is-out-of-scope[data-pf-zcol-name="pf-inbox"]'
      )
    ).not.toBeNull();
    const oosPill = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="zcol-out-of-scope-pill"][data-pf-zcol-name="神经外科"]'
    )!;
    expect(oosPill).not.toBeNull();
    expect(oosPill.getAttribute("title")).toContain("神经外科");

    // 3. Clicking Amber out-of-scope pill opens contextual popover with both actions
    oosPill.click();
    const zcolPop = document.querySelector(
      '[data-pf-testid="zcol-out-of-scope-popover"]'
    );
    expect(zcolPop).not.toBeNull();
    document
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="zcol-add-sync-scope"]'
      )!
      .click();
    expect(addZoteroCollectionToSyncScope).toHaveBeenCalledWith("神经外科");

    // Re-open amber popover and choose "归入本地项目…" -> opens move dock popover
    oosPill.click();
    document
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="zcol-assign-project"]'
      )!
      .click();
    expect(
      container.querySelector('[data-pf-testid="dock-move-popover"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-pf-testid="dock-move-folder-btn"]')
        ?.textContent
    ).toContain("移入项目");

    // 4. Selecting a project folder reports active orgFolderId and reveals "+ 抓取文献" button
    const projFetchBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="base-fetch-into-project"]'
    )!;
    expect(projFetchBtn.classList.contains("pf-is-hidden")).toBe(true);
    container
      .querySelector<HTMLElement>('[data-pf-testid="org-folder-f_proj"]')!
      .click();
    expect(setActiveOrgFolderId).toHaveBeenLastCalledWith("f_proj");
    expect(projFetchBtn.classList.contains("pf-is-hidden")).toBe(false);
    projFetchBtn.click();
    expect(triggerSpy).toHaveBeenCalledWith("paperforge:open-orb-tool", {
      tool: "fetch",
      orgFolderId: "f_proj",
    });

    // 5. Independent scroll preservation + click-title panel collapse + one-click Zotero expand/collapse all
    const projScrollBefore = container.querySelector<HTMLElement>(
      '[data-pf-testid="org-projects-scroll"]'
    )!;
    const zotScrollBefore = container.querySelector<HTMLElement>(
      '[data-pf-testid="org-zotero-scroll"]'
    )!;
    projScrollBefore.scrollTop = 140;
    zotScrollBefore.scrollTop = 210;
    // Clicking a project folder must preserve BOTH independent scroll positions (zero jump-to-top!)
    container
      .querySelector<HTMLElement>('[data-pf-testid="org-folder-f_proj"]')!
      .click();
    expect(
      container.querySelector<HTMLElement>(
        '[data-pf-testid="org-projects-scroll"]'
      )?.scrollTop
    ).toBe(140);
    expect(
      container.querySelector<HTMLElement>(
        '[data-pf-testid="org-zotero-scroll"]'
      )?.scrollTop
    ).toBe(210);

    // Click panel title to collapse & re-expand Zotero floating card
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="org-zotero-panel-toggle"]'
      )!
      .click();
    expect(
      container
        .querySelector('[data-pf-testid="org-card-zotero"]')
        ?.classList.contains("is-panel-collapsed")
    ).toBe(true);
    expect(
      container.querySelector('[data-pf-testid="org-zotero-scroll"]')
    ).toBeNull();
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="org-zotero-panel-toggle"]'
      )!
      .click();
    expect(
      container
        .querySelector('[data-pf-testid="org-card-zotero"]')
        ?.classList.contains("is-panel-collapsed")
    ).toBe(false);

    // 6. Workspace event paperforge:base-focus-filter switches directly to missing_pdf
    for (const cb of wsHandlers.get("paperforge:base-focus-filter") ?? []) {
      cb({ filter: "missing_pdf" });
    }
    expect(
      container
        .querySelector('[data-pf-testid="org-smart-missing_pdf"]')
        ?.classList.contains("is-active")
    ).toBe(true);
    expect(container.querySelectorAll("tr.pf-base-row").length).toBe(1);

    view.onunload();
  });

  it("sorts projects column with unassigned at bottom, renders div SidePeek scrim, keeps out-of-scope pill beside project tags, and handles clickable project tags + folder search + card Shift-select + inline LayerStack Escape", async () => {
    const triggerSpy = vi.fn();
    const setActiveOrgFolderId = vi.fn();
    const manyFolders = Array.from({ length: 12 }, (_, idx) => ({
      id: `f_${idx + 1}`,
      parent_id: null,
      name:
        idx === 0
          ? "Alpha Project"
          : idx === 1
            ? "Zeta Project"
            : `Proj ${idx + 1}`,
      color: "",
      sort_order: idx,
      path:
        idx === 0
          ? "Alpha Project"
          : idx === 1
            ? "Zeta Project"
            : `Proj ${idx + 1}`,
      count: idx === 0 ? 1 : idx === 1 ? 1 : 0,
    }));
    const qaTree: OrgTreeDto = {
      folders: manyFolders,
      memberships: { P_ZETA: ["f_2"], P_ALPHA: ["f_1"] },
      counts: { total: 3, uncategorized: 1, missing_pdf: 0 },
    };
    const qaSnapshot: BaseTableSnapshotDto = {
      seq: 20,
      updated_at: "2026-12-27T00:00:00Z",
      inbox_collection: "PF-INBOX",
      rows: {
        P_NONE: {
          ...snapshot.rows.P_STM,
          zotero_key: "P_NONE",
          title: "Unassigned Paper",
          projects: [],
          org_folder_ids: [],
        },
        P_ZETA: {
          ...snapshot.rows.P_NAT,
          zotero_key: "P_ZETA",
          title: "Zeta Assigned Paper",
          projects: ["Zeta Project"],
          org_folder_ids: ["f_2"],
          zotero_out_of_scope: true,
          out_of_scope_collections: ["神经外科"],
        },
        P_ALPHA: {
          ...snapshot.rows.P_NAT,
          zotero_key: "P_ALPHA",
          title: "Alpha Assigned Paper",
          projects: ["Alpha Project"],
          org_folder_ids: ["f_1"],
        },
      },
    };
    const qaHost: PaperForgeBasesHost = {
      ...host,
      app: {
        ...host.app,
        workspace: {
          ...(host.app.workspace as any),
          trigger: triggerSpy,
        },
      } as any,
      setActiveOrgFolderId,
      getBaseSnapshotCache: () => qaSnapshot,
      refreshBaseSnapshot: vi.fn().mockResolvedValue(qaSnapshot),
      getClient: () =>
        ({
          orgTree: vi.fn().mockResolvedValue(qaTree),
          getMemoryCard: getMemoryCardSpy,
        }) as unknown as PaperForgeClient,
    };

    const container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    const view = new PaperForgeBasesView({} as any, container, qaHost);
    view.onload();
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-pf-testid="org-folder-f_1"]')
      ).not.toBeNull();
    });

    // 1. P0-1: Clicking projects header sorts ASC (Alpha -> Zeta -> unassigned) then DESC (Zeta -> Alpha -> unassigned, NULLS LAST)
    const projTh = container.querySelector<HTMLElement>(
      'th[data-pf-col="projects"]'
    )!;
    expect(projTh).not.toBeNull();
    projTh.click();
    const ascKeys = Array.from(
      container.querySelectorAll<HTMLElement>("tr.pf-base-row")
    ).map((tr) => tr.getAttribute("data-paper-key"));
    expect(ascKeys).toEqual(["P_ALPHA", "P_ZETA", "P_NONE"]);
    container.querySelector<HTMLElement>('th[data-pf-col="projects"]')!.click();
    const descKeys = Array.from(
      container.querySelectorAll<HTMLElement>("tr.pf-base-row")
    ).map((tr) => tr.getAttribute("data-paper-key"));
    expect(descKeys).toEqual(["P_ZETA", "P_ALPHA", "P_NONE"]);

    // 2. P0-3: Out-of-scope amber pill stays visible alongside project tag
    const zetaRow = container.querySelector<HTMLElement>(
      'tr.pf-base-row[data-paper-key="P_ZETA"]'
    )!;
    expect(
      zetaRow.querySelector('[data-pf-testid="proj-tag-jump"]')?.textContent
    ).toBe("Zeta Project");
    expect(
      zetaRow.querySelector('[data-pf-testid="zcol-out-of-scope-pill"]')
    ).not.toBeNull();

    // 3. P0-2: SidePeek scrim is a presentation div (not a button) + icon buttons have clickable-icon
    const peekBtn = zetaRow.querySelector<HTMLButtonElement>(
      '[data-pf-testid="base-row-peek"]'
    )!;
    expect(peekBtn.classList.contains("clickable-icon")).toBe(true);
    peekBtn.click();
    const scrim = container.querySelector<HTMLElement>(
      ".pf-kit-sidepeek-scrim"
    )!;
    expect(scrim).not.toBeNull();
    expect(scrim.tagName).toBe("DIV");
    expect(scrim.getAttribute("role")).toBe("presentation");
    expect(scrim.getAttribute("aria-hidden")).toBe("true");
    scrim.click();
    expect(container.querySelector(".pf-kit-sidepeek-overlay")).toBeNull();

    // 4. P2-1 + P1-3: Quick row assign button opens Move-to-Project popover with live folder search (>10 folders)
    zetaRow
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-row-assign-project"]'
      )!
      .click();
    const folderSearch = container.querySelector<HTMLInputElement>(
      '[data-pf-testid="dock-move-folder-search"]'
    )!;
    expect(folderSearch).not.toBeNull();
    folderSearch.value = "alpha";
    folderSearch.dispatchEvent(
      new dom.window.Event("input", { bubbles: true })
    );
    expect(
      container.querySelector<HTMLElement>(
        '[data-pf-testid="dock-move-folder-f_1"]'
      )?.hidden
    ).toBe(false);
    expect(
      container.querySelector<HTMLElement>(
        '[data-pf-testid="dock-move-folder-f_2"]'
      )?.hidden
    ).toBe(true);
    layerStack.handleKeyDown(
      new dom.window.KeyboardEvent("keydown", { key: "Escape" })
    );

    // 5. P1-4: Card view Shift+click range selection
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-view-mode-cards"]'
      )!
      .click();
    const cardCbs = Array.from(
      container.querySelectorAll<HTMLInputElement>(
        '.pf-paper-card input[type="checkbox"]'
      )
    );
    expect(cardCbs).toHaveLength(3);
    // Clear existing selection first, then select card 0 and Shift+click card 2
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="dock-clear-btn"]')
      ?.click();
    const freshCbs = Array.from(
      container.querySelectorAll<HTMLInputElement>(
        '.pf-paper-card input[type="checkbox"]'
      )
    );
    freshCbs[0].click();
    freshCbs[2].dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, shiftKey: true })
    );
    expect(
      container.querySelectorAll(
        '.pf-paper-card input[type="checkbox"]:checked'
      ).length
    ).toBe(3);
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="base-view-mode-table"]'
      )!
      .click();

    // 6. P1-7: Inline folder input registers in LayerStack so Escape cancels inline input before FilterBar popover
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="base-filter-add"]')!
      .click();
    expect(layerStack.topId()).toBe("pf-base-filterbar-picker");
    container
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="org-create-folder-btn"]'
      )!
      .click();
    expect(layerStack.topId()).toBe("pf-org-inline-folder");
    layerStack.handleKeyDown(
      new dom.window.KeyboardEvent("keydown", { key: "Escape" })
    );
    expect(
      container.querySelector('[data-pf-testid="org-inline-folder-input"]')
    ).toBeNull();
    expect(layerStack.topId()).toBe("pf-base-filterbar-picker");
    layerStack.handleKeyDown(
      new dom.window.KeyboardEvent("keydown", { key: "Escape" })
    );

    // 7. P2-1 + P1-6: Clickable project tag jumps to folder; empty project folder shows direct Fetch CTA; empty Inbox omits reset button
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="proj-tag-jump"]')!
      .click();
    expect(setActiveOrgFolderId).toHaveBeenCalled();

    // Select an empty project folder (f_3 has 0 papers)
    container
      .querySelector<HTMLElement>('[data-pf-testid="org-folder-f_3"]')!
      .click();
    expect(container.querySelector(".pf-base-empty")?.textContent).toContain(
      "当前项目文件夹暂无文献"
    );
    const emptyFetchBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="base-empty-fetch-into-project"]'
    )!;
    expect(emptyFetchBtn).not.toBeNull();
    expect(
      container.querySelector('[data-pf-testid="base-reset-filters-empty"]')
    ).toBeNull();
    emptyFetchBtn.click();
    expect(triggerSpy).toHaveBeenCalledWith("paperforge:open-orb-tool", {
      tool: "fetch",
      orgFolderId: "f_3",
    });

    // Empty Inbox shows calm inbox-empty copy with NO reset-filters button
    qaSnapshot.rows.P_ZETA.zotero_out_of_scope = false;
    container
      .querySelector<HTMLButtonElement>('[data-pf-testid="org-smart-inbox"]')!
      .click();
    expect(container.querySelector(".pf-base-empty")?.textContent).toContain(
      "收件箱已清空"
    );
    expect(
      container.querySelector('[data-pf-testid="base-reset-filters-empty"]')
    ).toBeNull();

    view.onunload();
  });

  it("enforces strict _fillMissingPdfs success allowlist, pmid query fallback, empty-query skip, and honest online/offline toast", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        query: "pmid:38123456",
        auto_sync: false,
        synced: false,
        local_pdf_archived: true,
        zotero_offline: false,
        fetch: { status: "FETCHED_OA", zotero_status: "attached" },
      })
      .mockResolvedValueOnce({
        query: "Rate Limited Paper",
        auto_sync: false,
        synced: false,
        fetch: { status: "RATE_LIMITED" },
      })
      .mockResolvedValueOnce({
        query: "Needs Login Paper",
        auto_sync: false,
        synced: false,
        fetch: { status: "NEEDS_LOGIN" },
      });

    const syncMock = vi.fn().mockResolvedValue({});
    const fillHost: PaperForgeBasesHost = {
      ...host,
      getClient: () =>
        ({
          orgTree: vi.fn().mockResolvedValue(orgTree),
          nativeFetchRun: fetchMock,
          sync: syncMock,
        }) as unknown as PaperForgeClient,
    };
    const container = dom.window.document.createElement("div");
    const view = new PaperForgeBasesView({} as any, container, fillHost);
    view.onload();

    await (view as any)._fillMissingPdfs([
      {
        ...snapshot.rows.P_NOPDF,
        zotero_key: "K_PMID",
        doi: "",
        pmid: "38123456",
        title: "PMID Paper",
        has_pdf: false,
      },
      {
        ...snapshot.rows.P_NOPDF,
        zotero_key: "K_RL",
        doi: "",
        title: "Rate Limited Paper",
        has_pdf: false,
      },
      {
        ...snapshot.rows.P_NOPDF,
        zotero_key: "K_LOGIN",
        doi: "",
        title: "Needs Login Paper",
        has_pdf: false,
      },
      {
        ...snapshot.rows.P_NOPDF,
        zotero_key: "K_EMPTY",
        doi: "",
        title: "",
        has_pdf: false,
      },
    ]);

    // Skipped K_EMPTY (no doi/pmid/title) and sent pmid:38123456 for K_PMID
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenNthCalledWith(1, "pmid:38123456", {
      autoSync: false,
      targetZoteroKey: "K_PMID",
    });
    // Strict allowlist counted ONLY 1/4 succeeded (RATE_LIMITED & NEEDS_LOGIN not counted), and online attach did NOT trigger offline warning
    const toasts = toastQueue.items().map((t) => t.message);
    expect(toasts.some((m) => m.includes("已成功补抓 1/4"))).toBe(true);
    expect(toasts.some((m) => m.includes("Zotero 离线"))).toBe(false);

    view.onunload();
  });
});
