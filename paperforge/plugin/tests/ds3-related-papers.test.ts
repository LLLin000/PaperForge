import "obsidian-test-mocks/jest-setup";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { renderRelatedPapersPanel } from "../src/views/related-papers";
import { renderEvidenceList } from "../src/views/evidence-list";
import type { RelatedPapersResponseDto } from "../src/client/paperforge-client";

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
});

const SAMPLE_GRAPH: RelatedPapersResponseDto = {
  center: {
    id: "CENTER01",
    zotero_key: "CENTER01",
    citation_key: "smith2024",
    title: "PEMF Cartilage Repair",
    year: 2024,
    first_author: "Smith, Jane",
    is_center: true,
    score: 1.0,
  },
  related: [
    {
      zotero_key: "PEER01",
      citation_key: "chen2025",
      title: "Chondrocyte PEMF Follow-up",
      year: 2025,
      journal: "Bone Research",
      first_author: "Chen, Wei",
      score: 0.86,
      primary_type: "citation",
      relation_types: ["citation", "semantic"],
      signals: {
        semantic: 0.82,
        lexical: 0.5,
        citation: 0.85,
        cites_center: true,
        cited_by_center: false,
        metadata: 0.5,
      },
      asset_status: "ready",
      bridge_evidence: [
        {
          zotero_key: "PEER01",
          unit_id: "PEER01:u1",
          text: "Following Smith (2024), 75 Hz stimulation improved matrix synthesis.",
          section_title: "Methods",
          bridge_role: "citation_context",
          pdf_anchor: {
            status: "exact",
            page: 3,
            rects: [[0.1, 0.2, 0.8, 0.3]],
            grounding_tier: "L3_exact",
            anchor_id: "a1",
            confidence: 0.95,
          },
          status: {
            structure_status: "resolved",
            asset_status: "not_applicable",
            grounding_status: "exact",
            localization_tier: "L3_exact",
            quality_hints: [],
          },
        },
      ],
    },
  ],
  graph: {
    nodes: [],
    edges: [],
  },
  summary: {
    mode: "hybrid_centroid",
    candidate_count: 10,
    returned_count: 1,
    citation_edges: 1,
    semantic_edges: 1,
  },
};

describe("DS-3 Related Papers UI", () => {
  it("renders loading, error (with retry), and empty states", () => {
    const root = document.createElement("div");

    renderRelatedPapersPanel(root, {
      data: null,
      loading: true,
      error: null,
      selectedKey: null,
      onSelectPaper: () => {},
      onOpenRelatedNote: () => {},
      onJumpToBridgeEvidence: () => {},
    });
    expect(root.querySelector(".pf-rel-state")).not.toBeNull();

    const onRetry = vi.fn();
    renderRelatedPapersPanel(root, {
      data: null,
      loading: false,
      error: "network error",
      selectedKey: null,
      onSelectPaper: () => {},
      onOpenRelatedNote: () => {},
      onJumpToBridgeEvidence: () => {},
      onRetry,
    });
    const retryBtn = root.querySelector(".pf-rel-btn") as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    retryBtn.click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    renderRelatedPapersPanel(root, {
      data: { ...SAMPLE_GRAPH, related: [] },
      loading: false,
      error: null,
      selectedKey: null,
      onSelectPaper: () => {},
      onOpenRelatedNote: () => {},
      onJumpToBridgeEvidence: () => {},
    });
    expect(root.querySelector(".pf-rel-svg")).toBeNull();
  });

  it("renders hub-and-spoke SVG graph, bridge evidence, and action callbacks", () => {
    const root = document.createElement("div");
    const onSelectPaper = vi.fn();
    const onOpenRelatedNote = vi.fn();
    const onJumpToBridgeEvidence = vi.fn();
    const onOpenBridgeSplit = vi.fn();

    renderRelatedPapersPanel(root, {
      data: SAMPLE_GRAPH,
      loading: false,
      error: null,
      selectedKey: "PEER01",
      onSelectPaper,
      onOpenRelatedNote,
      onJumpToBridgeEvidence,
      onOpenBridgeSplit,
    });

    const spoke = root.querySelector(
      '.pf-rel-node-spoke[data-key="PEER01"]'
    ) as SVGGElement;
    expect(spoke).not.toBeNull();
    spoke.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onSelectPaper).toHaveBeenCalledWith("PEER01");

    expect(
      root.querySelector(".pf-rel-card-head")?.getAttribute("data-rel-score")
    ).toBe("0.86");
    expect(root.textContent).toContain("p.3");
    expect(
      root.querySelector('.pf-rel-tier[data-tier="L3_exact"]')
    ).not.toBeNull();
    expect(root.querySelector(".pf-rel-role-citation_context")).not.toBeNull();

    const btns = Array.from(
      root.querySelectorAll(".pf-rel-actions .pf-rel-btn")
    ) as HTMLButtonElement[];
    expect(btns.length).toBe(3);
    btns[0].click();
    expect(onOpenRelatedNote).toHaveBeenCalledTimes(1);
    btns[1].click();
    expect(onJumpToBridgeEvidence).toHaveBeenCalledTimes(1);
    btns[2].click();
    expect(onOpenBridgeSplit).toHaveBeenCalledTimes(1);
  });

  it("distinguishes suspected_citation from verified citation in SVG and badges", () => {
    const root = document.createElement("div");
    renderRelatedPapersPanel(root, {
      data: {
        ...SAMPLE_GRAPH,
        related: [
          {
            ...SAMPLE_GRAPH.related[0],
            zotero_key: "SUSP01",
            primary_type: "semantic",
            relation_types: ["semantic", "suspected_citation"],
            signals: {
              ...SAMPLE_GRAPH.related[0].signals,
              citation: 0.35,
              citation_confidence: "suspected",
            },
          },
        ],
      },
      loading: false,
      error: null,
      selectedKey: null,
      onSelectPaper: () => {},
      onOpenRelatedNote: () => {},
      onJumpToBridgeEvidence: () => {},
    });

    expect(root.querySelector(".pf-rel-edge-suspected")).not.toBeNull();
    expect(root.querySelector(".pf-rel-edge-citation")).toBeNull();
    expect(root.querySelector(".pf-rel-tag-suspected_citation")).not.toBeNull();
  });

  it("wires ev-explore-related button in evidence-list", () => {
    const root = document.createElement("div");
    const onExploreRelated = vi.fn();
    renderEvidenceList(root, {
      results: [
        {
          zotero_key: "PEER01",
          unit_id: "PEER01:u1",
          title: "Sample",
          text: "75 Hz stimulation",
          score: 0.9,
          pdf_anchor: {
            status: "exact",
            page: 3,
            rects: [[0.1, 0.2, 0.8, 0.3]],
            grounding_tier: "L3_exact",
            anchor_id: "a1",
            confidence: 0.9,
          },
          status: {
            structure_status: "resolved",
            asset_status: "not_applicable",
            grounding_status: "exact",
            localization_tier: "L3_exact",
            quality_hints: [],
          },
        },
      ],
      query: "75 Hz",
      activeIndex: 0,
      filter: "all",
      scopePaperKey: null,
      scopePaperOnly: false,
      hasMore: false,
      loadingMore: false,
      resolveNotePath: () => null,
      onJumpToPdf: () => {},
      onOpenNote: () => {},
      onExploreRelated,
      onCopyCitation: () => {},
      onFilterChange: () => {},
    });

    const relBtn = root.querySelector(
      '[data-pf-testid="ev-explore-related"]'
    ) as HTMLButtonElement;
    expect(relBtn).not.toBeNull();
    relBtn.click();
    expect(onExploreRelated).toHaveBeenCalledTimes(1);
  });
});
