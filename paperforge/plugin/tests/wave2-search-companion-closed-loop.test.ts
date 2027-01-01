// @vitest-environment jsdom
import "obsidian-test-mocks/jest-setup";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceLeaf } from "obsidian";
import { Notice } from "obsidian";
import type {
  BasePaperRowDto,
  PaperMemoryCardDto,
  RelatedPapersResponseDto,
} from "../src/client/paperforge-client";
import type { PaperForgeClient } from "../src/client";
import {
  evidenceCollectKey,
  normalizeEvidenceHit,
  renderEvidenceList,
} from "../src/views/evidence-list";
import { DeepSearchSessionStore } from "../src/views/deep-search-session";
import {
  CITATION_EMPTY_KEY,
  CITATION_ERROR_KEY,
  CITATION_LOADING_KEY,
  PaperForgeCitationSuggest,
} from "../src/views/citation-suggest";
import {
  PaperForgeQuickSwitcherModal,
  isErrorSuggestion,
  scorePaperQuickMatch,
} from "../src/views/quick-switcher";
import { renderRelatedPapersPanel } from "../src/views/related-papers";
import { PaperForgeFloatingOrb } from "../src/views/floating-orb";
import {
  MemoryFacetHistoryModal,
  PaperForgeStatusView,
} from "../src/views/dashboard";
import { LAYER_PRIORITY } from "../src/uikit/layer-stack";

beforeAll(() => {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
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
});

beforeEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function makePaperRow(
  over: Partial<BasePaperRowDto> & { zotero_key: string }
): BasePaperRowDto {
  return {
    title: "Default Paper",
    first_author: "Smith",
    year: "2023",
    journal: "Nature",
    impact_factor: "50",
    domain: "bio",
    has_pdf: true,
    do_ocr: true,
    analyze: true,
    ocr_status: "done",
    deep_reading_status: "",
    main_note_path: "Papers/Default.md",
    user_ann_count: 0,
    agent_ann_count: 0,
    memory_facet_count: 0,
    memory_updated_at: "",
    needs_diagnostic: false,
    ...over,
  };
}

describe("Wave 2 — Domain 006: Search, Evidence, Compare Basket", () => {
  it("normalizes doc_id, top-level page, and metadata.* fields (GAP-SEARCH-13)", () => {
    const hit = normalizeEvidenceHit({
      doc_id: "DOC123",
      page: 7,
      text: "Pulsed electromagnetic fields promote osteogenesis.",
      metadata: {
        title: "PEMF Osteogenesis",
        first_author: "Balint",
        year: 2013,
        journal: "Bioelectromagnetics",
        section_title: "Results",
      },
    });
    expect(hit).not.toBeNull();
    expect(hit?.paperKey).toBe("DOC123");
    expect(hit?.page).toBe(7);
    expect(hit?.title).toBe("PEMF Osteogenesis");
    expect(hit?.firstAuthor).toBe("Balint");
    expect(hit?.year).toBe("2013");
    expect(hit?.localizationTier).toBe("L2_page");
  });

  it("removes compare-basket items without unitId using unified evidenceCollectKey (GAP-SEARCH-12)", () => {
    const session = new DeepSearchSessionStore();
    const hit = normalizeEvidenceHit({
      doc_id: "KEY_NO_UNIT",
      page: 3,
      text: "Sample excerpt without unit id for basket removal test.",
    })!;
    expect(hit.unitId).toBe("");
    const key = evidenceCollectKey(hit);
    expect(session.toggleCollect(hit, "excerpt")).toBe(true);
    expect(session.collected.size).toBe(1);
    expect(session.getCollectedIds().has(key)).toBe(true);

    // Check rendered evidence list recognizes collected state
    const host = document.createElement("div");
    renderEvidenceList(host, {
      results: [hit.raw],
      query: "excerpt",
      activeIndex: -1,
      filter: "all",
      scopePaperKey: null,
      scopePaperOnly: false,
      hasMore: false,
      loadingMore: false,
      collectedUnitIds: session.getCollectedIds(),
      resolveNotePath: () => null,
      onJumpToPdf: vi.fn(),
      onOpenNote: vi.fn(),
      onCopyCitation: vi.fn(),
      onToggleCollect: vi.fn(),
      onFilterChange: vi.fn(),
    });
    expect(host.querySelector(".is-collected")).not.toBeNull();

    // Remove by hit or key — must never get stuck
    session.removeCollected(hit);
    expect(session.collected.size).toBe(0);
  });

  it("shows pagination error and Retry button on loadMoreError (GAP-SEARCH-12)", () => {
    const host = document.createElement("div");
    const onLoadMore = vi.fn();
    renderEvidenceList(host, {
      results: [{ zotero_key: "K1", unit_id: "U1", text: "Hit 1", page: 1 }],
      query: "Hit",
      activeIndex: -1,
      filter: "all",
      scopePaperKey: null,
      scopePaperOnly: false,
      hasMore: true,
      loadingMore: false,
      loadMoreError: "Network timeout",
      resolveNotePath: () => null,
      onJumpToPdf: vi.fn(),
      onOpenNote: vi.fn(),
      onCopyCitation: vi.fn(),
      onFilterChange: vi.fn(),
      onLoadMore,
    });
    expect(
      host.querySelector('[data-pf-testid="ev-load-more-error"]')?.textContent
    ).toContain("Network timeout");
    const btn = host.querySelector(
      '[data-pf-testid="ev-load-more"]'
    ) as HTMLButtonElement;
    expect(btn).not.toBeNull();
    btn.click();
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });
});

describe("Wave 2 — Domain 006: Citation Suggest (GAP-SEARCH-10)", () => {
  it("supports multi-token queries like 'Balint 2013'", async () => {
    const suggest = new PaperForgeCitationSuggest({} as any, {
      getBaseSnapshotCache: () => ({
        vault_state_seq: 1,
        rows: {
          K1: makePaperRow({
            zotero_key: "K1",
            citation_key: "Balint2013",
            first_author: "Balint",
            year: "2013",
            title: "Electrical stimulation of bone",
          }),
          K2: makePaperRow({
            zotero_key: "K2",
            citation_key: "Smith2020",
            first_author: "Smith",
            year: "2020",
            title: "Cartilage repair",
          }),
        },
      }),
    });
    const hits = await suggest.getSuggestions({ query: "Balint 2013" } as any);
    expect(hits.map((h) => h.zotero_key)).toEqual(["K1"]);
  });

  it("renders empty hint row instead of vanishing and resets IME on compositioncancel", async () => {
    const suggest = new PaperForgeCitationSuggest({} as any, {
      getBaseSnapshotCache: () => ({
        vault_state_seq: 1,
        rows: {
          K1: makePaperRow({ zotero_key: "K1", title: "Alpha Study" }),
        },
      }),
      registerDomEvent: (el, type, cb) => {
        el.addEventListener(type, cb);
      },
    });
    const noMatch = await suggest.getSuggestions({
      query: "nonexistentxyz",
    } as any);
    expect(noMatch).toHaveLength(1);
    expect(noMatch[0].zotero_key).toBe(CITATION_EMPTY_KEY);

    // IME compositioncancel releases _composing
    document.dispatchEvent(new Event("compositionstart"));
    expect((suggest as any)._composing).toBe(true);
    document.dispatchEvent(new Event("compositioncancel"));
    expect((suggest as any)._composing).toBe(false);
  });

  it("retries snapshot refresh when CITATION_ERROR_KEY is selected", async () => {
    const refreshSpy = vi.fn().mockResolvedValue(undefined);
    const suggest = new PaperForgeCitationSuggest({} as any, {
      getBaseSnapshotCache: () => null,
      refreshBaseSnapshot: refreshSpy,
    });
    refreshSpy.mockClear();
    const errRow = {
      ...makePaperRow({ zotero_key: CITATION_ERROR_KEY }),
      title: "Library unavailable",
    };
    (suggest as any).context = {
      editor: {},
      start: { line: 0, ch: 0 },
      end: { line: 0, ch: 2 },
      query: "",
    };
    const closeSpy = vi.fn();
    (suggest as any).close = closeSpy;
    suggest.selectSuggestion(errRow);
    await Promise.resolve();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it("clears loading timeout and auto-retriggers after >500ms cold start", async () => {
    vi.useFakeTimers();
    let resolveRefresh!: () => void;
    const refreshPromise = new Promise<void>((r) => {
      resolveRefresh = r;
    });
    const suggest = new PaperForgeCitationSuggest({} as any, {
      getBaseSnapshotCache: () => null,
      refreshBaseSnapshot: () => refreshPromise,
    });
    const triggerSpy = vi.fn();
    (suggest as any).context = {
      editor: {},
      file: null,
      start: { line: 0, ch: 0 },
      end: { line: 0, ch: 2 },
      query: "",
    };
    (suggest as any).updateSuggestions = triggerSpy;

    const p = suggest.getSuggestions({ query: "" } as any);
    await vi.advanceTimersByTimeAsync(520);
    const res = await p;
    expect(res[0].zotero_key).toBe(CITATION_LOADING_KEY);

    resolveRefresh();
    await Promise.resolve();
    await Promise.resolve();
    expect(triggerSpy).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe("Wave 2 — Domain 006: Quick Switcher (GAP-SEARCH-11)", () => {
  it("matches abstract text in scorePaperQuickMatch", () => {
    const row = {
      ...makePaperRow({ zotero_key: "ABS1", title: "Generic Title" }),
      abstract: "We investigate chondrocyte mechanotransduction pathways.",
    } as BasePaperRowDto;
    expect(scorePaperQuickMatch(row, "mechanotransduction")).toBeGreaterThan(0);
  });

  it("renders error item on cold-start failure and guards onClose()", async () => {
    let rejectLoad!: (e: Error) => void;
    const pending = new Promise<null>((_, rej) => {
      rejectLoad = rej;
    });
    const modal = new PaperForgeQuickSwitcherModal({} as any, {
      getBaseSnapshotCache: () => null,
      refreshBaseSnapshot: () => pending,
      openPaperPdf: vi.fn(),
      openPaperSplitReading: vi.fn(),
    });
    const input = document.createElement("input");
    (modal as any).inputEl = input;
    const dispatchSpy = vi.spyOn(input, "dispatchEvent");
    modal.onOpen();
    modal.onClose();
    rejectLoad(new Error("Daemon offline"));
    await new Promise((r) => setTimeout(r, 10));
    expect(dispatchSpy).not.toHaveBeenCalled();

    const suggestions = modal.getSuggestions("");
    expect(suggestions).toHaveLength(1);
    expect(isErrorSuggestion(suggestions[0])).toBe(true);
  });

  it("honors pdf_file_missing on Ctrl+Enter and copies [@citekey] on Shift+Enter", async () => {
    const openPdf = vi.fn(async () => undefined);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const modal = new PaperForgeQuickSwitcherModal({} as any, {
      getBaseSnapshotCache: () => ({ vault_state_seq: 1, rows: {} }),
      refreshBaseSnapshot: vi.fn(async () => null),
      openPaperPdf: openPdf,
      openPaperSplitReading: vi.fn(),
    });
    const missingPdfRow = {
      ...makePaperRow({
        zotero_key: "MISS1",
        citation_key: "Miss2024",
        has_pdf: true,
        main_note_path: "",
      }),
      pdf_file_missing: true,
    } as BasePaperRowDto;

    modal.onChooseSuggestion(missingPdfRow, {
      ctrlKey: true,
    } as KeyboardEvent);
    expect(openPdf).not.toHaveBeenCalled();

    modal.onChooseSuggestion(missingPdfRow, {
      shiftKey: true,
    } as KeyboardEvent);
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("[@Miss2024]");
  });
});

describe("Wave 2 — Domain 006: Related Papers (GAP-SEARCH-05/14/15)", () => {
  it("shows overflow indicator >8 spokes, resolves page_span bridges, sets type=button, and preserves SVG focus", () => {
    const related = Array.from({ length: 10 }, (_, idx) => ({
      zotero_key: `R${idx}`,
      citation_key: `Ref${idx}`,
      title: `Related Paper ${idx}`,
      year: 2015 + idx,
      score: 0.9 - idx * 0.05,
      primary_type: "semantic",
      relation_types: ["semantic"],
      signals: {},
      bridge_evidence:
        idx === 0
          ? [
              {
                unit_id: "U_BR",
                paper_id: "R0",
                text: "Bridge excerpt",
                page_span: [4],
                pdf_anchor: null,
                bridge_role: "background",
                status: { localization_tier: "L2_page" },
              } as any,
            ]
          : [],
    }));
    const data = {
      center: { zotero_key: "C0", title: "Center", year: 2024 },
      related,
      graph: { nodes: [], edges: [] },
      summary: { mode: "hybrid_centroid", degraded: false },
    } as unknown as RelatedPapersResponseDto;

    const host = document.createElement("div");
    document.body.appendChild(host);
    renderRelatedPapersPanel(host, {
      data,
      loading: false,
      error: null,
      selectedKey: "R0",
      onSelectPaper: vi.fn(),
      onOpenRelatedNote: vi.fn(),
      onJumpToBridgeEvidence: vi.fn(),
      onOpenBridgeSplit: vi.fn(),
    });

    expect(
      host.querySelector('[data-pf-testid="rel-graph-overflow"]')?.textContent
    ).toContain("8");
    expect(host.querySelectorAll(".pf-rel-node-spoke")).toHaveLength(8);
    expect(host.textContent).toContain("p.4");
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    for (const btn of buttons) {
      expect(btn.getAttribute("type")).toBe("button");
    }

    // Preserve SVG spoke focus across re-render
    const firstSpoke = host.querySelector(
      '.pf-rel-node-spoke[data-key="R0"]'
    ) as unknown as HTMLElement & { focus: () => void };
    if (typeof firstSpoke.focus === "function") {
      firstSpoke.focus();
      renderRelatedPapersPanel(host, {
        data,
        loading: false,
        error: null,
        selectedKey: "R1",
        onSelectPaper: vi.fn(),
        onOpenRelatedNote: vi.fn(),
        onJumpToBridgeEvidence: vi.fn(),
        onOpenBridgeSplit: vi.fn(),
      });
      expect(document.activeElement?.getAttribute("data-key")).toBe("R0");
    }
  });
});

describe("Wave 2 — Domain 006: Floating Orb Spotlight & Citation (GAP-SEARCH-08/09)", () => {
  it("keeps exact local matches visible with async hits, shows fallback indicator, and surfaces structured errors", async () => {
    const searchMock = vi.fn().mockResolvedValue({
      query: "PEMF",
      mode: "fts_fallback",
      mode_effective: "fts_fallback",
      fallback: true,
      hits: [
        {
          doc_id: "CHUNK1",
          unit_id: "U1",
          page: 2,
          text: "async chunk text",
          metadata: { title: "Async Chunk Paper" },
        },
      ],
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const orb = new PaperForgeFloatingOrb({
      container: host,
      lang: "en",
      getClient: () =>
        ({ nativeEmbedSearch: searchMock }) as unknown as PaperForgeClient,
      getSearchItems: () => [
        { key: "LOC1", title: "PEMF Exact Title Match", year: "2024" },
      ],
    });
    orb.openMorphSearch("PEMF");
    await new Promise((r) => setTimeout(r, 20));
    expect(host.textContent).toContain("PEMF Exact Title Match");
    expect(host.textContent).toContain("Async Chunk Paper");
    expect(
      host.querySelector('[data-pf-testid="floating-orb-morph-fallback"]')
    ).not.toBeNull();

    // Structured ok: false error in deep mode surfaces Retry
    searchMock.mockResolvedValueOnce({
      ok: false,
      error_code: "BACKEND_UNAVAILABLE",
      error_message: "embed offline",
      hits: [],
    });
    orb.openMorphSearch("@osteogenesis");
    await new Promise((r) => setTimeout(r, 20));
    expect(
      host.querySelector('[data-pf-testid="floating-orb-morph-error"]')
    ).not.toBeNull();
    expect(
      host.querySelector('[data-pf-testid="floating-orb-morph-retry"]')
    ).not.toBeNull();
    orb.destroy();
  });

  it("guards citation input with IME and keeps popover open when insertCitation returns false", async () => {
    const searchCitations = vi
      .fn()
      .mockResolvedValue([
        { key: "C1", title: "Cite Target", citekey: "Cite2024" },
      ]);
    const insertCitation = vi.fn().mockResolvedValue(false);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const orb = new PaperForgeFloatingOrb({
      container: host,
      lang: "en",
      getToolboxBridge: () => ({ searchCitations, insertCitation }),
    });
    (orb as any)._popoverEl = document.createElement("div");
    host.appendChild((orb as any)._popoverEl);
    (orb as any)._renderInsertCitePopover();
    await new Promise((r) => setTimeout(r, 20));
    const input = host.querySelector(
      '[data-pf-testid="orb-cite-search-input"]'
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    // IME composing ignores input search triggers
    searchCitations.mockClear();
    input.dispatchEvent(new Event("compositionstart"));
    input.value = "pin";
    input.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 80));
    expect(searchCitations).not.toHaveBeenCalled();
    input.dispatchEvent(new Event("compositioncancel"));

    const item = host.querySelector(
      '[data-pf-testid="orb-cite-item-C1"]'
    ) as HTMLButtonElement;
    item.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(insertCitation).toHaveBeenCalledTimes(1);
    expect(
      host.querySelector('[data-pf-testid="orb-cite-error"]')
    ).not.toBeNull();
    orb.destroy();
  });
});

describe("Wave 2 — Domain 006 & 007: Dashboard Search, Memory Draft, Versions & Modal A11y", () => {
  it("queries hybrid search with deep:false, avoids false runtime-unsupported, and keeps Retry on pagination error", async () => {
    const view = new PaperForgeStatusView({} as WorkspaceLeaf);
    const mockApp = {
      vault: { getAbstractFileByPath: () => null },
      workspace: { getActiveFile: () => null, on: vi.fn(), offref: vi.fn() },
      plugins: { plugins: { paperforge: {} } },
    };
    (view as any).app = mockApp;
    let callIdx = 0;
    const retrieveSpy = vi.fn(async () => {
      callIdx++;
      if (callIdx === 1) {
        return Array.from({ length: 5 }, (_, i) => ({
          zotero_key: `P${i}`,
          unit_id: `U${i}`,
          text: `Snippet ${i}`,
          page: 1,
        }));
      }
      if (callIdx === 2) {
        throw new Error("Pagination timeout");
      }
      return [];
    });
    const clientMock = {
      retrieve: retrieveSpy,
      search: vi.fn(),
      getLastRetrievalMeta: () => ({
        runtimeVersion: "rust-native",
        crosslingualRetrieval: false,
        degraded: true,
        degradedReason: "fts_fallback",
      }),
      readingRecords: vi.fn(async () => ({
        matches: [
          {
            id: "REC_RAW_ID",
            paper_id: "RAW_KEY_999",
            record_status: "active",
            excerpt: "Note excerpt",
            usage: "background",
            provenance: { status: "verified" },
          },
        ],
      })),
    };
    (view as any)._getClient = () => clientMock;
    const host = document.createElement("div");
    view.renderSearchSection(host);
    view._searchInput!.value = "@PEMF";
    await view.executeSearch(false);

    expect(retrieveSpy).toHaveBeenCalledWith(
      "PEMF",
      expect.objectContaining({ deep: false, signal: expect.any(AbortSignal) })
    );
    expect(
      host.querySelector('[data-pf-testid="dash-search-fts-fallback"]')
    ).not.toBeNull();
    expect(host.textContent).not.toContain("REC_RAW_ID");
    expect(host.textContent).not.toContain("RAW_KEY_999");

    // Pagination error keeps Load More visible as Retry
    await view.loadMoreSearchResults();
    expect(view._searchHasMore).toBe(true);
    expect(view._searchLoadMoreError).toBeTruthy();
    expect(
      host.querySelector('[data-pf-testid="ev-load-more-error"]')
    ).not.toBeNull();

    // Genuine 0-hit on rust-native must NOT become runtime-unsupported
    view._searchInput!.value = "@nomatchesatall";
    await view.executeSearch(false);
    expect(view._searchState).not.toBe("runtime-unsupported");
  });

  it("opens Arrow-selected visible card on Enter instead of re-running search (GAP-SEARCH-13b)", async () => {
    const view = new PaperForgeStatusView({} as WorkspaceLeaf);
    (view as any).app = {
      vault: { getAbstractFileByPath: () => null },
      workspace: { getActiveFile: () => null, on: vi.fn(), offref: vi.fn() },
      plugins: { plugins: { paperforge: {} } },
    };
    const host = document.createElement("div");
    view.renderSearchSection(host);
    const execSpy = vi.spyOn(view, "executeSearch").mockResolvedValue();
    (view as any)._searchState = "results";
    const card0 = document.createElement("div");
    card0.className = "paperforge-search-result-card";
    const clickSpy = vi.fn();
    card0.addEventListener("click", clickSpy);
    view._searchResultsEl!.appendChild(card0);

    view._searchInput!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
    );
    expect(view._searchActiveIndex).toBe(0);
    view._searchInput!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("preserves unsaved Living Memory inline draft during background state refresh (GAP-ANNO-09)", async () => {
    const view = new PaperForgeStatusView({} as WorkspaceLeaf);
    (view as any)._currentPaperKey = "PK1";
    const updatedCard: PaperMemoryCardDto = {
      paper_key: "PK1",
      facets: [
        {
          facet: "overview",
          label: "Overview",
          content: "External update",
          revision: 2,
        },
      ],
    };
    (view as any)._getClient = () => ({
      getMemoryCard: vi.fn().mockResolvedValue(updatedCard),
    });
    const body = document.createElement("div");
    const editor = document.createElement("textarea");
    editor.className = "pf-living-memory-editor";
    editor.value = "My unsaved draft";
    body.appendChild(editor);

    await (view as any)._loadLivingMemoryInto(body, "PK1");
    expect(body.querySelector(".pf-living-memory-editor")).toBe(editor);
    expect(editor.value).toBe("My unsaved draft");
    expect(
      body.querySelector('[data-pf-testid="memory-external-update"]')
    ).not.toBeNull();
  });

  it("registers MemoryFacetHistoryModal with LayerStack priority 50 and cleans up onClose (GAP-ANNO-15a)", () => {
    const register = vi.fn();
    const unregister = vi.fn();
    const modal = new MemoryFacetHistoryModal(
      {
        plugins: {
          plugins: {
            paperforge: { layerStack: { register, unregister } },
          },
        },
      } as any,
      "PK1",
      "overview",
      "Overview",
      { getMemoryCardHistory: vi.fn().mockResolvedValue([]) },
      vi.fn()
    );
    modal.onOpen();
    expect(register).toHaveBeenCalledWith(
      expect.stringContaining("memory-facet-history:"),
      expect.any(Function),
      expect.objectContaining({
        priority: LAYER_PRIORITY.modal,
        element: expect.anything(),
      })
    );
    modal.onClose();
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(Notice).toBeDefined();
  });
});
