import { describe, it, expect, vi, beforeEach } from "vitest";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
(globalThis as any).document = dom.window.document;
(globalThis as any).window = dom.window;
(globalThis as any).HTMLElement = dom.window.HTMLElement;

function patchElement(proto: any) {
  proto.empty = function () {
    this.innerHTML = "";
  };
  proto.addClass = function (...cls: string[]) {
    this.classList.add(...cls);
  };
  proto.removeClass = function (...cls: string[]) {
    this.classList.remove(...cls);
  };
  proto.toggleClass = function (cls: string, force?: boolean) {
    this.classList.toggle(cls, force);
  };
  proto.setText = function (text: string) {
    this.textContent = text;
  };
  proto.createDiv = function (opts?: any) {
    return this.createEl("div", opts);
  };
  proto.createSpan = function (opts?: any) {
    return this.createEl("span", opts);
  };
  proto.createEl = function (tag: string, opts?: any) {
    const el = this.ownerDocument.createElement(tag);
    if (opts?.cls) {
      for (const c of String(opts.cls).split(/\s+/).filter(Boolean)) {
        el.classList.add(c);
      }
    }
    if (opts?.text !== undefined) el.textContent = String(opts.text);
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) {
        el.setAttribute(k, String(v));
      }
    }
    this.appendChild(el);
    return el;
  };
}
patchElement(dom.window.HTMLElement.prototype);

vi.mock("obsidian", () => ({
  App: class {},
  Notice: class {},
  Menu: class {
    addItem() {
      return this;
    }
    addSeparator() {
      return this;
    }
    showAtMouseEvent() {}
  },
  Platform: { resourcePathPrefix: "app://local/" },
  TFile: class {},
  WorkspaceLeaf: class {},
  ItemView: class {
    leaf: any;
    app: any = {};
    contentEl: HTMLElement;
    constructor(leaf: any) {
      this.leaf = leaf;
      this.contentEl = dom.window.document.createElement("div");
    }
    async setState() {}
  },
  Modal: class {
    app: any;
    contentEl: HTMLElement;
    constructor(app: any) {
      this.app = app;
      this.contentEl = dom.window.document.createElement("div");
    }
    open() {
      (this as any).onOpen?.();
    }
    close() {}
  },
  MarkdownRenderer: class {},
  Component: class {},
  loadPdfJs: () => Promise.resolve({}),
}));

import {
  PaperForgeClient,
  type PdfAnnotationDto,
} from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";
import { PaperForgePdfView } from "../src/views/pdf-annotator";
import { OcrPaperDiagnosticModal } from "../src/views/ocr-diagnostic-modal";

function makeTransport(overrides: Partial<Transport> = {}): Transport {
  return {
    execute: vi.fn(async () => "{}"),
    stream: vi.fn(() => {
      throw new Error("stream not expected");
    }),
    ...overrides,
  };
}

describe("PaperForgeClient native Rust RPC cutover", () => {
  it("nativeGroundQuote sends exact quote/figure/table payloads and parses results", async () => {
    const rpc = vi.fn(async (payload: Record<string, unknown>) => {
      if (payload.quote) {
        return JSON.stringify({
          ok: true,
          command: "native.ground.quote",
          data: {
            ocr_dir: "/vault/.paperforge/ocr/KEY1",
            indexed_blocks: 12,
            indexed_objects: 3,
            result: {
              status: "exact",
              page: 2,
              rects: [[0.1, 0.2, 0.8, 0.25]],
              block_id: "b4",
              confidence: 0.99,
            },
          },
        });
      }
      if (payload.figure_id) {
        return JSON.stringify({
          ok: true,
          command: "native.ground.quote",
          data: {
            ocr_dir: "/vault/.paperforge/ocr/KEY1",
            indexed_blocks: 12,
            indexed_objects: 3,
            result: {
              status: "exact",
              stage: "exact_object",
              page: 4,
              figure_id: "figure_001",
              rects: [[0.12, 0.18, 0.88, 0.62]],
            },
          },
        });
      }
      return JSON.stringify({
        ok: true,
        command: "native.ground.quote",
        data: {
          ocr_dir: "/custom/ocr",
          indexed_blocks: 5,
          indexed_objects: 1,
          result: {
            status: "exact",
            page: 3,
            figure_id: "table_001",
            rects: [[0.08, 0.12, 0.92, 0.48]],
          },
        },
      });
    });

    const client = new PaperForgeClient({ transport: makeTransport({ rpc }) });

    const quoteRes = await client.nativeGroundQuote(
      "KEY1",
      "Mean sensitivity reached 94.2%",
      {
        pageHint: 2,
        sectionHint: "Results",
        strictVerify: true,
        vaultPath: "/vault",
      }
    );
    expect(rpc).toHaveBeenNthCalledWith(
      1,
      {
        op: "native.ground.quote",
        vault: "/vault",
        key: "KEY1",
        paper_key: "KEY1",
        quote: "Mean sensitivity reached 94.2%",
        page_hint: 2,
        section_hint: "Results",
        strict_verify: true,
      },
      5000
    );
    expect(quoteRes?.indexed_blocks).toBe(12);
    expect(quoteRes?.result.page).toBe(2);
    expect(quoteRes?.result.rects).toEqual([[0.1, 0.2, 0.8, 0.25]]);

    const figRes = await client.nativeGroundQuote("KEY1", "Fig 1", {
      kind: "figure",
    });
    expect(rpc).toHaveBeenNthCalledWith(
      2,
      {
        op: "native.ground.quote",
        key: "KEY1",
        paper_key: "KEY1",
        figure_id: "Fig 1",
      },
      5000
    );
    expect(figRes?.result.figure_id).toBe("figure_001");
    expect(figRes?.result.page).toBe(4);

    const tblRes = await client.nativeGroundQuote("", "Table 1", {
      kind: "table",
      ocrDir: "/custom/ocr",
    });
    expect(rpc).toHaveBeenNthCalledWith(
      3,
      {
        op: "native.ground.quote",
        ocr_dir: "/custom/ocr",
        table_id: "Table 1",
      },
      5000
    );
    expect(tblRes?.result.page).toBe(3);
  });

  it("nativeGroundQuote returns null gracefully when rpc is missing, fails, or returns error", async () => {
    const noRpc = new PaperForgeClient({ transport: makeTransport() });
    expect(await noRpc.nativeGroundQuote("K1", "quote")).toBeNull();

    const errRpc = new PaperForgeClient({
      transport: makeTransport({
        rpc: vi.fn(async () =>
          JSON.stringify({
            ok: false,
            error: { code: "OCR_ARTIFACTS_NOT_FOUND" },
          })
        ),
      }),
    });
    expect(await errRpc.nativeGroundQuote("K1", "quote")).toBeNull();

    const throwRpc = new PaperForgeClient({
      transport: makeTransport({
        rpc: vi.fn(async () => {
          throw new Error("daemon unavailable");
        }),
      }),
    });
    expect(await throwRpc.nativeGroundQuote("K1", "quote")).toBeNull();

    const badJsonRpc = new PaperForgeClient({
      transport: makeTransport({
        rpc: vi.fn(async () => "not-json"),
      }),
    });
    expect(await badJsonRpc.nativeGroundQuote("K1", "quote")).toBeNull();
  });

  it("zoteroDetect prefers native.zotero.collections RPC and skips CLI execute", async () => {
    const execute = vi.fn(async () => "{}");
    const rpc = vi.fn(async (payload: Record<string, unknown>) => {
      if (payload.op === "native.zotero.collections") {
        return JSON.stringify({
          ok: true,
          command: "native.zotero.collections",
          data: {
            found: true,
            snapshot_mode: "lock_free_ro",
            zotero_data_dir: "/zotero/data",
            total_papers: 42,
            count: 1,
            collections: [
              {
                key: "COLROOT1",
                name: "Radiology",
                parent_key: null,
                path: "Radiology",
                direct_item_count: 12,
                item_count: 42,
                top_level: true,
              },
            ],
          },
        });
      }
      return JSON.stringify({
        ok: true,
        command: "native.zotero.discover",
        data: {
          found: true,
          location_status: "inside_vault",
          zotero_data_dir: "/zotero/data",
          sqlite_path: "/zotero/data/zotero.sqlite",
          base_attachment_path: "/zotero/files",
          junction_path: null,
          target_dir: null,
        },
      });
    });

    const client = new PaperForgeClient({
      transport: makeTransport({ execute, rpc }),
    });

    const disc = await client.nativeZoteroDiscover("/zotero/data");
    expect(disc?.location_status).toBe("inside_vault");
    expect(disc?.sqlite_path).toBe("/zotero/data/zotero.sqlite");

    const det = await client.zoteroDetect("/zotero/data");
    expect(det).toEqual({
      found: true,
      zotero_dir: "/zotero/data",
      total_papers: 42,
      collections: [
        {
          key: "COLROOT1",
          name: "Radiology",
          parent_key: null,
          path: "Radiology",
          direct_item_count: 12,
          item_count: 42,
          top_level: true,
        },
      ],
    });
    expect(rpc).toHaveBeenCalledWith(
      {
        op: "native.zotero.collections",
        zotero_data_dir: "/zotero/data",
        zotero_dir: "/zotero/data",
      },
      8000
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("zoteroDetect falls back transparently to CLI when native RPC fails or is unsupported", async () => {
    const execute = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: {
          found: true,
          zotero_dir: "/cli/zotero",
          total_papers: 7,
          collections: [],
        },
      })
    );
    const rpc = vi.fn(async () => {
      throw new Error("unknown op native.zotero.collections");
    });

    const client = new PaperForgeClient({
      transport: makeTransport({ execute, rpc }),
    });
    const det = await client.zoteroDetect("/cli/zotero");
    expect(det).toEqual({
      found: true,
      zotero_dir: "/cli/zotero",
      total_papers: 7,
      collections: [],
    });
    expect(execute).toHaveBeenCalledWith(
      ["zotero", "detect", "--path", "/cli/zotero", "--json"],
      expect.objectContaining({ timeoutMs: 15000 })
    );
  });

  it("sdkOcrCapability, sdkOcrProviders, sdkOcrDoctor, and nativeEmbedStatus parse and degrade cleanly", async () => {
    const rpc = vi.fn(async (payload: Record<string, unknown>) => {
      switch (payload.op) {
        case "sdk.ocr.capability":
          return JSON.stringify({
            registered_tools: ["ocr"],
            capability: {
              tool: "ocr",
              available: true,
              tool_version: "0.2.1",
              operations: ["ocr.doctor", "ocr.providers"],
            },
          });
        case "sdk.ocr.providers":
          return JSON.stringify({
            status: "succeeded",
            tool: "ocr",
            metadata: { providers: [{ id: "preparsed", available: true }] },
          });
        case "sdk.ocr.doctor":
          return JSON.stringify({
            status: "succeeded",
            tool: "ocr",
            metadata: { status: "ok" },
          });
        case "native.embed.status":
          return JSON.stringify({
            ok: true,
            data: {
              available: true,
              program: "paperforge-embed",
              running: false,
            },
          });
        default:
          return JSON.stringify({ ok: false });
      }
    });

    const client = new PaperForgeClient({ transport: makeTransport({ rpc }) });
    const cap = await client.sdkOcrCapability();
    expect(cap?.registered_tools).toEqual(["ocr"]);
    expect(cap?.capability?.available).toBe(true);
    expect(cap?.capability?.tool_version).toBe("0.2.1");

    const providers = await client.sdkOcrProviders();
    expect(providers?.status).toBe("succeeded");

    const doctor = await client.sdkOcrDoctor();
    expect(doctor?.status).toBe("succeeded");

    const embed = await client.nativeEmbedStatus();
    expect(embed).toMatchObject({
      available: true,
      program: "paperforge-embed",
      running: false,
    });

    // Direct (non-envelope) native.embed.status shape also works.
    const directClient = new PaperForgeClient({
      transport: makeTransport({
        rpc: vi.fn(async () => JSON.stringify({ available: false })),
      }),
    });
    expect(await directClient.nativeEmbedStatus()).toMatchObject({
      available: false,
    });

    // Graceful null fallback when RPC absent or failing.
    const fallbackClient = new PaperForgeClient({ transport: makeTransport() });
    expect(await fallbackClient.sdkOcrCapability()).toBeNull();
    expect(await fallbackClient.sdkOcrProviders()).toBeNull();
    expect(await fallbackClient.sdkOcrDoctor()).toBeNull();
    expect(await fallbackClient.nativeEmbedStatus()).toBeNull();
  });
});

describe("OcrPaperDiagnosticModal native engine readiness chip", () => {
  beforeEach(() => {
    dom.window.document.body.innerHTML = "";
  });

  it("shows native OCR engine chip only when sdkOcrCapability reports available=true", async () => {
    const baseRow = {
      key: "P001",
      title: "Sample Study",
      status: "done",
      health: "healthy",
      recommended_action: "none",
      pages: 10,
    };

    const modalWithEngine = new OcrPaperDiagnosticModal({} as any, {
      paperKey: "P001",
      getClient: () =>
        ({
          queryOcrPapers: vi.fn(async () => [baseRow]),
          sdkOcrCapability: vi.fn(async () => ({
            registered_tools: ["ocr"],
            capability: { tool: "ocr", available: true, tool_version: "0.2.1" },
          })),
        }) as any,
      onRerunOcr: vi.fn(),
    });
    modalWithEngine.open();
    await new Promise((r) => setTimeout(r, 0));
    const chip = modalWithEngine.contentEl.querySelector(
      '[data-pf-testid="ocr-diag-native-engine"]'
    );
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain("0.2.1");

    const modalWithoutEngine = new OcrPaperDiagnosticModal({} as any, {
      paperKey: "P001",
      getClient: () =>
        ({
          queryOcrPapers: vi.fn(async () => [baseRow]),
          sdkOcrCapability: vi.fn(async () => null),
        }) as any,
      onRerunOcr: vi.fn(),
    });
    modalWithoutEngine.open();
    await new Promise((r) => setTimeout(r, 0));
    expect(
      modalWithoutEngine.contentEl.querySelector(
        '[data-pf-testid="ocr-diag-native-engine"]'
      )
    ).toBeNull();
  });
});

describe("PaperForgePdfView native grounding upgrade", () => {
  function makeAnn(
    overrides: Partial<PdfAnnotationDto> = {}
  ): PdfAnnotationDto {
    return {
      ann_id: "ann-1",
      paper_id: "PAPER1",
      page: 2,
      kind: "margin",
      color: "yellow",
      intent: "evidence",
      author: "agent",
      grounding_tier: "margin_fallback",
      exact_text: "Mean sensitivity reached 94.2% across the cohort.",
      comment: "Key finding",
      tags: [],
      rects: [],
      section_path: "Results",
      block_id: "",
      figure_id: "",
      crop_asset_rel: "",
      embed_wikilink: "",
      pdf_sha256: "",
      created_at: "",
      updated_at: "",
      style: { verification_status: "margin_fallback" },
      ...overrides,
    };
  }

  it("upgrades margin_fallback annotations with verified rects from nativeGroundQuote", async () => {
    const nativeGroundQuote = vi.fn(async (_key: string, query: string) => {
      if (query.includes("sensitivity")) {
        return {
          ocr_dir: "/ocr",
          indexed_blocks: 10,
          indexed_objects: 2,
          result: {
            status: "exact",
            page: 3,
            rects: [[0.1, 0.25, 0.85, 0.3]],
          },
        };
      }
      return {
        ocr_dir: "/ocr",
        indexed_blocks: 10,
        indexed_objects: 2,
        result: { status: "not_found", rects: [] },
      };
    });

    const view = new PaperForgePdfView({} as any, {
      getClient: () => ({ nativeGroundQuote }) as any,
    });
    const priv = view as any;
    const refreshSpy = vi
      .spyOn(priv, "_refreshOverlays")
      .mockImplementation(() => {});
    const sidebarSpy = vi
      .spyOn(priv, "_renderSidebarBody")
      .mockImplementation(() => {});

    const upgradable = makeAnn({ ann_id: "a-up" });
    const unfound = makeAnn({
      ann_id: "a-miss",
      exact_text: "Missing sentence that cannot be located.",
    });
    const ink = makeAnn({
      ann_id: "a-ink",
      kind: "ink",
      rects: [],
      exact_text: "Should be ignored",
    });

    priv._state = { paperKey: "PAPER1" };
    priv._loadVersion = 1;
    priv._annotations = [upgradable, unfound, ink];

    await priv._upgradeUngroundedAnnotations("PAPER1", 1);

    expect(nativeGroundQuote).toHaveBeenCalledTimes(2);
    expect(upgradable.page).toBe(3);
    expect(upgradable.rects).toEqual([[0.1, 0.25, 0.85, 0.3]]);
    expect(upgradable.grounding_tier).toBe("pdf_verified_grounding");
    expect(upgradable.style?.verification_status).toBe("exact");

    // Margin fallback preserved cleanly when not_found
    expect(unfound.rects).toEqual([]);
    expect(unfound.grounding_tier).toBe("margin_fallback");
    expect(unfound.style?.verification_status).toBe("margin_fallback");

    // Geometry annotations untouched
    expect(ink.rects).toEqual([]);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(sidebarSpy).toHaveBeenCalledTimes(1);
  });

  it("focuses verified rects on deep-link label jump when rects are missing", async () => {
    const nativeGroundQuote = vi.fn(async () => ({
      ocr_dir: "/ocr",
      indexed_blocks: 4,
      indexed_objects: 2,
      result: {
        status: "exact",
        page: 5,
        figure_id: "figure_001",
        rects: [[0.12, 0.15, 0.88, 0.6]],
      },
    }));

    const view = new PaperForgePdfView({} as any, {
      getClient: () => ({ nativeGroundQuote }) as any,
    });
    const priv = view as any;
    const focusSpy = vi
      .spyOn(view, "focusEvidenceAnchor")
      .mockImplementation(() => {});
    priv._state = { paperKey: "PAPER1" };
    priv._loadVersion = 2;

    await priv._upgradeDeepLinkLabel("PAPER1", "Fig 1", 4, 2);

    expect(nativeGroundQuote).toHaveBeenCalledWith("PAPER1", "Fig 1", {
      kind: "figure",
      pageHint: 4,
    });
    expect(focusSpy).toHaveBeenCalledWith(
      5,
      [[0.12, 0.15, 0.88, 0.6]],
      "Fig 1"
    );
  });

  it("preserves margin fallback when nativeGroundQuote returns null or stale loadVersion", async () => {
    let resolveFn!: (v: unknown) => void;
    const nativeGroundQuote = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFn = resolve;
        })
    );
    const view = new PaperForgePdfView({} as any, {
      getClient: () => ({ nativeGroundQuote }) as any,
    });
    const priv = view as any;
    const refreshSpy = vi
      .spyOn(priv, "_refreshOverlays")
      .mockImplementation(() => {});
    const ann = makeAnn({ ann_id: "a-stale" });
    priv._state = { paperKey: "PAPER1" };
    priv._loadVersion = 1;
    priv._annotations = [ann];

    const p = priv._upgradeUngroundedAnnotations("PAPER1", 1);
    // Simulate switching papers before RPC finishes
    priv._loadVersion = 2;
    resolveFn({
      ocr_dir: "/ocr",
      indexed_blocks: 1,
      indexed_objects: 0,
      result: { status: "exact", page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] },
    });
    await p;

    expect(ann.rects).toEqual([]);
    expect(ann.grounding_tier).toBe("margin_fallback");
    expect(refreshSpy).not.toHaveBeenCalled();
  });
});
