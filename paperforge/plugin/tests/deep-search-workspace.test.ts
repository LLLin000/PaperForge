// @vitest-environment jsdom
import "obsidian-test-mocks/jest-setup";
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import type { App, WorkspaceLeaf } from "obsidian";
import {
  buildMatchedExcerptWindow,
  formatCollectedComparisonMarkdown,
  normalizeEvidenceHit,
  renderEvidenceList,
} from "../src/views/evidence-list";
import { DeepSearchSessionStore } from "../src/views/deep-search-session";
import {
  OcrPaperDiagnosticModal,
  resolveOcrDiagnosticAction,
} from "../src/views/ocr-diagnostic-modal";
import { renderRelatedPapersPanel } from "../src/views/related-papers";
import { PaperForgeStatusView } from "../src/views/dashboard";
import PaperForgePlugin from "../src/main";
import type { PaperForgeClient } from "../src/client/paperforge-client";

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
    function (this: HTMLElement, name: string, value: string | null) {
      if (value === null) this.removeAttribute(name);
      else this.setAttribute(name, value);
    }
  );
  polyfill(
    "createEl",
    function (
      this: HTMLElement,
      tag: string,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = document.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) {
          el.setAttribute(k, v);
        }
      }
      this.appendChild(el);
      return el;
    }
  );
  polyfill(
    "createDiv",
    function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (this as unknown as { createEl: Function }).createEl("div", opts);
    }
  );
  polyfill(
    "createSpan",
    function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (this as unknown as { createEl: Function }).createEl("span", opts);
    }
  );
});

describe("Deep Search Research Workspace & Evidence-First UX", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("centers matched excerpt window around char-900 query keyword", () => {
    const prefix = "A".repeat(880);
    const hitText = `${prefix} Cells were stimulated at 75 Hz and 1.5 mT for 6 h daily. ${"B".repeat(200)}`;
    const win = buildMatchedExcerptWindow(hitText, "75 Hz", 180);
    expect(win.truncated).toBe(true);
    expect(win.snippet).toContain("75 Hz");
    expect(win.snippet.startsWith("…")).toBe(true);
    expect(win.snippet.endsWith("...")).toBe(true);
    expect(win.snippet.length).toBeLessThanOrEqual(210);
  });

  it("renders Evidence-first card order and keeps Load more visible on filtered-empty page", () => {
    const container = document.createElement("div");
    const onFilterChange = vi.fn();
    const onLoadMore = vi.fn();

    renderEvidenceList(container, {
      results: [
        {
          unit_id: "u1",
          zotero_key: "K1",
          title: "PEMF Cartilage Regeneration Study",
          authors: "Smith et al.",
          year: 2024,
          journal: "J Orthop Res",
          evidence_type: "body",
          section_path: "Methods > Electrical stimulation",
          page: 6,
          score: 0.912,
          channels: ["dense", "bm25"],
          text: "Cells were exposed to 75 Hz PEMF.",
        },
      ],
      query: "75 Hz",
      activeIndex: -1,
      filter: "all",
      alwaysShowFilter: true,
      hasMore: true,
      resolveNotePath: () => null,
      onJumpToPdf: vi.fn(),
      onOpenNote: vi.fn(),
      onExploreRelated: vi.fn(),
      onCopyCitation: vi.fn(),
      onFilterChange,
      onLoadMore,
    });

    const card = container.querySelector(
      '[data-pf-testid="evidence-card"]'
    ) as HTMLElement;
    expect(card).toBeTruthy();
    const children = Array.from(card.children).map((el) => el.className);
    expect(children[0]).toContain("pf-ev-card-eyebrow");
    expect(children[1]).toContain("pf-ev-excerpt");
    expect(children[2]).toContain("pf-ev-card-attribution");
    expect(children[3]).toContain("pf-ev-actions");

    const eyebrow = card.querySelector(".pf-ev-card-eyebrow") as HTMLElement;
    expect(eyebrow.getAttribute("title")).toContain("0.912");

    // Filtered-empty page still preserves Load more button
    const emptyContainer = document.createElement("div");
    renderEvidenceList(emptyContainer, {
      results: [
        {
          unit_id: "u1",
          zotero_key: "K1",
          title: "Body-only hit",
          evidence_type: "body",
          text: "Body text only",
        },
      ],
      query: "histology",
      activeIndex: -1,
      filter: "object",
      alwaysShowFilter: true,
      hasMore: true,
      resolveNotePath: () => null,
      onJumpToPdf: vi.fn(),
      onOpenNote: vi.fn(),
      onExploreRelated: vi.fn(),
      onCopyCitation: vi.fn(),
      onFilterChange,
      onLoadMore,
    });
    expect(
      emptyContainer.querySelector(".paperforge-search-empty")
    ).toBeTruthy();
    const loadMoreBtn = emptyContainer.querySelector(
      '[data-pf-testid="ev-load-more"]'
    ) as HTMLButtonElement;
    expect(loadMoreBtn).toBeTruthy();
    loadMoreBtn.click();
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("dispatches whole-library evidenceType on filter click and persists session across remount", async () => {
    const retrieveSpy = vi.fn().mockResolvedValue([
      {
        unit_id: "u-obj-1",
        zotero_key: "K2",
        title: "Rotator Cuff Histology",
        evidence_type: "object",
        object_label: "Figure 3",
        section_path: "Results",
        page: 5,
        text: "Figure 3. Histological score improved at 8 weeks.",
      },
    ]);
    const session = new DeepSearchSessionStore();
    const mockApp = {
      scope: undefined,
      keymap: undefined,
      plugins: { plugins: { paperforge: { deepSearchSession: session } } },
    };

    const view1 = new PaperForgeStatusView({} as WorkspaceLeaf);
    (view1 as any).app = mockApp;
    (view1 as any)._getClient = () =>
      ({
        retrieve: retrieveSpy,
        search: vi.fn().mockResolvedValue([]),
        readingRecords: vi.fn().mockResolvedValue({ matches: [] }),
      }) as unknown as PaperForgeClient;

    const host1 = document.createElement("div");
    view1.renderSearchSection(host1);
    const evBtn = host1.querySelector(
      '[data-pf-testid="dash-search-mode-toggle"]'
    ) as HTMLButtonElement;
    evBtn.click();
    const input = host1.querySelector(
      ".paperforge-search-input"
    ) as HTMLInputElement;
    input.value = "histological score";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await view1.executeSearch(true);

    expect(retrieveSpy).toHaveBeenCalledWith(
      "histological score",
      expect.objectContaining({ deep: false })
    );

    const objFilter = host1.querySelector(
      '[data-pf-testid="ev-filter-object"]'
    ) as HTMLButtonElement;
    objFilter.click();
    await Promise.resolve();
    expect(retrieveSpy).toHaveBeenLastCalledWith(
      "histological score",
      expect.objectContaining({
        deep: false,
        evidenceType: "object",
      })
    );

    // Remount into a fresh view sharing the session store
    const view2 = new PaperForgeStatusView({} as WorkspaceLeaf);
    (view2 as any).app = mockApp;
    (view2 as any)._getClient = () =>
      ({
        retrieve: retrieveSpy,
        search: vi.fn().mockResolvedValue([]),
        readingRecords: vi.fn().mockResolvedValue({ matches: [] }),
      }) as unknown as PaperForgeClient;
    const host2 = document.createElement("div");
    view2.renderSearchSection(host2);
    expect(
      (host2.querySelector(".paperforge-search-input") as HTMLInputElement)
        .value
    ).toBe("histological score");
    expect(
      host2.querySelectorAll('[data-pf-testid="evidence-card"]').length
    ).toBe(1);
  });

  it("formats collected evidence comparison Markdown table cleanly", () => {
    const session = new DeepSearchSessionStore();
    session.toggleCollect(
      normalizeEvidenceHit({
        unit_id: "u1",
        zotero_key: "K1",
        title: "PEMF Study",
        first_author: "Smith",
        year: 2024,
        section_path: "Methods",
        page: 4,
        text: "75 Hz for 6 h/day",
      })
    );
    const mdEn = formatCollectedComparisonMarkdown(session.getCollectedList());
    expect(mdEn).toContain(
      "| Paper / Source | Section & Location | Key Evidence |"
    );
    expect(mdEn).toContain("Smith 2024");
    expect(mdEn).toContain("75 Hz for 6 h/day");
    const mdZh = formatCollectedComparisonMarkdown(
      session.getCollectedList(),
      () => null,
      "zh"
    );
    expect(mdZh).toContain("| 论文 / 来源 | 章节与定位 | 关键证据 |");
  });

  it("expands multiple bridge evidences in Related Papers panel", () => {
    const container = document.createElement("div");
    renderRelatedPapersPanel(container, {
      data: {
        center: {
          id: "SEED1",
          zotero_key: "SEED1",
          citation_key: "seed2024",
          title: "Seed Study",
          year: 2024,
          first_author: "Lee",
          is_center: true,
          score: 1.0,
        },
        related: [
          {
            zotero_key: "N1",
            citation_key: "wang2023",
            title: "Neighbor Study",
            year: 2023,
            first_author: "Wang",
            score: 0.84,
            primary_type: "semantic",
            relation_types: ["semantic"],
            signals: {
              semantic: 0.84,
              lexical: 0.3,
              citation: 0,
              cites_center: false,
              cited_by_center: false,
              metadata: 0.2,
            },
            asset_status: "ready",
            bridge_evidence: [
              {
                zotero_key: "N1",
                unit_id: "n1",
                text: "Neighbor excerpt 1",
                section_title: "Methods",
                bridge_role: "semantic_neighbor",
                localization_tier: "L3_exact",
              },
              {
                zotero_key: "N1",
                unit_id: "n2",
                text: "Neighbor excerpt 2",
                section_title: "Results",
                bridge_role: "semantic_neighbor",
                localization_tier: "L2_page",
              },
            ],
          },
        ],
        graph: { nodes: [], edges: [] },
        summary: {
          mode: "hybrid_centroid",
          total_candidates: 1,
          returned: 1,
        },
      },
      selectedKey: "N1",
      onSelectPaper: vi.fn(),
      onOpenRelatedNote: vi.fn(),
    });

    const moreBtn = container.querySelector(
      '[data-pf-testid="rel-more-bridges"]'
    ) as HTMLButtonElement;
    expect(moreBtn).toBeTruthy();
    const extra = container.querySelector(
      ".pf-rel-extra-bridges"
    ) as HTMLElement;
    expect(extra.classList.contains("pf-is-hidden")).toBe(true);
    moreBtn.click();
    expect(extra.classList.contains("pf-is-hidden")).toBe(false);
  });

  it("toggles inline Companion comparison drawer, removes items, and persists state", async () => {
    const session = new DeepSearchSessionStore();
    const rawHit1 = {
      unit_id: "u-ws-1",
      zotero_key: "K9",
      title: "Cartilage Mechanical Loading",
      first_author: "Chen",
      year: 2023,
      section_path: "Results",
      page: 7,
      text: "Mechanical compression upregulated SOX9 expression.",
    };
    const rawHit2 = {
      unit_id: "u-ws-2",
      zotero_key: "K10",
      title: "PEMF Cartilage Repair",
      first_author: "Smith",
      year: 2024,
      section_path: "Methods",
      page: 4,
      text: "75 Hz PEMF increased COL2A1.",
    };
    session.toggleCollect(normalizeEvidenceHit(rawHit1));
    session.toggleCollect(normalizeEvidenceHit(rawHit2));

    const mockApp = {
      scope: undefined,
      keymap: undefined,
      plugins: { plugins: { paperforge: { deepSearchSession: session } } },
    };
    const view = new PaperForgeStatusView({} as WorkspaceLeaf);
    (view as any).app = mockApp;
    (view as any)._getClient = () =>
      ({
        retrieve: vi.fn().mockResolvedValue([rawHit1, rawHit2]),
        search: vi.fn().mockResolvedValue([]),
        readingRecords: vi.fn().mockResolvedValue({ matches: [] }),
      }) as unknown as PaperForgeClient;

    const host = document.createElement("div");
    view.renderSearchSection(host);
    const evBtn = host.querySelector(
      '[data-pf-testid="dash-search-mode-toggle"]'
    ) as HTMLButtonElement;
    evBtn.click();
    const input = host.querySelector(
      ".paperforge-search-input"
    ) as HTMLInputElement;
    input.value = "SOX9";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await view.executeSearch(true);

    expect(
      host.querySelector('[data-pf-testid="ev-compare-drawer"]')
    ).toBeNull();

    const compareBtn = host.querySelector(
      '[data-pf-testid="ev-basket-compare"]'
    ) as HTMLButtonElement;
    compareBtn.click();

    const drawer = host.querySelector(
      '[data-pf-testid="ev-compare-drawer"]'
    ) as HTMLElement;
    expect(drawer).toBeTruthy();
    expect(
      drawer.querySelectorAll('[data-pf-testid="ev-compare-card"]').length
    ).toBe(2);
    expect(drawer.textContent).toContain("SOX9");

    // Removing one card updates the inline drawer
    const rmBtn = drawer.querySelector(
      ".pf-ev-compare-rm"
    ) as HTMLButtonElement;
    rmBtn.click();
    expect(
      host.querySelectorAll('[data-pf-testid="ev-compare-card"]').length
    ).toBe(1);
    expect(session.state.compareExpanded).toBe(true);
  });

  it("renders single-paper OcrPaperDiagnosticModal and triggers onRerunOcr", async () => {
    const queryOcrPapers = vi.fn().mockResolvedValue([
      {
        key: "KEY_DIAG_9",
        title: "PEMF Cartilage Trial",
        status: "failed",
        health: "needs_repair",
        pages: 10,
        figures: 4,
        tables: 2,
      },
    ]);
    const onRerunOcr = vi.fn();
    const modal = new OcrPaperDiagnosticModal({} as App, {
      paperKey: "KEY_DIAG_9",
      getClient: () => ({ queryOcrPapers }) as unknown as PaperForgeClient,
      onRerunOcr,
    });
    modal.onOpen();
    await Promise.resolve();
    await Promise.resolve();

    expect(queryOcrPapers).toHaveBeenCalledWith(["KEY_DIAG_9"]);
    expect(modal.contentEl.textContent).toContain("PEMF Cartilage Trial");
    expect(modal.contentEl.textContent).toContain("10 pages");

    const rerunBtn = modal.contentEl.querySelector(
      '[data-pf-testid="ocr-diag-rerun"]'
    ) as HTMLButtonElement;
    expect(rerunBtn).toBeTruthy();
    rerunBtn.click();
    expect(onRerunOcr).toHaveBeenCalledWith("KEY_DIAG_9");
  });

  it("keeps segmented tab labels intact after _renderSearchState (never overwritten to @/M)", async () => {
    const view = new PaperForgeStatusView({} as WorkspaceLeaf);
    (view as any).app = { scope: undefined, keymap: undefined };
    (view as any)._getClient = () =>
      ({
        retrieve: vi.fn().mockResolvedValue([]),
        search: vi.fn().mockResolvedValue([]),
        readingRecords: vi.fn().mockResolvedValue({ matches: [] }),
      }) as unknown as PaperForgeClient;
    const host = document.createElement("div");
    view.renderSearchSection(host);

    const evBtn = host.querySelector(
      '[data-pf-testid="dash-search-mode-toggle"]'
    ) as HTMLButtonElement;
    const initialTabLabel = evBtn.textContent;
    evBtn.click();
    const input = host.querySelector(
      ".paperforge-search-input"
    ) as HTMLInputElement;
    input.value = "75 Hz";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await view.executeSearch(true);

    expect(evBtn.textContent).toBe(initialTabLabel);
    expect(evBtn.textContent).not.toBe("@");
    expect(evBtn.textContent).not.toBe("M");
    expect(host.querySelector(".paperforge-search-mode")?.textContent).toBe(
      "@"
    );
  });

  it("preserves char-900 matched snippet across collection, comparison drawer, and Markdown export", () => {
    const session = new DeepSearchSessionStore();
    const longText = `${"Background ".repeat(85)} Cells received 75 Hz PEMF at 1.5 mT. ${"Tail ".repeat(40)}`;
    const hit = normalizeEvidenceHit({
      unit_id: "u-long",
      zotero_key: "KLONG",
      title: "Long Methods Unit",
      first_author: "Wang",
      year: 2024,
      section_path: "Methods",
      page: 5,
      text: longText,
    });
    session.toggleCollect(hit, "75 Hz");
    const collected = session.getCollectedList();
    expect(collected[0].matchedSnippet).toContain("75 Hz");
    const md = formatCollectedComparisonMarkdown(collected);
    expect(md).toContain("75 Hz");
  });

  it("pins single-paper scope key across paper switch during loadMore and restores scrollTop", async () => {
    const retrieveSpy = vi.fn().mockResolvedValue([
      { unit_id: "u1", zotero_key: "PAPER_A", text: "Hit 1" },
      { unit_id: "u2", zotero_key: "PAPER_A", text: "Hit 2" },
      { unit_id: "u3", zotero_key: "PAPER_A", text: "Hit 3" },
      { unit_id: "u4", zotero_key: "PAPER_A", text: "Hit 4" },
      { unit_id: "u5", zotero_key: "PAPER_A", text: "Hit 5" },
    ]);
    const session = new DeepSearchSessionStore();
    const mockApp = {
      scope: undefined,
      keymap: undefined,
      plugins: { plugins: { paperforge: { deepSearchSession: session } } },
    };
    const view1 = new PaperForgeStatusView({} as WorkspaceLeaf);
    (view1 as any).app = mockApp;
    (view1 as any)._currentPaperKey = "PAPER_A";
    (view1 as any)._searchScopePaperOnly = true;
    (view1 as any)._getClient = () =>
      ({
        retrieve: retrieveSpy,
        search: vi.fn().mockResolvedValue([]),
        readingRecords: vi.fn().mockResolvedValue({ matches: [] }),
      }) as unknown as PaperForgeClient;

    const host1 = document.createElement("div");
    view1.renderSearchSection(host1);
    const input = host1.querySelector(
      ".paperforge-search-input"
    ) as HTMLInputElement;
    input.value = "SOX9";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await view1.executeSearch(true);

    // Switch active paper to PAPER_B before loadMore
    (view1 as any)._currentPaperKey = "PAPER_B";
    await view1.loadMoreSearchResults();
    expect(retrieveSpy).toHaveBeenLastCalledWith(
      "SOX9",
      expect.objectContaining({
        deep: false,
        limit: 10,
        offset: 5,
        paper: "PAPER_A",
      })
    );

    // Simulate scroll & remount
    session.state.scrollTop = 180;
    const view2 = new PaperForgeStatusView({} as WorkspaceLeaf);
    (view2 as any).app = mockApp;
    const host2 = document.createElement("div");
    view2.renderSearchSection(host2);
    const resEl2 = host2.querySelector(
      ".paperforge-search-results"
    ) as HTMLElement;
    expect(resEl2.scrollTop).toBe(180);
  });

  it("prioritizes free local upgrade/repair and healthy status in OcrPaperDiagnosticModal", async () => {
    expect(
      resolveOcrDiagnosticAction({
        key: "K1",
        status: "done",
        health: "outdated_version",
        can_rebuild: true,
        recommended_action: "upgrade",
      })
    ).toBe("local_upgrade");
    expect(
      resolveOcrDiagnosticAction({
        key: "K2",
        status: "done_incomplete",
        health: "derived_corrupt",
        can_rebuild: true,
        recommended_action: "rebuild",
      })
    ).toBe("local_repair");
    expect(
      resolveOcrDiagnosticAction({
        key: "K3",
        status: "done",
        health: "healthy",
        can_rebuild: false,
        recommended_action: "none",
      })
    ).toBe("healthy");

    const onLocalRebuild = vi.fn();
    const onRerunOcr = vi.fn();
    const modal = new OcrPaperDiagnosticModal({} as App, {
      paperKey: "K2",
      getClient: () =>
        ({
          queryOcrPapers: vi.fn().mockResolvedValue([
            {
              key: "K2",
              title: "Derived Corrupt Paper",
              status: "done_incomplete",
              health: "derived_corrupt",
              can_rebuild: true,
              recommended_action: "rebuild",
            },
          ]),
        }) as unknown as PaperForgeClient,
      onLocalRebuild,
      onRerunOcr,
    });
    modal.onOpen();
    await Promise.resolve();
    await Promise.resolve();

    const localBtn = modal.contentEl.querySelector(
      '[data-pf-testid="ocr-diag-local-rebuild"]'
    ) as HTMLButtonElement;
    expect(localBtn).toBeTruthy();
    expect(localBtn.classList.contains("mod-cta")).toBe(true);
    const rerunBtn = modal.contentEl.querySelector(
      '[data-pf-testid="ocr-diag-rerun"]'
    ) as HTMLButtonElement;
    expect(rerunBtn.classList.contains("mod-cta")).toBe(false);
    localBtn.click();
    expect(onLocalRebuild).toHaveBeenCalledWith("K2");
  });

  it("passes follow=auto in requestOcrRebuildDerived so local repair syncs downstream index", async () => {
    const runAction = vi.fn().mockResolvedValue({ ok: true, exitCode: 0 });
    const invalidateCache = vi.fn();
    const plugin = Object.create(
      PaperForgePlugin.prototype
    ) as PaperForgePlugin;
    (plugin as any).getClient = () => ({
      isOperationActive: () => false,
      runAction,
      invalidateCache,
    });
    (plugin as any)._emitStateChanged = vi.fn();

    await plugin.requestOcrRebuildDerived("KEY_1");
    expect(runAction).toHaveBeenCalledWith({
      action_id: "ocr.rebuild_derived",
      scope: { kind: "papers", keys: ["KEY_1"] },
      follow: "auto",
    });
    expect(invalidateCache).toHaveBeenCalled();
  });
});
