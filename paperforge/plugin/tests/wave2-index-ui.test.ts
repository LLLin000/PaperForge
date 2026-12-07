import { describe, it, expect, vi, beforeEach } from "vitest";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
(globalThis as unknown as Record<string, unknown>).document =
  dom.window.document;
(globalThis as unknown as Record<string, unknown>).window = dom.window;
(globalThis as unknown as Record<string, unknown>).HTMLElement =
  dom.window.HTMLElement;

function patchElement(proto: Record<string, unknown>) {
  proto.empty = function (this: HTMLElement) {
    this.innerHTML = "";
  };
  proto.addClass = function (this: HTMLElement, ...cls: string[]) {
    for (const c of cls) {
      for (const part of String(c).split(/\s+/).filter(Boolean)) {
        this.classList.add(part);
      }
    }
  };
  proto.removeClass = function (this: HTMLElement, ...cls: string[]) {
    for (const c of cls) {
      for (const part of String(c).split(/\s+/).filter(Boolean)) {
        this.classList.remove(part);
      }
    }
  };
  proto.toggleClass = function (
    this: HTMLElement,
    cls: string,
    force?: boolean
  ) {
    this.classList.toggle(cls, force);
  };
  proto.setText = function (this: HTMLElement, text: string) {
    this.textContent = text;
  };
  proto.createDiv = function (this: HTMLElement, opts?: unknown) {
    return (
      this as unknown as { createEl: (t: string, o?: unknown) => HTMLElement }
    ).createEl("div", opts);
  };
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
      for (const c of String(opts.cls).split(/\s+/).filter(Boolean)) {
        el.classList.add(c);
      }
    }
    if (opts?.text !== undefined) el.textContent = String(opts.text);
    if (opts?.type && "type" in el) (el as HTMLButtonElement).type = opts.type;
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) {
        el.setAttribute(k, String(v));
      }
    }
    this.appendChild(el);
    return el;
  };
}
patchElement(
  dom.window.HTMLElement.prototype as unknown as Record<string, unknown>
);

vi.mock("obsidian", () => ({
  App: class {},
  Notice: class {},
  Menu: class {},
  Platform: { resourcePathPrefix: "app://local/" },
  TFile: class {},
  WorkspaceLeaf: class {},
  ItemView: class {
    leaf: unknown;
    app: unknown = {};
    contentEl: HTMLElement;
    constructor(leaf: unknown) {
      this.leaf = leaf;
      this.contentEl = dom.window.document.createElement("div");
    }
    async setState() {}
  },
  Modal: class {},
  MarkdownRenderer: class {},
  Component: class {},
  loadPdfJs: async () => null,
}));

import { PaperForgePdfView } from "../src/views/pdf-annotator";
import { setLanguage } from "../src/i18n";

describe("PaperForgePdfView paper-board TOC integration (Wave 2B)", () => {
  beforeEach(() => {
    setLanguage({ vault: { getConfig: () => "zh" } } as never, "zh");
  });

  it("renders structured sections and Figures/Tables from paperBoard and scrolls on object click", async () => {
    const paperBoard = vi.fn().mockResolvedValue({
      paper: { zotero_key: "K_IDX", index_status: "indexed" },
      tier1_inventory: {
        index_status: "indexed",
        structure_tree: {
          version: "v1",
          nodes: [
            { title: "1. Introduction", depth: 1, page_span: [1, 2] },
            { title: "2.1 Fabrication", depth: 2, page_span: [3, 4] },
          ],
        },
        objects: [
          {
            id: "figure_001",
            kind: "figure",
            page: 4,
            caption: "Fig 1. TEM characterization",
          },
          {
            id: "table_001",
            kind: "table",
            page: 6,
            caption: "Table 1. Primers list",
          },
        ],
      },
    });
    const plugin = {
      getClient: () => ({ paperBoard }),
      requestIndexRun: vi.fn(),
    };
    const view = new PaperForgePdfView({} as never, plugin as never);
    const sidebarBody = dom.window.document.createElement("div");
    const scrollToPage = vi.fn();
    (view as unknown as Record<string, unknown>)._state = { paperKey: "K_IDX" };
    (view as unknown as Record<string, unknown>)._sidebarTab = "toc";
    (view as unknown as Record<string, unknown>)._sidebarContentEl =
      sidebarBody;
    (view as unknown as Record<string, unknown>).scrollToPage = scrollToPage;

    await (
      view as unknown as { _loadTocOutline: () => Promise<void> }
    )._loadTocOutline();

    expect(paperBoard).toHaveBeenCalledWith("K_IDX");
    const sectionRows = sidebarBody.querySelectorAll(
      ".pf-pdf-toc-row:not(.pf-pdf-toc-obj-row)"
    );
    expect(sectionRows.length).toBe(2);
    expect(sectionRows[0]?.textContent).toContain("1. Introduction");
    expect(sectionRows[0]?.textContent).toContain("P1–2");
    expect(sectionRows[1]?.textContent).toContain("2.1 Fabrication");
    expect(sectionRows[1]?.textContent).toContain("P3–4");

    const objRows = sidebarBody.querySelectorAll<HTMLButtonElement>(
      '[data-pf-testid="pdf-toc-object-row"]'
    );
    expect(objRows.length).toBe(2);
    expect(objRows[0]?.textContent).toContain("Fig");
    expect(objRows[0]?.textContent).toContain("TEM characterization");
    expect(objRows[1]?.textContent).toContain("Tab");
    objRows[1]?.click();
    expect(scrollToPage).toHaveBeenCalledWith(6);

    expect(
      sidebarBody.querySelector('[data-pf-testid="pdf-toc-index-hint"]')
    ).toBeNull();
  });

  it("derives relative TOC indentation from node.level even when tree depth is flat", async () => {
    const { PaperForgePdfView } = await import("../src/views/pdf-annotator");
    const paperBoard = vi.fn().mockResolvedValue({
      tier1_inventory: {
        structure_tree: {
          nodes: [
            { title: "Opening", page_span: [1, 2], depth: 1, level: 2 },
            {
              title: "Materials and methods",
              page_span: [2, 2],
              depth: 1,
              level: 3,
            },
            { title: "Statistics", page_span: [4, 4], depth: 2, level: 4 },
            { title: "Discussion", page_span: [7, 10], depth: 1, level: 2 },
          ],
        },
        objects: [],
      },
    });
    const view = new PaperForgePdfView(
      {} as never,
      {
        getClient: () => ({ paperBoard }),
        requestIndexRun: vi.fn(),
      } as never
    );
    const sidebarBody = dom.window.document.createElement("div");
    (view as unknown as Record<string, unknown>)._state = {
      paperKey: "D3QUAEJW",
    };
    (view as unknown as Record<string, unknown>)._sidebarTab = "toc";
    (view as unknown as Record<string, unknown>)._sidebarContentEl =
      sidebarBody;

    await (
      view as unknown as { _loadTocOutline: () => Promise<void> }
    )._loadTocOutline();
    const rows = Array.from(
      sidebarBody.querySelectorAll(".pf-pdf-toc-row:not(.pf-pdf-toc-obj-row)")
    );
    expect(rows.map((r) => r.className)).toEqual([
      "pf-pdf-toc-row is-depth-0",
      "pf-pdf-toc-row is-depth-1",
      "pf-pdf-toc-row is-depth-2",
      "pf-pdf-toc-row is-depth-0",
    ]);
  });

  it("falls back to PDF outline with non-blocking index hint when pdf_only and dispatches requestIndexRun", async () => {
    const paperBoard = vi.fn().mockResolvedValue({
      paper: { zotero_key: "K_PDF", index_status: "pdf_only" },
      tier1_inventory: {
        index_status: "pdf_only",
        structure_tree: null,
        objects: [],
      },
    });
    const requestIndexRun = vi.fn().mockResolvedValue(undefined);
    const plugin = {
      getClient: () => ({ paperBoard }),
      requestIndexRun,
    };
    const view = new PaperForgePdfView({} as never, plugin as never);
    const sidebarBody = dom.window.document.createElement("div");
    (view as unknown as Record<string, unknown>)._state = { paperKey: "K_PDF" };
    (view as unknown as Record<string, unknown>)._sidebarTab = "toc";
    (view as unknown as Record<string, unknown>)._sidebarContentEl =
      sidebarBody;
    (view as unknown as Record<string, unknown>)._doc = {
      getOutline: async () => [
        { title: "Native PDF Abstract", dest: null, items: [] },
      ],
    };

    await (
      view as unknown as { _loadTocOutline: () => Promise<void> }
    )._loadTocOutline();

    const rows = sidebarBody.querySelectorAll(".pf-pdf-toc-row");
    expect(rows.length).toBe(1);
    expect(rows[0]?.textContent).toContain("Native PDF Abstract");

    const hint = sidebarBody.querySelector(
      '[data-pf-testid="pdf-toc-index-hint"]'
    );
    expect(hint).not.toBeNull();
    const indexBtn = sidebarBody.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pdf-toc-index-btn"]'
    );
    expect(indexBtn).not.toBeNull();
    indexBtn?.click();
    expect(requestIndexRun).toHaveBeenCalledWith({ keys: ["K_PDF"] });
  });

  it("rejects stale or replaced paperBoard structure trees and clamps out-of-range page numbers (P1-06)", async () => {
    const paperBoard = vi.fn().mockResolvedValue({
      paper: { zotero_key: "K_STALE", index_status: "needs_repair" },
      tier1_inventory: {
        index_status: "needs_repair",
        derived_stale: true,
        structure_valid: false,
        ocr_asset_state: "pdf_replaced",
        structure_tree: {
          version: "v1",
          nodes: [{ title: "Stale OCR Heading", depth: 1, page_span: [2, 5] }],
        },
        objects: [
          {
            id: "figure_999",
            kind: "figure",
            page: 3,
            caption: "Stale Figure 1",
          },
        ],
      },
    });
    const plugin = {
      getClient: () => ({ paperBoard }),
      requestIndexRun: vi.fn(),
    };
    const view = new PaperForgePdfView({} as never, plugin as never);
    const sidebarBody = dom.window.document.createElement("div");
    (view as unknown as Record<string, unknown>)._state = {
      paperKey: "K_STALE",
    };
    (view as unknown as Record<string, unknown>)._sidebarTab = "toc";
    (view as unknown as Record<string, unknown>)._sidebarContentEl =
      sidebarBody;
    (view as unknown as Record<string, unknown>)._doc = {
      numPages: 4,
      getOutline: async () => [
        { title: "Fresh Native Outline", dest: null, items: [] },
      ],
    };

    await (
      view as unknown as { _loadTocOutline: () => Promise<void> }
    )._loadTocOutline();

    expect(sidebarBody.textContent).not.toContain("Stale OCR Heading");
    expect(sidebarBody.textContent).not.toContain("Stale Figure 1");
    expect(sidebarBody.textContent).toContain("Fresh Native Outline");
    expect(
      sidebarBody.querySelectorAll('[data-pf-testid="pdf-toc-object-row"]')
        .length
    ).toBe(0);
  });

  it("skips structure nodes/objects with missing or out-of-range pages and clamps endPage to numPages", async () => {
    const paperBoard = vi.fn().mockResolvedValue({
      paper: { zotero_key: "K_BND", index_status: "indexed" },
      tier1_inventory: {
        index_status: "indexed",
        structure_valid: true,
        derived_stale: false,
        structure_tree: {
          version: "v1",
          nodes: [
            { title: "Valid Clamped Section", depth: 1, page_span: [2, 99] },
            { title: "OOB Section", depth: 1, page_span: [10, 12] },
            { title: "Missing Page Section", depth: 1 },
          ],
        },
        objects: [
          { id: "figure_001", kind: "figure", page: 0, caption: "Invalid P0" },
          { id: "figure_002", kind: "figure", page: 12, caption: "OOB Fig" },
          { id: "figure_003", kind: "figure", page: 3, caption: "Valid Fig 3" },
        ],
      },
    });
    const plugin = {
      getClient: () => ({ paperBoard }),
      requestIndexRun: vi.fn(),
    };
    const view = new PaperForgePdfView({} as never, plugin as never);
    const sidebarBody = dom.window.document.createElement("div");
    (view as unknown as Record<string, unknown>)._state = { paperKey: "K_BND" };
    (view as unknown as Record<string, unknown>)._sidebarTab = "toc";
    (view as unknown as Record<string, unknown>)._sidebarContentEl =
      sidebarBody;
    (view as unknown as Record<string, unknown>)._doc = {
      numPages: 4,
      getOutline: async () => [],
    };

    await (
      view as unknown as { _loadTocOutline: () => Promise<void> }
    )._loadTocOutline();

    const sectionRows = sidebarBody.querySelectorAll(
      ".pf-pdf-toc-row:not(.pf-pdf-toc-obj-row)"
    );
    expect(sectionRows.length).toBe(1);
    expect(sectionRows[0]?.textContent).toContain("Valid Clamped Section");
    expect(sectionRows[0]?.textContent).toContain("P2–4");

    const objRows = sidebarBody.querySelectorAll(
      '[data-pf-testid="pdf-toc-object-row"]'
    );
    expect(objRows.length).toBe(1);
    expect(objRows[0]?.textContent).toContain("Valid Fig 3");
  });
});
