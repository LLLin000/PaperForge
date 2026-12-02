import "obsidian-test-mocks/jest-setup";
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import { MockTransport } from "./client/mock-transport";
import { PaperForgeClient } from "../src/client/paperforge-client";
import { PaperForgeStatusView } from "../src/views/dashboard";
import { PaperForgePdfView } from "../src/views/pdf-annotator";
import {
  formatEvidenceCitation,
  normalizeEvidenceHit,
  renderEvidenceList,
} from "../src/views/evidence-list";

beforeAll(() => {
  const win = globalThis.document?.defaultView;
  const proto = win?.HTMLElement?.prototype as unknown as Record<
    string,
    unknown
  >;
  if (!proto) return;
  const polyfill = (key: string, fn: unknown) => {
    if (!(key in proto)) proto[key] = fn;
  };
  polyfill("empty", function (this: HTMLElement) {
    this.innerHTML = "";
  });
  polyfill("addClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.add(...cls);
  });
  polyfill("removeClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.remove(...cls);
  });
  polyfill(
    "toggleClass",
    function (this: HTMLElement, cls: string, force?: boolean) {
      this.classList.toggle(cls, force);
    }
  );
  polyfill("setText", function (this: HTMLElement, text: string) {
    this.textContent = text;
  });
  polyfill(
    "setAttr",
    function (this: HTMLElement, attr: string, value: string) {
      this.setAttribute(attr, value);
      return this;
    }
  );
  polyfill(
    "createDiv",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("div", opts);
    }
  );
  polyfill(
    "createSpan",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("span", opts);
    }
  );
  polyfill(
    "createEl",
    function (this: HTMLElement, tag: string, opts?: Record<string, unknown>) {
      const el = this.ownerDocument.createElement(tag);
      if (opts?.cls) {
        for (const c of String(opts.cls).split(/\s+/).filter(Boolean)) {
          el.classList.add(c);
        }
      }
      if (opts?.text !== undefined) el.textContent = String(opts.text);
      if (opts?.attr && typeof opts.attr === "object") {
        for (const [k, v] of Object.entries(
          opts.attr as Record<string, unknown>
        )) {
          el.setAttribute(k, String(v));
        }
      }
      this.appendChild(el);
      return el;
    }
  );
});

describe("DS-2 Evidence List & Reading Interaction", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("normalizes L3_exact, L2_page, L1_section, L0_unresolved, hold, and legacy hits", () => {
    const l3 = normalizeEvidenceHit({
      zotero_key: "K1",
      unit_id: "K1:u1",
      evidence_type: "body",
      title: "Cartilage PEMF",
      first_author: "Lin",
      year: 2024,
      structure_path: ["3. Results", "3.2 Histology"],
      text: "PEMF 75 Hz improved repair.",
      page_span: [4, 4],
      pdf_anchor: {
        status: "resolved",
        page: 4,
        rects: [[0.1, 0.2, 0.8, 0.3]],
        grounding_tier: "exact",
        anchor_id: "p4:2",
        confidence: 0.95,
      },
      status: {
        structure_status: "resolved",
        asset_status: "not_applicable",
        grounding_status: "exact",
        localization_tier: "L3_exact",
        quality_hints: [],
      },
      score: 0.91,
    });
    expect(l3?.localizationTier).toBe("L3_exact");
    expect(l3?.page).toBe(4);
    expect(l3?.rects).toEqual([[0.1, 0.2, 0.8, 0.3]]);
    expect(l3?.sectionBreadcrumb).toBe("3. Results / 3.2 Histology");

    const holdFig = normalizeEvidenceHit({
      paper_id: "K2",
      unit_id: "K2:obj:figure:p6:9",
      evidence_type: "figure",
      object_label: "figure_002",
      caption_text: "Fig. 2. Unmatched figure.",
      page_span: [6, 6],
      status: {
        structure_status: "sectionless",
        asset_status: "hold",
        grounding_status: "page_fallback",
        localization_tier: "L2_page",
        quality_hints: ["hold"],
      },
    });
    expect(holdFig?.evidenceType).toBe("figure");
    expect(holdFig?.objectLabel).toBe("Fig. 2");
    expect(holdFig?.assetStatus).toBe("hold");
    expect(holdFig?.localizationTier).toBe("L2_page");

    const l1 = normalizeEvidenceHit({
      zotero_key: "K3",
      unit_id: "K3:u2",
      heading: "Discussion",
      text: "Section-only legacy hit.",
    });
    expect(l1?.localizationTier).toBe("L1_section");

    const l0 = normalizeEvidenceHit({
      zotero_key: "K4",
      unit_id: "K4:u3",
      text: "Unresolved minimal hit.",
    });
    expect(l0?.localizationTier).toBe("L0_unresolved");
  });

  it("formats Zotero-style Markdown evidence citations cleanly", () => {
    const hit = normalizeEvidenceHit({
      zotero_key: "K1",
      title: "PEMF Study",
      first_author: "Lin",
      year: 2024,
      evidence_type: "figure",
      object_label: "figure_001",
      caption_text: "Figure 1. Representative safranin-O staining.",
      pdf_anchor: { page: 5, rects: [[0.1, 0.2, 0.8, 0.6]] },
    })!;
    const cite = formatEvidenceCitation(hit, "Literature/Ortho/Lin2024.md");
    expect(cite).toBe(
      '> "Figure 1. Representative safranin-O staining." — [[Literature/Ortho/Lin2024|Lin 2024 · Fig. 1 · p.5]]'
    );
  });

  it("renders filter pills, hold badges, expand toggle, and routes L3 vs L1 clicks properly", () => {
    const host = document.createElement("div");
    const onJumpToPdf = vi.fn();
    const onOpenNote = vi.fn();
    const onOpenSplit = vi.fn();
    const onCopyCitation = vi.fn();
    const onFilterChange = vi.fn();
    const onScopeChange = vi.fn();
    const onLoadMore = vi.fn();

    const longBody = "A".repeat(260) + " tail-marker";
    renderEvidenceList(host, {
      results: [
        {
          zotero_key: "K1",
          unit_id: "K1:u1",
          evidence_type: "body",
          title: "Body Evidence",
          structure_path: ["Methods"],
          text: longBody,
          page_span: [3, 3],
          pdf_anchor: { page: 3, rects: [[0.1, 0.2, 0.5, 0.3]] },
          status: {
            localization_tier: "L3_exact",
            asset_status: "not_applicable",
          },
        },
        {
          zotero_key: "K2",
          unit_id: "K2:obj:figure:p7:4",
          evidence_type: "figure",
          title: "Held Figure",
          object_label: "Figure 3",
          caption_text: "Fig. 3 caption",
          status: { localization_tier: "L1_section", asset_status: "hold" },
          structure_path: ["Results"],
        },
      ],
      query: "@ tail",
      activeIndex: -1,
      filter: "all",
      scopePaperKey: "K1",
      scopePaperOnly: false,
      hasMore: true,
      loadingMore: false,
      resolveNotePath: (h) => `Notes/${h.paperKey}.md`,
      onJumpToPdf,
      onOpenNote,
      onOpenSplit,
      onCopyCitation,
      onFilterChange,
      onScopeChange,
      onLoadMore,
    });

    const cards = host.querySelectorAll('[data-pf-testid="evidence-card"]');
    expect(cards).toHaveLength(2);
    expect(
      host.querySelectorAll('[data-pf-testid="ev-hold-badge"]')
    ).toHaveLength(1);
    expect(
      host.querySelector('[data-pf-testid="ev-filter-bar"]')
    ).not.toBeNull();

    // Expand long excerpt without triggering card click
    const expandBtn = host.querySelector(
      '[data-pf-testid="ev-expand-btn"]'
    ) as HTMLButtonElement;
    expect(expandBtn).not.toBeNull();
    expandBtn.click();
    expect(onJumpToPdf).not.toHaveBeenCalled();
    expect(
      host.querySelector('[data-pf-testid="ev-excerpt"]')?.textContent
    ).toContain("tail-marker");

    // Primary click on L3 hit jumps to PDF
    (cards[0] as HTMLElement).click();
    expect(onJumpToPdf).toHaveBeenCalledTimes(1);

    // Primary click on L1 hit (no page) falls back to Note
    (cards[1] as HTMLElement).click();
    expect(onOpenNote).toHaveBeenCalledTimes(1);

    // Split, copy cite, filter, scope, load more
    (
      cards[0].querySelector(
        '[data-pf-testid="ev-open-split"]'
      ) as HTMLButtonElement
    ).click();
    expect(onOpenSplit).toHaveBeenCalledTimes(1);
    (
      cards[0].querySelector(
        '[data-pf-testid="ev-copy-cite"]'
      ) as HTMLButtonElement
    ).click();
    expect(onCopyCitation).toHaveBeenCalledTimes(1);
    (
      host.querySelector(
        '[data-pf-testid="ev-filter-object"]'
      ) as HTMLButtonElement
    ).click();
    expect(onFilterChange).toHaveBeenCalledWith("object");
    (
      host.querySelector(
        '[data-pf-testid="ev-scope-paper"]'
      ) as HTMLButtonElement
    ).click();
    expect(onScopeChange).toHaveBeenCalledWith(true);
    (
      host.querySelector('[data-pf-testid="ev-load-more"]') as HTMLButtonElement
    ).click();
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("paints transient L3 focus boxes in PaperForgePdfView and cleans up on timer", () => {
    vi.useFakeTimers();
    const view = new PaperForgePdfView({} as never, {
      getClient: () => ({}) as never,
    }) as unknown as {
      _pageEls: Map<number, HTMLElement>;
      _scrollEl: HTMLElement;
      focusEvidenceAnchor: (p: number, r?: number[][], l?: string) => void;
      _renderPageOverlays: (p: number, el: HTMLElement) => void;
    };

    const pageEl = document.createElement("div");
    pageEl.createDiv({ cls: "pf-pdf-overlay-layer" });
    view._pageEls.set(4, pageEl);
    view._scrollEl = document.createElement("div");

    view.focusEvidenceAnchor(4, [[0.15, 0.25, 0.85, 0.45]], "Fig. 2");
    const layer = pageEl.querySelector(
      '[data-pf-testid="pdf-evidence-focus-layer"]'
    );
    expect(layer).not.toBeNull();
    const box = layer?.querySelector(
      '[data-pf-testid="pdf-evidence-focus-box"]'
    ) as HTMLElement;
    expect(box.style.left).toBe("15%");
    expect(box.style.top).toBe("25%");
    expect(box.style.width).toBe("70%");
    expect(box.style.height).toBe("20%");

    // Annotation overlay re-render must NOT wipe out the sibling focus layer
    view._renderPageOverlays(4, pageEl);
    expect(
      pageEl.querySelector('[data-pf-testid="pdf-evidence-focus-layer"]')
    ).not.toBeNull();

    vi.advanceTimersByTime(2800);
    expect(layer?.classList.contains("is-fading")).toBe(true);
    vi.advanceTimersByTime(600);
    expect(
      pageEl.querySelector('[data-pf-testid="pdf-evidence-focus-layer"]')
    ).toBeNull();
  });

  it("wires PaperForgeStatusView deep retrieve + Load more pagination + PDF L3 jump", async () => {
    const transport = new MockTransport();
    const openPaperPdf = vi.fn().mockResolvedValue(undefined);
    const client = new PaperForgeClient({ transport });
    const host = document.createElement("div");
    const view = new PaperForgeStatusView({} as never) as unknown as {
      app: unknown;
      _getClient: () => PaperForgeClient;
      _searchInput: HTMLInputElement;
      _searchResultsEl: HTMLElement;
      _searchQuery: string;
      _searchMode: "M" | "@";
      _searchResults: unknown[] | null;
      executeSearch: (forceDeep?: boolean) => Promise<void>;
      loadMoreSearchResults: () => Promise<void>;
    };
    view.app = {
      plugins: { plugins: { paperforge: { openPaperPdf } } },
      workspace: { openLinkText: vi.fn() },
      metadataCache: { getFirstLinkpathDest: vi.fn() },
    };
    view._getClient = () => client;
    view._searchInput = document.createElement("input");
    view._searchResultsEl = host;

    transport.executeHandler = (argv: string[]) => {
      if (argv.includes("--offset")) {
        return JSON.stringify({
          ok: true,
          data: {
            matches: [
              {
                zotero_key: "P6",
                unit_id: "P6:u1",
                evidence_type: "body",
                title: "Page 2 Hit",
                text: "Second page hit",
                pdf_anchor: { page: 2, rects: [[0.2, 0.2, 0.7, 0.3]] },
                status: {
                  localization_tier: "L3_exact",
                  asset_status: "not_applicable",
                },
              },
            ],
          },
        });
      }
      return JSON.stringify({
        ok: true,
        data: {
          matches: Array.from({ length: 5 }, (_, idx) => ({
            zotero_key: `P${idx + 1}`,
            unit_id: `P${idx + 1}:u1`,
            evidence_type: "body",
            title: `Paper ${idx + 1}`,
            text: `Evidence snippet ${idx + 1}`,
            pdf_anchor: { page: idx + 1, rects: [[0.1, 0.1, 0.8, 0.2]] },
            status: {
              localization_tier: "L3_exact",
              asset_status: "not_applicable",
            },
          })),
        },
      });
    };

    view._searchInput.value = "@ cartilage repair";
    await view.executeSearch();

    // Preserves default argv without --offset
    expect(transport.calls[0].argv).toEqual([
      "retrieve",
      "cartilage repair",
      "--limit",
      "5",
      "--deep",
      "--json",
    ]);

    const firstCard = host.querySelector(
      '[data-pf-testid="evidence-card"]'
    ) as HTMLElement;
    firstCard.click();
    expect(openPaperPdf).toHaveBeenCalledWith("P1", {
      page: 1,
      focusRects: [[0.1, 0.1, 0.8, 0.2]],
      focusLabel: "p.1",
    });

    const loadMoreBtn = host.querySelector(
      '[data-pf-testid="ev-load-more"]'
    ) as HTMLButtonElement;
    expect(loadMoreBtn).not.toBeNull();
    loadMoreBtn.click();
    await vi.waitFor(() => {
      expect(view._searchResults).toHaveLength(6);
    });
    expect(transport.calls[1].argv).toEqual([
      "retrieve",
      "cartilage repair",
      "--limit",
      "10",
      "--offset",
      "5",
      "--deep",
      "--json",
    ]);
  });
});
