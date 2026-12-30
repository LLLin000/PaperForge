// @vitest-environment jsdom
import "obsidian-test-mocks/jest-setup";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  PaperForgeClient,
  parseRetrievalMeta,
} from "../src/client/paperforge-client";
import {
  formatCollectedComparisonMarkdown,
  type NormalizedEvidenceHit,
} from "../src/views/evidence-list";
import { VersionRestoreModal } from "../src/views/version-restore-modal";
import { PaperForgeCitationSuggest } from "../src/views/citation-suggest";
import { formatCitationToken } from "../src/views/quick-switcher";
import { formatConflictCandidateOptionLabel } from "../src/settings";

beforeAll(() => {
  const proto = globalThis.document?.defaultView?.HTMLElement
    ?.prototype as unknown as Record<string, unknown> | undefined;
  if (!proto) return;
  if (!("empty" in proto)) {
    proto.empty = function (this: HTMLElement) {
      this.innerHTML = "";
    };
  }
  if (!("createDiv" in proto)) {
    proto.createDiv = function (
      this: HTMLElement,
      opts?: Record<string, unknown>
    ) {
      return (this as any).createEl("div", opts);
    };
  }
  if (!("createEl" in proto)) {
    proto.createEl = function (
      this: HTMLElement,
      tag: string,
      opts?: Record<string, unknown>
    ) {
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
    };
  }
});

describe("SCH-003 scholarly fidelity pilot: retrieval coverage & cross-lingual honesty", () => {
  it("reports partial coverage and crosslingualEffective=false on BM25 fallback", () => {
    const meta = parseRetrievalMeta({
      route_explanation: {
        primary_arm: "rust_bm25_fts",
        mode_effective: "bm25",
        hybrid: false,
        crosslingual_effective: false,
        degraded: true,
        degraded_reason: "vector_index_not_built",
      },
      runtime: {
        backend: "rust-native",
        package_version: "2.1.14",
        capabilities: {
          crosslingual_retrieval: true,
        },
      },
      coverage: {
        total_papers: 5,
        ocr_indexed_papers: 2,
        vector_indexed_papers: 0,
        unindexed_papers: 3,
        complete: false,
      },
    });

    expect(meta.degraded).toBe(true);
    expect(meta.degradedReason).toBe("vector_index_not_built");
    expect(meta.crosslingualEffective).toBe(false);
    expect(meta.coverage).toEqual({
      totalPapers: 5,
      ocrIndexedPapers: 2,
      vectorIndexedPapers: 0,
      unindexedPapers: 3,
      complete: false,
    });
  });

  it("reports complete coverage and crosslingualEffective=true on hybrid search", () => {
    const meta = parseRetrievalMeta({
      route_explanation: {
        primary_arm: "vector_retrieve",
        mode_effective: "hybrid",
        hybrid: true,
        crosslingual_effective: true,
        degraded: false,
      },
      runtime: {
        backend: "rust-native",
        package_version: "2.1.14",
        capabilities: {
          crosslingual_retrieval: true,
        },
      },
      coverage: {
        total_papers: 10,
        ocr_indexed_papers: 10,
        vector_indexed_papers: 10,
        unindexed_papers: 0,
        complete: true,
      },
    });

    expect(meta.degraded).toBe(false);
    expect(meta.crosslingualRetrieval).toBe(true);
    expect(meta.crosslingualEffective).toBe(true);
    expect(meta.coverage).toEqual({
      totalPapers: 10,
      ocrIndexedPapers: 10,
      vectorIndexedPapers: 10,
      unindexedPapers: 0,
      complete: true,
    });
  });

  it("leaves coverage undefined on legacy payloads without coverage", () => {
    const meta = parseRetrievalMeta({
      runtime: {
        package_version: "2.1.11",
        capabilities: { crosslingual_retrieval: true },
      },
    });

    expect(meta.coverage).toBeUndefined();
    expect(meta.crosslingualEffective).toBe(true);
  });
});

describe("SCH-002 Batch 2: comparison markdown honesty & version drift awareness", () => {
  function makeBaseHit(
    overrides: Partial<NormalizedEvidenceHit>
  ): NormalizedEvidenceHit {
    return {
      raw: {},
      paperKey: "K1",
      unitId: "u1",
      title: "Study",
      firstAuthor: "Lin",
      year: "2025",
      journal: "Nature",
      domain: "Ortho",
      mainNotePath: null,
      notePath: null,
      hasPdf: true,
      evidenceType: "body",
      sectionBreadcrumb: "Results",
      objectLabel: "",
      excerpt: "Sample excerpt.",
      page: 3,
      rects: [],
      localizationTier: "L2_page",
      assetStatus: "ready",
      structureStatus: "ready",
      score: 0.9,
      channels: ["semantic"],
      queryIntent: "evidence",
      ...overrides,
    };
  }

  it("marks L1_section without page, L0_unresolved, and clipped >260 char excerpts honestly", () => {
    const l1Hit = makeBaseHit({ page: null, localizationTier: "L1_section" });
    const l0Hit = makeBaseHit({
      unitId: "u2",
      page: null,
      sectionBreadcrumb: "",
      localizationTier: "L0_unresolved",
    });
    const longHit = makeBaseHit({
      unitId: "u3",
      excerpt: "A".repeat(280),
    });

    const mdEn = formatCollectedComparisonMarkdown(
      [l1Hit, l0Hit, longHit],
      () => null,
      "en"
    );
    expect(mdEn).toContain("section only (verify page)");
    expect(mdEn).toContain("ungrounded (verify PDF)");
    expect(mdEn).toContain("… [clipped — verify source]");

    const mdZh = formatCollectedComparisonMarkdown(
      [l1Hit, l0Hit, longHit],
      () => null,
      "zh"
    );
    expect(mdZh).toContain("仅章节（待核页码）");
    expect(mdZh).toContain("未定位（待核原文）");
    expect(mdZh).toContain("… [已截断，请回看原文]");
  });

  it("renders sidecar impact drift warning and display-only notice in VersionRestoreModal", () => {
    const versions = [
      {
        label: "v1",
        created_at: "2026-01-01T00:00:00Z",
        source: "ocr",
        fulltext_size: 1200,
      },
    ];
    const driftModal = new VersionRestoreModal(
      {},
      "K1",
      versions,
      "v1",
      "/ocr/K1/render/fulltext.md",
      vi.fn(),
      undefined,
      undefined,
      { v1: "# V1" },
      {
        sidecarImpact: {
          scope: "display_only",
          annotations: {
            total: 3,
            human: 2,
            ai: 1,
            verified: 1,
            changed: 2,
            unknown: 0,
          },
          memory_card_facets: 4,
          drift_warning: true,
        },
      }
    );
    driftModal.onOpen();
    const driftNotice = driftModal.contentEl.querySelector(
      '[data-pf-testid="version-sidecar-impact-notice"]'
    );
    expect(driftNotice).not.toBeNull();
    expect(driftNotice?.textContent).toContain("2");
    expect(driftNotice?.textContent).toContain("3");
    expect(driftNotice?.textContent).toContain("4");
    driftModal.onClose();

    const cleanModal = new VersionRestoreModal(
      {},
      "K1",
      versions,
      "v1",
      "/ocr/K1/render/fulltext.md",
      vi.fn(),
      undefined,
      undefined,
      { v1: "# V1" },
      {
        sidecarImpact: {
          scope: "display_only",
          annotations: {
            total: 2,
            human: 2,
            ai: 0,
            verified: 2,
            changed: 0,
            unknown: 0,
          },
          memory_card_facets: 1,
          drift_warning: false,
        },
      }
    );
    cleanModal.onOpen();
    const cleanNotice = cleanModal.contentEl.querySelector(
      '[data-pf-testid="version-sidecar-impact-notice"]'
    );
    expect(cleanNotice).not.toBeNull();
    expect(cleanNotice?.textContent).toContain("2");
    expect(cleanNotice?.textContent).toContain("1");
    expect(cleanNotice?.getAttribute("role")).toBe("status");
    cleanModal.onClose();
  });

  it("versionsShow preserves sidecar_impact when present and omits it when absent", async () => {
    const fakeTransport = {
      executeHandler: () => "",
      execute: async (argv: string[]) => fakeTransport.executeHandler(argv),
      isAvailable: () => true,
    };
    const client = new PaperForgeClient({
      vaultPath: "/tmp/v",
      transport: fakeTransport as any,
    });
    const impact = {
      scope: "display_only",
      annotations: {
        total: 1,
        human: 1,
        ai: 0,
        verified: 0,
        changed: 1,
        unknown: 0,
      },
      memory_card_facets: 2,
      drift_warning: true,
    };
    fakeTransport.executeHandler = () =>
      JSON.stringify({
        ok: true,
        data: {
          versions: [],
          current_label: "v1",
          current_path: "/ocr/K1/render/fulltext.md",
          sidecar_impact: impact,
        },
      });
    const withImpact = await client.versionsShow("K1");
    expect(withImpact.sidecar_impact).toEqual(impact);

    fakeTransport.executeHandler = () =>
      JSON.stringify({
        ok: true,
        data: {
          versions: [],
          current_label: "v1",
          current_path: "/ocr/K1/render/fulltext.md",
        },
      });
    const withoutImpact = await client.versionsShow("K1");
    expect("sidecar_impact" in withoutImpact).toBe(false);
  });
});

describe("SCH-004 Batch 3: citation key diacritics, CJK & same-year disambiguation", () => {
  const mkRow = (overrides: Record<string, unknown>) => ({
    zotero_key: "ZK1",
    citation_key: "k1",
    title: "Study",
    first_author: "Author",
    year: "2024",
    journal: "Nature",
    impact_factor: "",
    domain: "Ortho",
    has_pdf: true,
    do_ocr: false,
    analyze: false,
    ocr_status: "done",
    deep_reading_status: "pending",
    main_note_path: "",
    user_ann_count: 0,
    agent_ann_count: 0,
    memory_facet_count: 0,
    memory_updated_at: "",
    needs_diagnostic: false,
    ...overrides,
  });

  it("matches diacritics with ASCII queries and disambiguates same-year CJK/Latin keys", async () => {
    const rows: Record<string, any> = {
      M1: mkRow({
        zotero_key: "M1",
        citation_key: "müller2024a",
        first_author: "Müller, Hans",
        title: "Piezo Scaffold",
      }),
      G1: mkRow({
        zotero_key: "G1",
        citation_key: "garcia2024",
        first_author: "García, Elena",
        title: "Cartilage Repair",
      }),
      L1: mkRow({
        zotero_key: "L1",
        citation_key: "lin2024a",
        first_author: "林伟",
        title: "电刺激软骨修复研究 A",
      }),
      L2: mkRow({
        zotero_key: "L2",
        citation_key: "lin2024b",
        first_author: "林伟",
        title: "电刺激软骨修复研究 B",
      }),
      Z1: mkRow({
        zotero_key: "Z1",
        citation_key: "张2024a]",
        first_author: "张明",
        title: "生物材料综述",
      }),
    };
    const suggest = new PaperForgeCitationSuggest({} as any, {
      getBaseSnapshotCache: () => ({ rows }) as any,
    });

    const mullerHits = await suggest.getSuggestions({ query: "muller" } as any);
    expect(mullerHits[0].zotero_key).toBe("M1");

    const garciaHits = await suggest.getSuggestions({ query: "garcia" } as any);
    expect(garciaHits[0].zotero_key).toBe("G1");

    const exactB = await suggest.getSuggestions({ query: "lin2024b" } as any);
    expect(exactB[0].zotero_key).toBe("L2");

    const cjkHits = await suggest.getSuggestions({ query: "林 2024" } as any);
    expect(cjkHits.map((h) => h.citation_key)).toEqual(
      expect.arrayContaining(["lin2024a", "lin2024b"])
    );

    expect(formatCitationToken(rows.L1)).toBe("[@lin2024a]");
    expect(formatCitationToken(rows.L2)).toBe("[@lin2024b]");
    expect(formatCitationToken(rows.Z1)).toBe("[@张2024a]");
  });

  it("renders duplicate citation key conflict badge and zotero_key disambiguation", () => {
    const rows: Record<string, any> = {
      D1: mkRow({
        zotero_key: "D1",
        citation_key: "lin2024",
        first_author: "Lin",
        title: "First Study",
      }),
      D2: mkRow({
        zotero_key: "D2",
        citation_key: "lin2024",
        first_author: "Lin",
        title: "Second Study",
      }),
      U1: mkRow({
        zotero_key: "U1",
        citation_key: "lin2024a",
        first_author: "Lin",
        title: "Unique Study",
      }),
    };
    const suggest = new PaperForgeCitationSuggest({} as any, {
      getBaseSnapshotCache: () => ({ rows }) as any,
    });

    const elDup = document.createElement("div");
    suggest.renderSuggestion(rows.D1, elDup);
    const badge = elDup.querySelector(
      '[data-pf-testid="cite-key-duplicate-badge"]'
    );
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain("2");
    expect(elDup.textContent).toContain("#D1");

    const elUnique = document.createElement("div");
    suggest.renderSuggestion(rows.U1, elUnique);
    expect(
      elUnique.querySelector('[data-pf-testid="cite-key-duplicate-badge"]')
    ).toBeNull();
  });

  it("formats PDF conflict candidate option labels with honest role prefixes", () => {
    expect(
      formatConflictCandidateOptionLabel(
        { filename: "main.pdf", pages: 12, pdf_role: "main_candidate" },
        true
      )
    ).toBe("[推荐主稿] main.pdf (12p)");
    expect(
      formatConflictCandidateOptionLabel(
        { filename: "scan.pdf", pages: 8, pdf_role: "uncertain" },
        true
      )
    ).toBe("[待确认] scan.pdf (8p)");
    expect(
      formatConflictCandidateOptionLabel(
        { filename: "si.pdf", pages: 4, pdf_role: "supplementary" },
        true
      )
    ).toBe("[补充材料] si.pdf (4p)");
    expect(
      formatConflictCandidateOptionLabel(
        { filename: "legacy.pdf", pages: 6 },
        false
      )
    ).toBe("legacy.pdf (6p)");
    expect(
      formatConflictCandidateOptionLabel(
        { filename: "scan.pdf", pages: 8, pdf_role: "uncertain" },
        false
      )
    ).toBe("[Needs check] scan.pdf (8p)");
  });
});
