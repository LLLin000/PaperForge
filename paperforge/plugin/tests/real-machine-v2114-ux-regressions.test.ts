// @vitest-environment jsdom
import fs from "fs";
import path from "path";
import { describe, expect, it, vi } from "vitest";
import { ToastQueue } from "../src/uikit/toast";
import { PdfLiveTranslationController } from "../src/views/pdf-live-translation";
import { PaperForgeBasesView } from "../src/views/paperforge-base-view";

const STYLES_CSS = fs.readFileSync(
  path.resolve(__dirname, "../styles.css"),
  "utf8"
);

function makeRows(count: number) {
  const rows: Record<string, any> = {};
  const entries: any[] = [];
  for (let i = 1; i <= count; i += 1) {
    const key = `P${String(i).padStart(4, "0")}`;
    const filePath = `Literature/${key}.md`;
    rows[key] = {
      zotero_key: key,
      title: `Biomechanical Study ${i}`,
      first_author: `Author ${i}`,
      year: String(2020 + (i % 6)),
      journal: "J Orthop Res",
      impact_factor: "3.4",
      journal_partition: "Q1 / 2区",
      domain: "骨科",
      has_pdf: i % 5 !== 0,
      ocr_status: "done",
      index_status: "indexed",
      main_note_path: filePath,
      projects: [],
    };
    entries.push({
      file: { path: filePath, basename: key, name: `${key}.md` },
      getValue: () => undefined,
    });
  }
  return { rows, entries };
}

describe("v2.1.14 Real-Machine Windows Obsidian UX Regressions", () => {
  it("1. Side-by-side PDF zoom syncs 1:1 beyond pane width, locks scroll drift during zoom, and syncs scrollLeft", async () => {
    const root = document.createElement("div");
    const srcScroll = document.createElement("div");
    const sbsHost = document.createElement("div");
    const page1 = document.createElement("div");
    page1.className = "pf-pdf-page";
    page1.setAttribute("data-page-number", "1");
    page1.style.width = "1200px";
    page1.style.height = "1600px";
    const c1 = document.createElement("canvas");
    c1.className = "pf-pdf-canvas";
    c1.style.width = "1200px";
    c1.style.height = "1600px";
    page1.appendChild(c1);
    srcScroll.appendChild(page1);
    root.appendChild(srcScroll);
    root.appendChild(sbsHost);
    document.body.appendChild(root);

    const pageEls = new Map<number, HTMLElement>([[1, page1]]);
    const mockDoc = {
      numPages: 1,
      getPage: vi.fn(async () => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 600 * scale,
          height: 800 * scale,
        }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      })),
      destroy: vi.fn(async () => {}),
    };

    const ctrl = new PdfLiveTranslationController();
    ctrl.setPaper("SBSZ", "zh");
    ctrl.attachContainers(root, pageEls, sbsHost, srcScroll);
    ctrl.registerDocument("SBSZ", "zh", "ram://SBSZ/zh", mockDoc as any);
    ctrl.setMode("side_by_side");
    await ctrl.ensureLoadedAndRender(async () => null, [1], 2.0);

    const wrap = sbsHost.querySelector<HTMLElement>(".pf-trans-sbs-page-wrap")!;
    const sbsScroll = sbsHost.querySelector<HTMLElement>(
      ".pf-trans-sbs-scroll"
    )!;
    expect(parseInt(wrap.style.width, 10)).toBe(1200);

    // Zoom preview transforms the right-hand stage smoothly
    ctrl.previewSbsScale(1.35);
    const stage = sbsHost.querySelector<HTMLElement>(".pf-trans-sbs-stage")!;
    expect(stage.style.transform).toContain("scale(1.3500)");
    ctrl.previewSbsScale(1);
    expect(stage.style.transform).toBe("");

    // Scroll-sync lock suppresses stray scroll events during zoom commit
    Object.defineProperty(srcScroll, "scrollHeight", {
      value: 2000,
      configurable: true,
    });
    Object.defineProperty(srcScroll, "clientHeight", {
      value: 600,
      configurable: true,
    });
    Object.defineProperty(srcScroll, "scrollWidth", {
      value: 1200,
      configurable: true,
    });
    Object.defineProperty(srcScroll, "clientWidth", {
      value: 500,
      configurable: true,
    });
    Object.defineProperty(sbsScroll, "scrollHeight", {
      value: 2000,
      configurable: true,
    });
    Object.defineProperty(sbsScroll, "clientHeight", {
      value: 600,
      configurable: true,
    });
    Object.defineProperty(sbsScroll, "scrollWidth", {
      value: 1200,
      configurable: true,
    });
    Object.defineProperty(sbsScroll, "clientWidth", {
      value: 500,
      configurable: true,
    });

    ctrl.setZoomSyncLocked(true);
    srcScroll.scrollTop = 400;
    srcScroll.scrollLeft = 350;
    srcScroll.dispatchEvent(new Event("scroll"));
    expect(sbsScroll.scrollTop).toBe(0);
    expect(sbsScroll.scrollLeft).toBe(0);

    // Unlocking syncs both scrollTop and horizontal scrollLeft
    ctrl.setZoomSyncLocked(false);
    srcScroll.dispatchEvent(new Event("scroll"));
    expect(sbsScroll.scrollTop).toBeGreaterThan(0);
    expect(sbsScroll.scrollLeft).toBe(350);

    ctrl.destroy();
    root.remove();
  });

  it("3 & 6 & 5. Base virtual scroll reuses visible TR nodes, preserves scrollTop across refreshes, supports drag-drop to Project Tree, and wires Fill-PDF live progress", async () => {
    const { rows, entries } = makeRows(620);
    const orgAssign = vi.fn(async ({ folder_id, add_keys }) => ({
      ok: true,
      tree: {
        folders: [
          {
            id: folder_id,
            name: "膝关节",
            path: "膝关节",
            parent_id: null,
            count: add_keys.length,
          },
        ],
        memberships: Object.fromEntries(
          add_keys.map((k: string) => [k, [folder_id]])
        ),
      },
    }));
    const setLocalFetchTask = vi.fn();
    let resolveFetch!: (val: any) => void;
    const nativeFetchRun = vi.fn(
      () =>
        new Promise((res) => {
          resolveFetch = res;
        })
    );
    const toastQueue = new ToastQueue();
    const host = document.createElement("div");
    document.body.appendChild(host);
    toastQueue.mount(host);

    const plugin: any = {
      app: { workspace: { on: vi.fn(), offref: vi.fn() } },
      toastQueue,
      setLocalFetchTask,
      getBaseSnapshotCache: () => ({ rows, seq: 1, updated_at: "2026-12-28" }),
      refreshBaseSnapshot: vi.fn(async () => ({ rows, seq: 2 })),
      getClient: () => ({
        orgTree: vi.fn(async () => ({
          folders: [
            {
              id: "f-knee",
              name: "膝关节",
              path: "膝关节",
              parent_id: null,
              count: 0,
            },
          ],
          memberships: {},
        })),
        orgAssign,
        nativeFetchRun,
        sync: vi.fn(async () => ({ ok: true })),
      }),
      isOcrRunningForKey: () => false,
      openPaperPdf: vi.fn(async () => {}),
      requestOcrRun: vi.fn(async () => {}),
      triggerManualSync: vi.fn(),
      openOcrDiagnostic: vi.fn(),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const view = new PaperForgeBasesView({} as any, container, plugin);
    (view as any).app = plugin.app;
    (view as any).file = {
      path: "Bases/PaperForge Hub.base",
      name: "PaperForge Hub.base",
    };
    (view as any).controller = { file: (view as any).file };
    (view as any).data = {
      data: entries,
      groupedData: [{ entries, hasKey: () => false }],
    };
    (view as any).config = {
      get: (k: string) => (k === "virtual_scroll" ? true : undefined),
      set: vi.fn(),
    };
    (view as any)._orgTree = {
      folders: [
        {
          id: "f-knee",
          name: "膝关节",
          path: "膝关节",
          parent_id: null,
          count: 0,
        },
      ],
      memberships: {},
    };
    view.render();

    const wrap = container.querySelector<HTMLElement>(".pf-base-table-wrap")!;
    Object.defineProperty(wrap, "clientHeight", {
      value: 480,
      configurable: true,
    });
    (view as any)._renderVirtualWindow(true, 0);

    // Grab an existing visible row at slot 15, scroll slightly (within hysteresis) -> exact same DOM node survives
    const row15Before = container.querySelector<HTMLElement>(
      'tr[data-virtual-slot="15"]'
    )!;
    expect(row15Before).not.toBeNull();
    wrap.scrollTop = 96; // 3 rows down (inside hysteresis buffer)
    (view as any)._renderVirtualWindow();
    const row15AfterSmall = container.querySelector<HTMLElement>(
      'tr[data-virtual-slot="15"]'
    )!;
    expect(row15AfterSmall).toBe(row15Before);

    // Scroll past hysteresis boundary -> overlapping visible row 25 STILL stays the exact same DOM node
    const row25Before = container.querySelector<HTMLElement>(
      'tr[data-virtual-slot="25"]'
    )!;
    expect(row25Before).not.toBeNull();
    wrap.scrollTop = 640; // 20 rows down -> triggers incremental patch
    (view as any)._renderVirtualWindow();
    const row25After = container.querySelector<HTMLElement>(
      'tr[data-virtual-slot="25"]'
    )!;
    expect(row25After).toBe(row25Before);

    // Background _renderBodyOnly() MUST preserve scrollTop instead of jumping back to 0!
    (view as any)._renderBodyOnly();
    expect(wrap.scrollTop).toBe(640);

    // Drag-and-drop multi-selected papers onto Project Tree folder row
    (view as any)._selectedKeys.add("P0001");
    (view as any)._selectedKeys.add("P0005");
    (view as any)._syncSelectionUi();
    (view as any)._renderVirtualWindow(true, 0);
    const dragRow = container.querySelector<HTMLElement>(
      'tr[data-paper-key="P0001"]'
    )!;
    expect(dragRow.getAttribute("draggable")).toBe("true");
    const folderEl = container.querySelector<HTMLElement>(
      '[data-pf-testid="org-folder-f-knee"]'
    )!;
    expect(folderEl).not.toBeNull();

    const dtStore: Record<string, string> = {};
    const fakeDt = {
      effectAllowed: "",
      dropEffect: "",
      types: ["application/x-paperforge-papers"],
      setData: (k: string, v: string) => {
        dtStore[k] = v;
      },
      getData: (k: string) => dtStore[k] ?? "",
      setDragImage: vi.fn(),
    };
    const dragStart = new Event("dragstart", {
      bubbles: true,
      cancelable: true,
    }) as any;
    dragStart.dataTransfer = fakeDt;
    dragRow.dispatchEvent(dragStart);

    const dragOver = new Event("dragover", {
      bubbles: true,
      cancelable: true,
    }) as any;
    dragOver.dataTransfer = fakeDt;
    folderEl.dispatchEvent(dragOver);
    expect(folderEl.classList.contains("is-drop-target")).toBe(true);

    const dropEv = new Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as any;
    dropEv.dataTransfer = fakeDt;
    folderEl.dispatchEvent(dropEv);
    await vi.waitFor(() => {
      expect(orgAssign).toHaveBeenCalledWith({
        folder_id: "f-knee",
        add_keys: ["P0001", "P0005"],
        remove_keys: [],
      });
    });
    expect(folderEl.classList.contains("is-drop-target")).toBe(false);

    // Fill-PDF live progress updates Floating Orb task + Selection Dock button + keyed toast in place
    const fillPromise = (view as any)._fillMissingPdfs([rows["P0005"]]);
    expect(setLocalFetchTask).toHaveBeenCalledWith(
      expect.objectContaining({ current: 1, total: 1, key: "P0005" })
    );
    const fillBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="dock-fill-pdf-direct"]'
    )!;
    expect(fillBtn.disabled).toBe(true);
    expect(fillBtn.textContent).toMatch(/1\/1/);

    const toastBefore = host.querySelector<HTMLElement>(
      '[data-toast-id="pf-fill-pdf-progress"]'
    )!;
    expect(toastBefore).not.toBeNull();
    resolveFetch({ fetch: { status: "FETCHED_OA" } });
    await fillPromise;

    // Keyed toast updated in place (same DOM element, zero detach/flicker!) and Orb task cleared
    const toastAfter = host.querySelector<HTMLElement>(
      '[data-toast-id="pf-fill-pdf-progress"]'
    )!;
    expect(toastAfter).toBe(toastBefore);
    expect(setLocalFetchTask).toHaveBeenLastCalledWith(null);

    toastQueue.destroy();
    host.remove();
    container.remove();
  });

  it("4, 5 & 7. CSS enforces single Obsidian-proof checkbox checkmark, left-aligned table columns, and zero hover layout-shift on toast stack", () => {
    expect(STYLES_CSS).toContain("-webkit-mask-image: none;");
    expect(STYLES_CSS).toContain("mask-image: none;");
    expect(STYLES_CSS).toMatch(
      /\.pf-base-table th\.is-num,\s*\.pf-base-table td\.is-num\s*\{\s*text-align:\s*left;/
    );
    expect(STYLES_CSS).toContain(".pf-kit-toast.is-entering");
    expect(STYLES_CSS).not.toContain(
      '.pf-kit-toast[data-state="open"] {\n  animation: pf-kit-toast-in'
    );
    expect(STYLES_CSS).not.toContain(
      ".pf-kit-toast-stack:hover,\n.pf-kit-toast-stack:focus-within {\n  display: flex;"
    );
    expect(STYLES_CSS).toContain("overflow-anchor: none;");
    expect(STYLES_CSS).toContain(".pf-org-tree-row.is-drop-target");
  });
});
