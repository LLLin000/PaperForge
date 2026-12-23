// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("obsidian", () => {
  class Component {
    load() {}
    unload() {}
  }
  class ItemView extends Component {
    app: any;
    leaf: any;
    contentEl = document.createElement("div");
    containerEl = document.createElement("div");
    constructor(leaf: any) {
      super();
      this.leaf = leaf;
      this.app = leaf?.app ?? {};
      this.containerEl.appendChild(this.contentEl);
    }
    async setState() {}
  }
  return {
    App: class {},
    Component,
    ItemView,
    Platform: { resourcePathPrefix: "app://local/" },
    TFile: class {},
    WorkspaceLeaf: class {},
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
    loadPdfJs: vi.fn(),
  };
});

import {
  PaperForgeClient,
  type NativeReconstructRenderDto,
} from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";
import {
  ReconstructReaderController,
  annotationsToReconstructHighlights,
  ensureObsidianEmbedHtml,
  rewriteRelativeAssetsHtml,
} from "../src/views/reconstruct-reader";
import { PaperForgeFloatingOrb } from "../src/views/floating-orb";
import { PaperForgePdfView } from "../src/views/pdf-annotator";
import { setLanguage } from "../src/i18n";

function makeClient(
  rpcImpl: (payload: Record<string, unknown>) => Promise<string>
) {
  const transport: Transport = {
    execute: vi.fn(),
    stream: vi.fn(),
    rpc: vi.fn(rpcImpl),
    getVaultPath: () => "/vault/demo",
  } as unknown as Transport;
  return {
    client: new PaperForgeClient({ transport, vaultPath: "/vault/demo" }),
    rpc: transport.rpc as ReturnType<typeof vi.fn>,
  };
}

describe("PaperForgeClient — native.reconstruct.* RPCs", () => {
  it("calls native.reconstruct.status and unwraps envelope cleanly", async () => {
    const { client, rpc } = makeClient(async () =>
      JSON.stringify({
        ok: true,
        data: {
          available: true,
          paper_key: "RSNA2026",
          preferred_source: "jats_xml",
          has_xml: true,
          has_html: false,
          has_bundle: true,
          has_translation_cache: true,
        },
      })
    );
    const st = await client.reconstructStatus("RSNA2026");
    expect(rpc).toHaveBeenCalledWith(
      {
        op: "native.reconstruct.status",
        paper_key: "RSNA2026",
        vault: "/vault/demo",
      },
      5000
    );
    expect(st).toMatchObject({
      available: true,
      paper_key: "RSNA2026",
      preferred_source: "jats_xml",
      has_xml: true,
    });
    await expect(client.reconstructStatus("  ")).resolves.toBeNull();
  });

  it("calls native.reconstruct.render with layout/lang/force/embed options", async () => {
    const { client, rpc } = makeClient(async () =>
      JSON.stringify({
        ok: true,
        data: {
          paper_key: "RSNA2026",
          source_kind: "jats_xml",
          route_reason: "Native JATS XML",
          html: "<!DOCTYPE html><html><body><article>OK</article></body></html>",
          has_translation: true,
          outline: [{ id: "sec-1", title: "Methods", level: 1, page: 2 }],
          tables: [{ id: "tbl-1", label: "Table 1", page: 3 }],
          figures: [{ id: "fig-1", label: "Figure 1", page: 4 }],
          stats: { section_count: 1 },
        },
      })
    );
    const res = await client.reconstructRender("RSNA2026", {
      layout: "journal",
      target_lang: "zh",
      force: true,
      embed: true,
    });
    expect(rpc).toHaveBeenCalledWith(
      {
        op: "native.reconstruct.render",
        paper_key: "RSNA2026",
        vault: "/vault/demo",
        layout: "journal",
        target_lang: "zh",
        force: true,
        embed: true,
      },
      60000
    );
    expect(res?.source_kind).toBe("jats_xml");
    expect(res?.html).toContain("<article>OK</article>");
    expect(res?.outline).toHaveLength(1);

    const err = makeClient(async () => JSON.stringify({ ok: false }));
    await expect(err.client.reconstructRender("RSNA2026")).resolves.toBeNull();
  });
});

describe("ReconstructReaderController — sandboxed iframe + postMessage bridge", () => {
  let host: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    document.body.className = "";
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it("mounts srcdoc iframe with data-embed=obsidian, forwards postMessage controls, and handles pf:selection", async () => {
    const renderPayload: NativeReconstructRenderDto = {
      paper_key: "P001",
      source_kind: "pfocr_bundle",
      html: '<!DOCTYPE html><html lang="zh-CN"><body><p>Body</p></body></html>',
      has_translation: true,
      outline: [{ id: "sec-2", title: "Results", page: 3 }],
    };
    const mockClient = {
      reconstructRender: vi.fn().mockResolvedValue(renderPayload),
    };
    const created: Array<Record<string, unknown>> = [];
    const onCreateAnnotation = vi.fn(async (sel) => {
      created.push(sel as unknown as Record<string, unknown>);
      return [
        {
          id: "ann-1",
          block_id: sel.block_id,
          quote: sel.quote,
          color: sel.color,
          page: sel.page,
          anchor_lang: sel.anchor_lang,
        },
      ];
    });

    const ctrl = new ReconstructReaderController();
    expect(ctrl.isMounted()).toBe(false);

    const res = await ctrl.mount(host, "P001", {
      client: mockClient,
      layout: "zen",
      langMode: "zh",
      theme: "system",
      onCreateAnnotation,
    });
    expect(res?.paper_key).toBe("P001");
    expect(ctrl.isMounted()).toBe(true);

    const iframe = host.querySelector<HTMLIFrameElement>(
      "iframe.pf-reconstruct-iframe"
    )!;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("sandbox")).toBe(
      "allow-scripts allow-same-origin"
    );
    expect(iframe.srcdoc).toContain('data-embed="obsidian"');

    const posted: Array<[unknown, string]> = [];
    const fakeWin = {
      postMessage: vi.fn((msg: unknown, target: string) => {
        posted.push([msg, target]);
      }),
    };
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeWin,
      configurable: true,
    });

    ctrl.setLayout("journal");
    ctrl.setLangMode("bilingual");
    document.body.classList.add("theme-dark");
    ctrl.setTheme("system");
    ctrl.setTheme("light");
    ctrl.scrollToId("sec-2");
    ctrl.applyHighlights([
      { id: "h1", block_id: "b1", quote: "AUC 0.95", color: "yellow" },
    ]);

    expect(posted).toEqual([
      [{ type: "pf:set-layout", layout: "journal" }, "*"],
      [{ type: "pf:set-mode", mode: "bilingual" }, "*"],
      [{ type: "pf:set-theme", theme: "dark" }, "*"],
      [{ type: "pf:set-theme", theme: "light" }, "*"],
      [{ type: "pf:scroll-to", id: "sec-2" }, "*"],
      [
        {
          type: "pf:apply-highlights",
          highlights: [
            { id: "h1", block_id: "b1", quote: "AUC 0.95", color: "yellow" },
          ],
        },
        "*",
      ],
    ]);

    // Simulate text selection message from iframe
    posted.length = 0;
    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWin as unknown as MessageEventSource,
        data: {
          type: "pf:selection",
          block_id: "p-12",
          page: 4,
          quote: "Validation AUC reached 0.94.",
          anchor_lang: "en",
          rect: { left: 180, top: 120, width: 100 },
        },
      })
    );

    const bar = host.querySelector<HTMLElement>(
      '[data-pf-testid="reconstruct-selection-bar"]'
    );
    expect(bar).not.toBeNull();
    bar!
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="reconstruct-hl-green"]'
      )!
      .click();

    await vi.waitFor(() => {
      expect(onCreateAnnotation).toHaveBeenCalledTimes(1);
    });
    expect(created[0]).toEqual({
      anchor_kind: "block_text",
      block_id: "p-12",
      page: 4,
      quote: "Validation AUC reached 0.94.",
      anchor_lang: "en",
      color: "green",
    });
    expect(posted).toContainEqual([
      {
        type: "pf:apply-highlights",
        highlights: [
          {
            id: "ann-1",
            block_id: "p-12",
            quote: "Validation AUC reached 0.94.",
            color: "green",
            page: 4,
            anchor_lang: "en",
          },
        ],
      },
      "*",
    ]);

    ctrl.unmount();
    expect(ctrl.isMounted()).toBe(false);
    expect(host.querySelector("iframe")).toBeNull();
  });

  it("preserves existing data-embed attribute and maps annotations cleanly", () => {
    const already = '<html lang="zh" data-embed="obsidian"></html>';
    expect(ensureObsidianEmbedHtml(already)).toBe(already);
    const mapped = annotationsToReconstructHighlights([
      {
        ann_id: "a1",
        paper_id: "P1",
        page: 2,
        kind: "highlight",
        color: "blue",
        intent: "evidence",
        exact_text: "Key result",
        comment: "",
        tags: [],
        rects: [[0.1, 0.1, 0.5, 0.2]],
        style: { anchor_lang: "zh", block_id: "b-9" },
        section_path: "Results",
        block_id: "",
        figure_id: "",
        crop_asset_rel: "",
        embed_wikilink: "",
        pdf_sha256: "",
        created_at: "",
        updated_at: "",
      },
    ]);
    expect(mapped).toEqual([
      {
        id: "a1",
        block_id: "b-9",
        quote: "Key result",
        color: "blue",
        page: 2,
        anchor_lang: "zh",
      },
    ]);
  });
});

describe("Floating Orb — PDF <-> Reconstruct Reader toggle & controls", () => {
  let mount: HTMLElement;

  beforeEach(() => {
    setLanguage({} as any, "zh");
    mount = document.createElement("div");
    document.body.appendChild(mount);
  });

  afterEach(() => {
    mount.remove();
  });

  it("toggles PDF <-> Reconstruct surface and exposes Zen/Journal + ZH/Bilingual/EN controls in reconstruct mode", async () => {
    let surfaceMode: "pdf" | "reconstruct" = "pdf";
    let layout: "zen" | "journal" = "zen";
    let langMode: "zh" | "bilingual" | "en" = "zh";
    const setSurfaceMode = vi.fn((m: "pdf" | "reconstruct") => {
      surfaceMode = m;
    });
    const setReconstructLayout = vi.fn((l: "zen" | "journal") => {
      layout = l;
    });
    const setReconstructLangMode = vi.fn((m: "zh" | "bilingual" | "en") => {
      langMode = m;
    });

    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getContextMode: () => "pdf",
      getToolboxBridge: () => ({
        getReaderAppearance: () => ({
          theme: "paper",
          scale: 1.25,
          setTheme: vi.fn(),
          setFitWidth: vi.fn(),
          resetZoom: vi.fn(),
          openCompanionNote: vi.fn(),
          surfaceMode,
          setSurfaceMode,
          reconstructLayout: layout,
          setReconstructLayout,
          reconstructLangMode: langMode,
          setReconstructLangMode,
          reconstructHasTranslation: true,
        }),
      }),
    });

    const root = orb.getElement();
    // Still strictly 5 fanout tools in PDF context
    expect(root.querySelectorAll("button.pf-orb-tool-btn")).toHaveLength(5);

    orb.openPopover("reader_appearance");
    expect(
      root.querySelector('[data-pf-testid="orb-surface-pdf"]')?.textContent
    ).toContain("原位 PDF");
    expect(
      root.querySelector('[data-pf-testid="orb-surface-reconstruct"]')
        ?.textContent
    ).toContain("重构阅读");
    // PDF controls present in PDF mode
    expect(
      root.querySelector('[data-pf-testid="orb-reader-fit-width"]')
    ).not.toBeNull();

    // Switch to Reconstruct Reader
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-surface-reconstruct"]'
      )!
      .click();
    await Promise.resolve();
    expect(setSurfaceMode).toHaveBeenCalledWith("reconstruct");
    expect(
      root.querySelector('[data-pf-testid="orb-reconstruct-layout-journal"]')
        ?.textContent
    ).toContain("期刊双栏");
    expect(
      root.querySelector('[data-pf-testid="orb-reconstruct-lang-bilingual"]')
        ?.textContent
    ).toContain("双语");

    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-reconstruct-layout-journal"]'
      )!
      .click();
    expect(setReconstructLayout).toHaveBeenCalledWith("journal");

    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="orb-reconstruct-lang-bilingual"]'
      )!
      .click();
    expect(setReconstructLangMode).toHaveBeenCalledWith("bilingual");

    // Switch back to PDF
    root
      .querySelector<HTMLButtonElement>('[data-pf-testid="orb-surface-pdf"]')!
      .click();
    await Promise.resolve();
    expect(setSurfaceMode).toHaveBeenLastCalledWith("pdf");
    expect(
      root.querySelector('[data-pf-testid="orb-reader-fit-width"]')
    ).not.toBeNull();

    orb.destroy();
  });
});

describe("PaperForgePdfView — surface mode & Companion Sidebar jump routing", () => {
  it("toggles between pdf and reconstruct surfaces, routes outline/table/figure jumps, and persists pf:selection highlights", async () => {
    const proto = HTMLElement.prototype as any;
    if (!proto.empty) {
      proto.empty = function () {
        this.textContent = "";
      };
    }
    if (!proto.addClass) {
      proto.addClass = function (...c: string[]) {
        this.classList.add(...c);
      };
    }
    if (!proto.removeClass) {
      proto.removeClass = function (...c: string[]) {
        this.classList.remove(...c);
      };
    }

    const triggerSpy = vi.fn();
    const addAnnotation = vi.fn(async (_key, input) => ({
      ann_id: "ann-new",
      paper_id: "P100",
      page: input.page,
      kind: input.kind,
      color: input.color,
      intent: input.intent,
      exact_text: input.exact_text,
      comment: input.comment,
      tags: [],
      rects: input.rects,
      style: input.style,
      section_path: "Results",
      block_id: input.style?.block_id ?? "",
      figure_id: "",
      crop_asset_rel: "",
      embed_wikilink: "",
      pdf_sha256: "",
      created_at: "",
      updated_at: "",
    }));
    const reconstructRender = vi.fn(async () => ({
      paper_key: "P100",
      source_kind: "jats_xml",
      html: "<!DOCTYPE html><html><body><section id='sec-results'></section><figure id='tbl-2'></figure></body></html>",
      has_translation: true,
      outline: [{ id: "sec-results", title: "Results", level: 1, page: 3 }],
      tables: [
        {
          id: "tbl-2",
          label: "Table 2",
          caption: "Table 2: Cox Regression",
          page: 4,
        },
      ],
      figures: [
        { id: "fig-1", label: "Figure 1", caption: "Figure 1: ROC", page: 5 },
      ],
    }));

    const leaf = {
      app: {
        workspace: { trigger: triggerSpy, on: vi.fn(), offref: vi.fn() },
      },
    } as unknown as import("obsidian").WorkspaceLeaf;

    const view = new PaperForgePdfView(leaf, {
      getClient: () =>
        ({
          reconstructRender,
          addAnnotation,
        }) as unknown as PaperForgeClient,
    });

    const vAny = view as any;
    vAny._state = { paperKey: "P100" };
    vAny._scrollEl = document.createElement("div");
    vAny._sideBySidePaneEl = document.createElement("div");
    vAny._reconstructHostEl = document.createElement("div");
    vAny._reconstructHostEl.classList.add("pf-is-hidden");
    view.contentEl.append(
      vAny._scrollEl,
      vAny._sideBySidePaneEl,
      vAny._reconstructHostEl
    );

    expect(view.getSurfaceMode()).toBe("pdf");
    await view.setSurfaceMode("reconstruct");
    expect(view.getSurfaceMode()).toBe("reconstruct");
    expect(vAny._scrollEl.classList.contains("pf-is-hidden")).toBe(true);
    expect(vAny._reconstructHostEl.classList.contains("pf-is-hidden")).toBe(
      false
    );

    const iframe = vAny._reconstructHostEl.querySelector(
      "iframe.pf-reconstruct-iframe"
    ) as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    const posted: unknown[] = [];
    const fakeWin = {
      postMessage: vi.fn((m: unknown) => posted.push(m)),
    };
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeWin,
      configurable: true,
    });

    // Companion Sidebar Outline / Table / Figure clicks route to scrollToId
    view.focusEvidenceAnchor(
      4,
      [[0.1, 0.2, 0.8, 0.6]],
      "Table 2: Cox Regression"
    );
    view.scrollReconstructTarget({ label: "Results", page: 3 });
    view.scrollReconstructTarget({ id: "fig-1", page: 5 });
    expect(posted).toContainEqual({ type: "pf:scroll-to", id: "tbl-2" });
    expect(posted).toContainEqual({ type: "pf:scroll-to", id: "sec-results" });
    expect(posted).toContainEqual({ type: "pf:scroll-to", id: "fig-1" });

    // Selection inside iframe -> standard PaperForge highlight persisted + Companion notified
    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWin as unknown as MessageEventSource,
        data: {
          type: "pf:selection",
          block_id: "b-42",
          page: 3,
          quote: "Hazard ratio was 1.64.",
          anchor_lang: "en",
        },
      })
    );
    vAny._reconstructHostEl
      .querySelector('[data-pf-testid="reconstruct-hl-yellow"]')
      .click();
    await vi.waitFor(() => {
      expect(addAnnotation).toHaveBeenCalledWith(
        "P100",
        expect.objectContaining({
          page: 3,
          kind: "highlight",
          color: "yellow",
          exact_text: "Hazard ratio was 1.64.",
          style: {
            anchor_kind: "block_text",
            block_id: "b-42",
            anchor_lang: "en",
          },
        })
      );
    });
    expect(triggerSpy).toHaveBeenCalledWith(
      "paperforge:pdf-state",
      expect.objectContaining({ paperKey: "P100", annotationCount: 1 })
    );

    // Switch back to PDF surface restores scroll pane cleanly
    await view.setSurfaceMode("pdf");
    expect(view.getSurfaceMode()).toBe("pdf");
    expect(vAny._scrollEl.classList.contains("pf-is-hidden")).toBe(false);
    expect(vAny._reconstructHostEl.classList.contains("pf-is-hidden")).toBe(
      true
    );
    await view.onClose();
  });

  it("rewrites relative figure asset paths to Obsidian resource URLs without touching remote/data URLs", () => {
    const html =
      '<img src="assets/figures/figure_001.jpg" alt="F1"/><img src="https://example.com/a.png"/><img src="data:image/png;base64,AAA"/>';
    const out = rewriteRelativeAssetsHtml(
      html,
      "D:\\Vault\\.paperforge\\ocr\\KEY1\\.pfocr-bundle",
      "app://local/"
    );
    expect(out).toContain(
      'src="app://local/D:/Vault/.paperforge/ocr/KEY1/.pfocr-bundle/assets/figures/figure_001.jpg"'
    );
    expect(out).toContain('src="https://example.com/a.png"');
    expect(out).toContain('src="data:image/png;base64,AAA"');
  });
});
