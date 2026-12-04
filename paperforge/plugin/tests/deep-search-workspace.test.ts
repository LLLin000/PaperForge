// @vitest-environment jsdom
import "obsidian-test-mocks/jest-setup";
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import type { WorkspaceLeaf } from "obsidian";
import {
  buildMatchedExcerptWindow,
  formatCollectedComparisonMarkdown,
  normalizeEvidenceHit,
  renderEvidenceList,
} from "../src/views/evidence-list";
import { DeepSearchSessionStore } from "../src/views/deep-search-session";
import { PaperForgeDeepSearchWorkspaceView } from "../src/views/deep-search-workspace";
import { renderRelatedPapersPanel } from "../src/views/related-papers";
import { PaperForgeStatusView } from "../src/views/dashboard";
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

    expect(retrieveSpy).toHaveBeenCalledWith("histological score", {
      deep: true,
    });

    const objFilter = host1.querySelector(
      '[data-pf-testid="ev-filter-object"]'
    ) as HTMLButtonElement;
    objFilter.click();
    await Promise.resolve();
    expect(retrieveSpy).toHaveBeenLastCalledWith("histological score", {
      deep: true,
      evidenceType: "object",
    });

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
    const md = formatCollectedComparisonMarkdown(session.getCollectedList());
    expect(md).toContain("| 论文 / 来源 | 章节与定位 | 关键证据 |");
    expect(md).toContain("Smith 2024");
    expect(md).toContain("75 Hz for 6 h/day");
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
    expect(extra.style.display).toBe("none");
    moreBtn.click();
    expect(extra.style.display).toBe("flex");
  });

  it("switches across detail, compare, and related tabs in DeepSearchWorkspaceView", async () => {
    const session = new DeepSearchSessionStore();
    const rawHit = {
      unit_id: "u-ws-1",
      zotero_key: "K9",
      title: "Cartilage Mechanical Loading",
      authors: "Chen",
      year: 2023,
      section_path: "Results",
      page: 7,
      text: "Mechanical compression upregulated SOX9 expression.",
    };
    const hit = normalizeEvidenceHit(rawHit);
    session.state.mode = "evidence";
    session.state.query = "SOX9";
    session.state.results = [rawHit];
    session.toggleCollect(hit);

    const view = new PaperForgeDeepSearchWorkspaceView({} as WorkspaceLeaf, {
      getClient: () =>
        ({
          retrieve: vi.fn().mockResolvedValue([rawHit]),
          relatedPapers: vi.fn().mockResolvedValue({
            center: {
              id: "K9",
              zotero_key: "K9",
              citation_key: "chen2023",
              title: "Cartilage Mechanical Loading",
              year: 2023,
              first_author: "Chen",
              is_center: true,
              score: 1.0,
            },
            related: [],
            graph: { nodes: [], edges: [] },
          }),
        }) as unknown as PaperForgeClient,
      getSession: () => session,
    });
    await view.onOpen();

    expect(
      view.contentEl.querySelectorAll('[data-pf-testid="evidence-card"]').length
    ).toBe(1);

    const compareTab = view.contentEl.querySelector(
      '[data-pf-testid="dsw-tab-compare"]'
    ) as HTMLButtonElement;
    compareTab.click();
    expect(view.contentEl.querySelector(".pf-dsw-compare-grid")).toBeTruthy();
    expect(view.contentEl.textContent).toContain("SOX9");

    const relatedTab = view.contentEl.querySelector(
      '[data-pf-testid="dsw-tab-related"]'
    ) as HTMLButtonElement;
    relatedTab.click();
    await Promise.resolve();
    expect(
      view.contentEl
        .querySelector('[data-pf-testid="dsw-tab-related"]')
        ?.classList.contains("is-active")
    ).toBe(true);
  });
});
