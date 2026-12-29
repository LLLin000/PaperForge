// @vitest-environment jsdom
import "obsidian-test-mocks/jest-setup";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../src/i18n";
import { LayerStack } from "../src/uikit/layer-stack";
import { ToastQueue } from "../src/uikit/toast";
import { PaperForgeStatusView } from "../src/views/dashboard";
import {
  PaperForgeFloatingOrb,
  classifyFetchOutcome,
} from "../src/views/floating-orb";
import {
  renderActivityPopover,
  resolveActivityAlertModule,
} from "../src/views/activity-popover";
import { renderRelatedPapersPanel } from "../src/views/related-papers";
import {
  PaperForgeOrphanModal,
  PaperForgeSetupWizardModal,
  buildRedactedDraft,
} from "../src/views/modals";
import {
  PaperForgeUpgradeModal,
  renderStorageMigrationMaintenanceSection,
} from "../src/views/upgrade-modal";
import { VersionRestoreModal } from "../src/views/version-restore-modal";
import {
  ResearchRecordCaptureModal,
  ResearchRecordModal,
} from "../src/views/research-record";
import { OcrPaperDiagnosticModal } from "../src/views/ocr-diagnostic-modal";
import { PaperForgeWelcomeModal } from "../src/views/welcome-modal";
import {
  PaperForgeQuickSwitcherModal,
  formatQuickSwitcherStatusBadge,
  isLoadingSuggestion,
} from "../src/views/quick-switcher";
import {
  CITATION_ERROR_KEY,
  PaperForgeCitationSuggest,
} from "../src/views/citation-suggest";
import {
  copyEvidenceClipboard,
  formatCollectedComparisonMarkdown,
  type NormalizedEvidenceHit,
} from "../src/views/evidence-list";
import type {
  BasePaperRowDto,
  RelatedPapersResponseDto,
  VaultUpgradePlanDto,
} from "../src/client/paperforge-client";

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

beforeEach(() => {
  setLanguage({} as never, "zh");
  document.body.innerHTML = "";
});

function makeBaseRow(
  over: Partial<BasePaperRowDto> & { zotero_key: string }
): BasePaperRowDto {
  return {
    title: "Attention Is All You Need",
    first_author: "Vaswani",
    year: "2017",
    journal: "NeurIPS",
    impact_factor: "10.0",
    domain: "NLP",
    has_pdf: true,
    do_ocr: false,
    analyze: false,
    ocr_status: "done",
    deep_reading_status: "pending",
    main_note_path: `Literature/${over.zotero_key}.md`,
    user_ann_count: 0,
    agent_ann_count: 0,
    memory_facet_count: 0,
    memory_updated_at: "",
    needs_diagnostic: false,
    ...over,
  };
}

function makeStatusView(opts: {
  app?: Record<string, unknown>;
  client?: unknown;
}) {
  const mockApp = {
    scope: undefined,
    keymap: undefined,
    ...opts.app,
  };
  const view = new PaperForgeStatusView({} as never, {
    app: mockApp as never,
    getClient: () => (opts.client ?? null) as never,
  });
  (view as unknown as { app: unknown }).app = mockApp;
  if (opts.client !== undefined) {
    vi.spyOn(
      view as unknown as { _getClient: () => unknown },
      "_getClient"
    ).mockReturnValue(opts.client);
  }
  return view;
}

describe("Wave 1/2/3 — Companion Sidebar (W1-10 & W2-03)", () => {
  it("prevents duplicate version panels, re-renders error on .catch, hides Restore on isCurrent, and requires inline 2-step confirm", async () => {
    let failFirst = true;
    const versionsRestore = vi.fn().mockResolvedValue({
      label: "v1",
      provenance_persisted: true,
      target_path: "",
    });
    const versionsList = vi.fn(async () => {
      if (failFirst) {
        failFirst = false;
        throw new Error("503 daemon unavailable");
      }
      return [
        {
          key: "P1",
          title: "Cartilage Repair Study",
          current_label: "v2",
          versions: [
            {
              label: "v2",
              created_at: "2026-02-02T00:00:00Z",
              source: "rebuild-v3",
              fulltext_size: 4096,
            },
            {
              label: "v1",
              created_at: "2026-02-01T00:00:00Z",
              source: "pre-rebuild",
              fulltext_size: 2048,
            },
          ],
        },
      ];
    });
    const view = makeStatusView({ client: { versionsList, versionsRestore } });

    const contentHost = document.createElement("div");
    document.body.appendChild(contentHost);
    (view as unknown as { _contentEl: HTMLElement })._contentEl = contentHost;
    view._currentMode = "versions";
    view._renderVersionMode();

    // 1. .catch re-renders error strip + retry button without duplicating panel
    await vi.waitFor(() => {
      expect(
        contentHost.querySelector('[data-pf-testid="versions-load-error"]')
      ).not.toBeNull();
    });
    expect(
      contentHost.querySelectorAll(".paperforge-version-panel")
    ).toHaveLength(1);

    // 2. Click retry -> loads papers without duplicating .paperforge-version-panel
    contentHost
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="versions-load-retry"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(
        contentHost.querySelector(".paperforge-version-paper-item")
      ).not.toBeNull();
    });
    expect(
      contentHost.querySelectorAll(".paperforge-version-panel")
    ).toHaveLength(1);

    // 3. Select paper -> current row hides restore button, raw source enum is mapped
    contentHost
      .querySelector<HTMLElement>(".paperforge-version-paper-item")!
      .click();
    const currentRow = contentHost.querySelector<HTMLElement>(
      '.paperforge-version-entry[data-version-label="v2"]'
    )!;
    expect(
      currentRow.querySelector('[data-pf-testid="version-current-badge"]')
    ).not.toBeNull();
    expect(
      currentRow.querySelector(
        '[data-pf-testid="companion-version-restore-btn"]'
      )
    ).toBeNull();
    expect(contentHost.textContent).not.toContain("pre-rebuild");
    expect(contentHost.textContent).not.toContain("rebuild-v3");

    // 4. Non-current row single click opens inline confirm bar instead of immediate overwrite
    const oldRow = contentHost.querySelector<HTMLElement>(
      '.paperforge-version-entry[data-version-label="v1"]'
    )!;
    oldRow
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-version-restore-btn"]'
      )!
      .click();
    expect(versionsRestore).not.toHaveBeenCalled();
    const confirmBtn = contentHost.querySelector<HTMLButtonElement>(
      '[data-pf-testid="companion-version-restore-confirm"]'
    );
    expect(confirmBtn).not.toBeNull();
    confirmBtn!.click();
    await vi.waitFor(() => {
      expect(versionsRestore).toHaveBeenCalledWith("P1", "v1");
    });
  });

  it("uses aria-selected (not aria-pressed) on role=tab search mode buttons and registers search drawer + lightbox with LayerStack", () => {
    const layerStack = new LayerStack();
    const view = makeStatusView({
      app: {
        plugins: { plugins: { paperforge: { layerStack } } },
      },
      client: null,
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    view.renderSearchSection(host);

    const papersTab = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="dash-search-mode-papers"]'
    )!;
    const evidenceTab = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="dash-search-mode-toggle"]'
    )!;
    expect(papersTab.getAttribute("role")).toBe("tab");
    expect(papersTab.getAttribute("aria-selected")).toBe("true");
    expect(papersTab.hasAttribute("aria-pressed")).toBe(false);
    expect(evidenceTab.getAttribute("aria-selected")).toBe("false");
    expect(evidenceTab.hasAttribute("aria-pressed")).toBe(false);

    evidenceTab.click();
    expect(papersTab.getAttribute("aria-selected")).toBe("false");
    expect(evidenceTab.getAttribute("aria-selected")).toBe("true");

    // Search drawer registers & dismisses cleanly via LayerStack
    (
      view as unknown as { _setSearchOpen: (o: boolean) => void }
    )._setSearchOpen(true);
    expect(layerStack.topId()).toBe("companion:search-drawer");
    expect(layerStack.dismissTop()).toBe(true);
    expect(view._searchOpen).toBe(false);

    // Figure lightbox registers with LayerStack and does not bypass it on Escape
    (
      view as unknown as {
        _openFigureLightbox: (o: {
          imgSrc: string;
          caption: string;
          page: number;
          isTable: boolean;
        }) => void;
      }
    )._openFigureLightbox({
      imgSrc: "data:image/png;base64,iVBORw0KGgo=",
      caption: "Fig 1",
      page: 2,
      isTable: false,
    });
    expect(layerStack.topId()).toBe("companion:figure-lightbox");
    expect(layerStack.dismissTop()).toBe(true);
    expect(
      document.querySelector('[data-pf-testid="companion-figure-lightbox"]')
    ).toBeNull();
  });

  it("wires companion annotation deletion to ToastQueue Undo and restores via addAnnotation", async () => {
    const toastQueue = new ToastQueue();
    toastQueue.mount(document.body);
    const deleteAnnotation = vi.fn().mockResolvedValue({ ok: true });
    const addAnnotation = vi.fn().mockResolvedValue({
      ann_id: "ann-restored",
      page: 2,
      color: "yellow",
      exact_text: "Key finding quote",
    });
    const clientMock = {
      listAnnotations: vi.fn().mockResolvedValue([
        {
          ann_id: "ann-1",
          page: 2,
          color: "yellow",
          exact_text: "Key finding quote",
          comment: "Important",
        },
      ]),
      deleteAnnotation,
      addAnnotation,
    };
    const view = makeStatusView({
      app: {
        plugins: {
          plugins: {
            paperforge: {
              toastQueue,
              getClient: () => clientMock,
            },
          },
        },
      },
      client: clientMock,
    });
    view._currentPaperKey = "KEY_A";

    const panel = document.createElement("div");
    document.body.appendChild(panel);
    (
      view as unknown as {
        _renderCompanionAnnotationsLens: (el: HTMLElement, key: string) => void;
      }
    )._renderCompanionAnnotationsLens(panel, "KEY_A");

    await vi.waitFor(() => {
      expect(
        panel.querySelector('[data-pf-testid="companion-ann-delete"]')
      ).not.toBeNull();
    });

    panel
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="companion-ann-delete"]'
      )!
      .click();

    await vi.waitFor(() => {
      expect(deleteAnnotation).toHaveBeenCalledWith("KEY_A", "ann-1");
      expect(toastQueue.items().length).toBe(1);
    });
    expect(typeof toastQueue.items()[0].onUndo).toBe("function");
    toastQueue.items()[0].onUndo!();
    await vi.waitFor(() => {
      expect(addAnnotation).toHaveBeenCalledWith(
        "KEY_A",
        expect.objectContaining({ page: 2, exact_text: "Key finding quote" })
      );
    });
    toastQueue.destroy();
  });

  it("drops stale async responses for outline, figures, and relatedPapers when _currentPaperKey changes", async () => {
    let resolveBoard!: (v: unknown) => void;
    let resolveRelated!: (v: RelatedPapersResponseDto) => void;
    const clientMock = {
      paperBoard: vi.fn(
        () =>
          new Promise((res) => {
            resolveBoard = res;
          })
      ),
      relatedPapers: vi.fn(
        () =>
          new Promise<RelatedPapersResponseDto>((res) => {
            resolveRelated = res;
          })
      ),
    };
    const view = makeStatusView({ client: clientMock });

    view._currentPaperKey = "PAPER_A";
    const outlineHost = document.createElement("div");
    const figuresHost = document.createElement("div");
    const relatedHost = document.createElement("div");
    document.body.append(outlineHost, figuresHost, relatedHost);

    const viewAny = view as unknown as {
      _renderCompanionOutlineLens: (el: HTMLElement, key: string) => void;
      _renderPaperFiguresSection: (el: HTMLElement, key: string) => void;
      _renderRelatedPapersSection: (el: HTMLElement, key: string) => void;
      _relatedExpanded: boolean;
    };
    viewAny._relatedExpanded = true;
    viewAny._renderCompanionOutlineLens(outlineHost, "PAPER_A");
    viewAny._renderPaperFiguresSection(figuresHost, "PAPER_A");
    viewAny._renderRelatedPapersSection(relatedHost, "PAPER_A");

    // User switches to PAPER_B before PAPER_A RPCs resolve
    view._currentPaperKey = "PAPER_B";
    resolveBoard({
      tier1_inventory: {
        structure_tree: {
          nodes: [{ title: "Stale Section A", depth: 1, page: 1 }],
        },
        objects: [
          { id: "fig_1", kind: "figure", page: 1, caption: "Stale Fig A" },
        ],
      },
    });
    resolveRelated({
      center: {
        id: "PAPER_A",
        zotero_key: "PAPER_A",
        title: "Stale Center",
        is_center: true,
        score: 1,
      },
      related: [
        {
          zotero_key: "STALE_PEER",
          title: "Stale Related Paper",
          score: 0.9,
          primary_type: "semantic",
          relation_types: ["semantic"],
        },
      ],
      graph: { nodes: [], edges: [] },
      summary: {
        mode: "hybrid_centroid",
        candidate_count: 1,
        returned_count: 1,
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(outlineHost.textContent).not.toContain("Stale Section A");
    expect(figuresHost.textContent).not.toContain("Stale Fig A");
    expect(relatedHost.textContent).not.toContain("Stale Related Paper");
  });
});

describe("Wave 1/2/3 — Floating Orb, Spotlight, Fetch Drawer & Insert Cite (W1-11)", () => {
  it("provides semantic aria-label on all icon-only _capBtn capsule buttons and localizes Chrome institutional source", () => {
    setLanguage({} as never, "en");
    const classified = classifyFetchOutcome({
      ok: false,
      fetch: { status: "BLOCKED_BY_HOST" },
    });
    expect(classified.source).not.toContain("机构");
    expect(classified.source).toContain("Chrome");

    const host = document.createElement("div");
    document.body.appendChild(host);
    const orb = new PaperForgeFloatingOrb({
      container: host,
      isZh: () => false,
      getContextMode: () => "pdf",
      getToolboxBridge: () => ({
        getReaderAppearance: () => ({
          theme: "paper",
          scale: 1,
          surfaceMode: "pdf",
          setTheme: vi.fn(),
          setFitWidth: vi.fn(),
          stepZoom: vi.fn(),
          resetZoom: vi.fn(),
          toggleAnnotations: vi.fn(),
        }),
      }),
    });
    orb.openPopover("reader_appearance");
    const capBtns = Array.from(
      host.querySelectorAll<HTMLButtonElement>(".pf-orb-cap-btn")
    );
    expect(capBtns.length).toBeGreaterThan(0);
    for (const btn of capBtns) {
      expect(
        (btn.getAttribute("aria-label") || "").trim().length
      ).toBeGreaterThan(0);
    }
    orb.destroy();
  });

  it("distinguishes Spotlight deep search RPC error (with Retry) from empty results and adds <mark> highlights", async () => {
    let shouldFail = true;
    const nativeEmbedSearch = vi.fn(async () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("daemon connection refused");
      }
      return {
        hits: [
          {
            doc_id: "K1",
            text: "Pulsed electromagnetic fields accelerate tendon healing.",
            page: 4,
            metadata: { title: "Tendon Healing with PEMF" },
          },
        ],
      };
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const orb = new PaperForgeFloatingOrb({
      container: host,
      isZh: () => true,
      getClient: () => ({ nativeEmbedSearch }) as never,
      getSearchItems: () => [],
    });

    orb.openMorphSearch("@tendon");
    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-pf-testid="floating-orb-morph-error"]')
      ).not.toBeNull();
    });

    // Click Retry -> succeeds and renders <mark> highlight
    host
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-morph-retry"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(host.querySelectorAll("mark.pf-qs-hl").length).toBeGreaterThan(0);
    });
    expect(
      host.querySelector("mark.pf-qs-hl")?.textContent?.toLowerCase()
    ).toBe("tendon");
    orb.destroy();
  });

  it("supports keyboard ArrowUp/Down/Enter, stale-RPC guard, and try/catch in Insert Citation popup", async () => {
    let resolveFirst!: (items: unknown[]) => void;
    let callIdx = 0;
    const insertCitation = vi.fn(async () => undefined);
    const searchCitations = vi.fn((q: string) => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise<never[]>((res) => {
          resolveFirst = res as never;
        });
      }
      if (q === "fail") {
        return Promise.reject(new Error("rpc failed"));
      }
      return Promise.resolve([
        { key: "A1", title: "Alpha Study", year: "2024", citekey: "alpha2024" },
        { key: "B2", title: "Beta Study", year: "2025", citekey: "beta2025" },
      ]);
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const orb = new PaperForgeFloatingOrb({
      container: host,
      isZh: () => true,
      getContextMode: () => "writing",
      getToolboxBridge: () => ({
        searchCitations: searchCitations as never,
        insertCitation: insertCitation as never,
      }),
    });

    orb.openPopover("insert_cite");
    const input = host.querySelector<HTMLInputElement>(
      '[data-pf-testid="orb-cite-search-input"]'
    )!;
    // Trigger newer search before first resolves (stale-RPC guard)
    await (
      orb as unknown as { _runCitationSearch: (q: string) => Promise<void> }
    )._runCitationSearch("beta");
    resolveFirst([{ key: "STALE", title: "Stale Result" }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(host.textContent).not.toContain("Stale Result");
    expect(host.textContent).toContain("Beta Study");

    // ArrowDown -> selects Beta Study (idx 1), Enter inserts it
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
    );
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    await vi.waitFor(() => {
      expect(insertCitation).toHaveBeenCalledWith(
        expect.objectContaining({ key: "B2" }),
        "citekey"
      );
    });

    // Error handling with Retry
    orb.openPopover("insert_cite");
    await (
      orb as unknown as { _runCitationSearch: (q: string) => Promise<void> }
    )._runCitationSearch("fail");
    expect(
      host.querySelector('[data-pf-testid="orb-cite-error"]')
    ).not.toBeNull();
    orb.destroy();
  });

  it("supports Fetch drawer a11y labels, candidate keyboard nav, offline localPdfPath open button, and ocrBatch queue signature", async () => {
    const onOpenLocalPdf = vi.fn();
    const nativeFetchSearch = vi.fn(async () => ({
      hits: [
        { title: "Candidate One", doi: "10.1000/one", year: 2024 },
        { title: "Candidate Two", doi: "10.1000/two", year: 2025 },
      ],
    }));
    const nativeFetchRun = vi.fn(async () => ({
      ok: true,
      local_pdf_archived: true,
      local_pdf_path: "/tmp/archived-paper.pdf",
      fetch: {
        status: "FETCHED_OA",
        title: "Offline Archived Paper",
      },
    }));

    const host = document.createElement("div");
    document.body.appendChild(host);
    let ocrPhase = "uploading";
    const orb = new PaperForgeFloatingOrb({
      container: host,
      isZh: () => true,
      onOpenLocalPdf,
      getClient: () => ({ nativeFetchSearch, nativeFetchRun }) as never,
      getActivityProps: () => ({
        tasks: [
          {
            kind: "ocr",
            label: "OCR",
            jobId: "j1",
            ocrBatch: {
              completed: 0,
              active: 1,
              pending: 1,
              failed: 0,
              items: [{ key: "P1", title: "Paper 1", phase: ocrPhase }],
            },
          },
        ],
      }),
    });

    // 1. Queue signature reflects ocrBatch sub-item phase changes
    const sig1 = (
      orb as unknown as { _computeQueuePopoverSignature: () => string }
    )._computeQueuePopoverSignature();
    ocrPhase = "postprocessing";
    const sig2 = (
      orb as unknown as { _computeQueuePopoverSignature: () => string }
    )._computeQueuePopoverSignature();
    expect(sig1).not.toBe(sig2);

    // 2. Fetch drawer form labels
    orb.openPopover("fetch");
    const textarea = host.querySelector<HTMLTextAreaElement>(
      '[data-pf-testid="floating-orb-fetch-input"]'
    )!;
    const select = host.querySelector<HTMLSelectElement>(
      '[data-pf-testid="floating-orb-fetch-project"]'
    )!;
    expect((textarea.getAttribute("aria-label") || "").length).toBeGreaterThan(
      0
    );
    expect(select.id).toBeTruthy();
    const label = host.querySelector<HTMLLabelElement>(
      `label[for="${select.id}"]`
    );
    expect(label).not.toBeNull();

    // 3. Candidate listbox ArrowDown + Enter selection
    await (
      orb as unknown as {
        _runFetchCandidateSearch: (q: string) => Promise<void>;
      }
    )._runFetchCandidateSearch("Candidate");
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
    );
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
    );
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    await vi.waitFor(() => {
      expect(nativeFetchRun).toHaveBeenCalledWith(
        "10.1000/two",
        expect.anything()
      );
    });

    // 4. Offline archived state (localPdfPath without resolvedKey) renders Open local PDF button
    await vi.waitFor(() => {
      expect(
        host.querySelector(
          '[data-pf-testid="floating-orb-fetch-row-open-local-pdf"]'
        )
      ).not.toBeNull();
    });
    host
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-fetch-row-open-local-pdf"]'
      )!
      .click();
    expect(onOpenLocalPdf).toHaveBeenCalledWith("/tmp/archived-paper.pdf");
    orb.destroy();
  });
});

describe("Wave 2 — Activity Popover, Related Papers & All Modals (W2-03)", () => {
  it("routes activity alerts by source module, resumes both paused queues, exposes Cancel, and sets aria-pressed on filters", () => {
    expect(
      resolveActivityAlertModule({ id: "sync-1", message: "Zotero 同步失败" })
    ).toBe("zotero");
    expect(
      resolveActivityAlertModule({ id: "fetch-1", message: "WebVPN 过期" })
    ).toBe("fetch");
    expect(
      resolveActivityAlertModule({ id: "embed-1", message: "向量构建失败" })
    ).toBe("ocr");
    expect(
      resolveActivityAlertModule({ id: "ocr-1", message: "OCR 解析超时" })
    ).toBe("ocr");

    const host = document.createElement("div");
    const onOpenSettings = vi.fn();
    const onResumeEmbed = vi.fn();
    const onResumeOcr = vi.fn();
    const onCancelTask = vi.fn();

    // Dual paused state -> Resume All invokes both
    renderActivityPopover(host, {
      isZh: true,
      paperCount: 10,
      tasks: [],
      syncErrorMessage: null,
      ocrIncompleteCount: 0,
      embedPaused: true,
      ocrPaused: true,
      onResumeEmbed,
      onResumeOcr,
      feed: [
        { id: "ok", level: "info", message: "完成", at: Date.now() },
        {
          id: "sync-err",
          level: "error",
          source: "sync",
          message: "同步异常",
          at: Date.now(),
        },
        {
          id: "fetch-err",
          level: "warning",
          source: "fetch",
          message: "抓取拦截",
          at: Date.now(),
        },
      ],
      feedFilter: "all",
      onFeedFilterChange: vi.fn(),
      onPauseAll: vi.fn(),
      onPauseEmbed: vi.fn(),
      onPauseOcr: vi.fn(),
      onRepairOcr: vi.fn(),
      onSyncNow: vi.fn(),
      onClearFeed: vi.fn(),
      onOpenCompanion: vi.fn(),
      onOpenHub: vi.fn(),
      onOpenSettings,
    });

    const resumeAll = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pf-status-resume-all"]'
    )!;
    expect(resumeAll).not.toBeNull();
    resumeAll.click();
    expect(onResumeEmbed).toHaveBeenCalledTimes(1);
    expect(onResumeOcr).toHaveBeenCalledTimes(1);

    // Filter aria-pressed
    expect(
      host
        .querySelector('[data-pf-testid="pf-status-filter-all"]')
        ?.getAttribute("aria-pressed")
    ).toBe("true");
    expect(
      host
        .querySelector('[data-pf-testid="pf-status-filter-alerts"]')
        ?.getAttribute("aria-pressed")
    ).toBe("false");

    // Alert clicks route to zotero and fetch respectively
    host
      .querySelector<HTMLElement>(
        '.pf-act-feed-row[data-alert-module="zotero"]'
      )!
      .click();
    host
      .querySelector<HTMLElement>(
        '.pf-act-feed-row[data-alert-module="fetch"]'
      )!
      .click();
    expect(onOpenSettings).toHaveBeenNthCalledWith(1, "zotero");
    expect(onOpenSettings).toHaveBeenNthCalledWith(2, "fetch");

    // Active task renders single-task Cancel action
    renderActivityPopover(host, {
      isZh: true,
      paperCount: 10,
      tasks: [{ kind: "sync", label: "同步中", jobId: "job-sync-1" }],
      syncErrorMessage: null,
      ocrIncompleteCount: 0,
      embedPaused: false,
      feed: [],
      onCancelTask,
      onPauseAll: vi.fn(),
      onPauseEmbed: vi.fn(),
      onResumeEmbed: vi.fn(),
      onPauseOcr: vi.fn(),
      onRepairOcr: vi.fn(),
      onSyncNow: vi.fn(),
      onClearFeed: vi.fn(),
      onOpenCompanion: vi.fn(),
      onOpenHub: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    const cancelBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pf-status-cancel-sync"]'
    )!;
    expect(cancelBtn).not.toBeNull();
    cancelBtn.click();
    expect(onCancelTask).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "sync", jobId: "job-sync-1" })
    );
  });

  it("makes Related Papers SVG nodes keyboard accessible and hides raw L0/L0_unresolved enums", () => {
    const host = document.createElement("div");
    const onSelectPaper = vi.fn();
    const graph: RelatedPapersResponseDto = {
      center: {
        id: "C1",
        zotero_key: "C1",
        title: "Center",
        is_center: true,
        score: 1,
      },
      related: [
        {
          zotero_key: "R1",
          citation_key: "wang2025",
          title: "Keyboard Spoke Paper",
          year: 2025,
          score: 0.77,
          primary_type: "semantic",
          relation_types: ["semantic"],
          bridge_evidence: [
            {
              zotero_key: "R1",
              unit_id: "R1:u1",
              text: "Some bridge snippet",
              status: {
                structure_status: "resolved",
                asset_status: "not_applicable",
                grounding_status: "unresolved",
                localization_tier: "L0_unresolved",
                quality_hints: [],
              },
            },
          ],
        },
      ],
      graph: { nodes: [], edges: [] },
      summary: {
        mode: "hybrid_centroid",
        candidate_count: 1,
        returned_count: 1,
      },
    };

    renderRelatedPapersPanel(host, {
      data: graph,
      loading: false,
      error: null,
      selectedKey: null,
      onSelectPaper,
      onOpenRelatedNote: vi.fn(),
      onJumpToBridgeEvidence: vi.fn(),
    });

    const spoke = host.querySelector<SVGGElement>(
      '.pf-rel-node-spoke[data-key="R1"]'
    )!;
    expect(spoke.getAttribute("tabindex")).toBe("0");
    expect(spoke.getAttribute("role")).toBe("button");
    expect(spoke.getAttribute("aria-label")).toContain("Keyboard Spoke Paper");
    spoke.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    spoke.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true })
    );
    expect(onSelectPaper).toHaveBeenCalledTimes(2);
    expect(onSelectPaper).toHaveBeenCalledWith("R1");

    const tierEl = host.querySelector(".pf-rel-tier")!;
    expect(tierEl.textContent).not.toBe("L0");
    expect(tierEl.textContent).not.toBe("L0_unresolved");
  });

  it("hardens OrphanModal (unselected default, danger button without mod-cta, 2-step confirm, keep open on failure), SetupWizardModal A11y, and bilingual IssueDraft", async () => {
    const runAction = vi.fn().mockRejectedValue(new Error("permission denied"));
    const describeAction = vi.fn().mockResolvedValue({
      action_id: "library.prune",
      confirmation: "required",
    });
    const app = {
      plugins: {
        plugins: {
          paperforge: { getClient: () => ({ describeAction, runAction }) },
        },
      },
    } as never;

    const modal = new PaperForgeOrphanModal(
      app,
      [{ key: "O1", title: "Orphan One" }],
      "/vault",
      null
    );
    const closeSpy = vi.spyOn(modal, "close");
    modal.onOpen();

    // Default unselected
    const row = modal.contentEl.querySelector<HTMLElement>(
      ".paperforge-orphan-row"
    )!;
    expect(row.getAttribute("aria-checked")).toBe("false");
    const delBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="orphan-delete-btn"]'
    )!;
    expect(delBtn.classList.contains("mod-cta")).toBe(false);
    expect(delBtn.disabled).toBe(true);

    // Select 1 item -> click Delete -> shows inline confirm bar, does NOT call prune yet
    row.click();
    expect(delBtn.disabled).toBe(false);
    delBtn.click();
    expect(runAction).not.toHaveBeenCalled();

    const confirmBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="orphan-prune-confirm"]'
    )!;
    expect(confirmBtn).not.toBeNull();
    expect(confirmBtn.classList.contains("mod-cta")).toBe(false);

    // Confirm fails -> modal stays open for retry and displays inline alert
    confirmBtn.click();
    await vi.waitFor(() => {
      expect(runAction).toHaveBeenCalledTimes(1);
    });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(
      modal.contentEl
        .querySelector('[data-pf-testid="orphan-prune-error"]')
        ?.classList.contains("pf-is-hidden")
    ).toBe(false);
    modal.onClose();

    // SetupWizardModal A11y + focus restoration
    const triggerBtn = document.createElement("button");
    document.body.appendChild(triggerBtn);
    triggerBtn.focus();
    const wiz = new PaperForgeSetupWizardModal({} as never, {
      _renderSetupJourney: (el) => {
        el.createEl("h2", { text: "Setup" });
        el.createEl("button", { text: "Next" });
      },
      display: vi.fn(),
    });
    wiz.onOpen();
    expect(wiz.contentEl.getAttribute("role")).toBe("dialog");
    expect(wiz.contentEl.getAttribute("aria-modal")).toBe("true");
    wiz.onClose();
    expect(document.activeElement).toBe(triggerBtn);

    // Bilingual IssueDraft
    setLanguage({} as never, "zh");
    const zhDraft = buildRedactedDraft("ocr.failed", 3);
    expect(zhDraft.title).toContain("OCR 问题反馈");
    expect(zhDraft.body).toContain("诊断摘要");
    setLanguage({} as never, "en");
    const enDraft = buildRedactedDraft("ocr.failed", 3);
    expect(enDraft.title).toContain("OCR: ocr.failed");
    expect(enDraft.body).toContain("Diagnostic Summary");
  });

  it("blocks Esc & backdrop clicks during UpgradeModal _busy and localizes cleanup reasons & rollback error in EN/ZH", async () => {
    const plan: VaultUpgradePlanDto = {
      schema_version: 2,
      needs_upgrade: true,
      upgrade_state: "required",
      legacy_detected: true,
      recommended_action: "upgrade",
      auto_migrate_steps: [],
      cleanup_candidates: [
        {
          id: "cleanup.legacy_cache",
          path: ".paperforge/old_cache",
          bytes: 2048,
          reason: "Legacy stale cache directory",
        },
      ],
      blocking_issues: [],
      rollback_available: true,
    };
    const modal = new PaperForgeUpgradeModal(
      {} as never,
      {
        vaultUpgradeApply: vi.fn(() => new Promise(() => {})),
      } as never,
      plan
    );
    document.body.appendChild(modal.contentEl);
    modal.onOpen();
    expect(modal.contentEl.getAttribute("role")).toBe("dialog");
    expect(modal.contentEl.getAttribute("aria-modal")).toBe("true");

    // Simulate busy migration
    (modal as unknown as { _busy: boolean })._busy = true;
    const escEv = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    });
    document.dispatchEvent(escEv);
    expect(escEv.defaultPrevented).toBe(true);

    const bg = document.createElement("div");
    bg.className = "modal-bg";
    document.body.appendChild(bg);
    const clickEv = new MouseEvent("click", {
      cancelable: true,
      bubbles: true,
    });
    bg.dispatchEvent(clickEv);
    expect(clickEv.defaultPrevented).toBe(true);
    modal.onClose();

    // Chinese cleanup reason localization
    setLanguage({} as never, "zh");
    const maintHost = document.createElement("div");
    renderStorageMigrationMaintenanceSection(
      maintHost,
      {} as never,
      { vaultUpgradeRollback: vi.fn() } as never,
      { ...plan, needs_upgrade: false, rollback_available: true },
      vi.fn()
    );
    expect(
      maintHost.querySelector(".pf-upgrade-cleanup-reason")?.textContent
    ).toContain("旧版");
    expect(
      maintHost.querySelector('[data-pf-testid="vault-upgrade-rollback-btn"]')
    ).not.toBeNull();
  });

  it("guards empty versions array, requires inline confirm for resetLive, and adds keyboard navigation in VersionRestoreModal", async () => {
    // 1. Empty versions array does not throw TypeError
    const emptyModal = new VersionRestoreModal(
      {} as never,
      "K_EMPTY",
      [],
      "",
      "",
      vi.fn()
    );
    expect(() => emptyModal.onOpen()).not.toThrow();
    expect(emptyModal.contentEl.getAttribute("role")).toBe("dialog");
    emptyModal.onClose();

    // 2. Non-empty: sidebar ArrowDown + resetLive inline 2-step confirmation
    const resetLive = vi.fn().mockResolvedValue({
      intent: "versions-reset-live",
      key: "K1",
      source_path: "",
      target_path: "",
      provenance_cleared: true,
    });
    const modal = new VersionRestoreModal(
      {} as never,
      "K1",
      [
        {
          label: "v2",
          created_at: "2026-01-02T00:00:00Z",
          source: "ocr",
          fulltext_size: 1000,
        },
        {
          label: "v1",
          created_at: "2026-01-01T00:00:00Z",
          source: "ocr",
          fulltext_size: 900,
        },
      ],
      "v2",
      "",
      vi.fn(),
      undefined,
      resetLive,
      { v2: "B", v1: "A" }
    );
    document.body.appendChild(modal.contentEl);
    modal.onOpen();

    const firstEntry = modal.contentEl.querySelector<HTMLElement>(
      '.pf-vr-entry[data-idx="0"]'
    )!;
    expect(firstEntry.getAttribute("tabindex")).toBe("0");
    firstEntry.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
    );
    const secondEntry = modal.contentEl.querySelector<HTMLElement>(
      '.pf-vr-entry[data-idx="1"]'
    )!;
    expect(secondEntry.getAttribute("aria-selected")).toBe("true");

    // Click resetLive -> shows inline confirmation bar; does NOT execute immediately
    modal.contentEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="version-reset-live"]'
      )!
      .click();
    expect(resetLive).not.toHaveBeenCalled();
    const confirmReset = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="version-reset-live-confirm"]'
    )!;
    expect(confirmReset).not.toBeNull();
    confirmReset.click();
    await vi.waitFor(() => {
      expect(resetLive).toHaveBeenCalledTimes(1);
    });
    modal.onClose();
  });

  it("wires ResearchRecordModal, OcrPaperDiagnosticModal, and WelcomeModal A11y, LayerStack, error retry & unmount guards", async () => {
    // 1. ResearchRecordModal
    const layerStack = new LayerStack();
    const rrApp = {
      plugins: { plugins: { paperforge: { layerStack } } },
    } as never;
    const rrModal = new ResearchRecordModal(
      rrApp,
      {
        readingRecordSource: vi
          .fn()
          .mockRejectedValue(new Error("daemon shut down")),
      } as never,
      {
        id: "rec_internal_uuid_999",
        paper_id: "P1",
        excerpt: "Quote",
        usage: "Methods",
        record_status: "active",
        provenance: { status: "verified" },
        corrections: [],
      } as never,
      vi.fn(),
      vi.fn()
    );
    rrModal.onOpen();
    expect(rrModal.contentEl.getAttribute("role")).toBe("dialog");
    expect(rrModal.contentEl.getAttribute("aria-modal")).toBe("true");
    expect(layerStack.topId()).toBe("modal:research-record-detail");
    // Main heading hides internal record.id
    expect(rrModal.contentEl.querySelector("h2")?.textContent).not.toContain(
      "rec_internal_uuid_999"
    );
    rrModal.onClose();
    expect(layerStack.hasOpen()).toBe(false);

    // ResearchRecordCaptureModal onClose cleanup
    const capModal = new ResearchRecordCaptureModal(
      rrApp,
      {} as never,
      "P1",
      "",
      vi.fn()
    );
    capModal.onOpen();
    expect(capModal.contentEl.getAttribute("role")).toBe("dialog");
    capModal.onClose();
    expect(capModal.contentEl.innerHTML).toBe("");

    // 2. OcrPaperDiagnosticModal: formatHumanError + Retry + _closed guard + Base 6-state lexicon
    let attempt = 0;
    const diagModal = new OcrPaperDiagnosticModal({} as never, {
      paperKey: "P1",
      getClient: () =>
        ({
          queryOcrPapers: vi.fn(async () => {
            attempt += 1;
            if (attempt === 1) throw new Error("401 unauthorized");
            return [
              {
                key: "P1",
                title: "Aligned Paper",
                status: "done_incomplete",
                health: "incomplete",
                can_rebuild: true,
                recommended_action: "rebuild",
              },
            ];
          }),
        }) as never,
      onRerunOcr: vi.fn(),
    });
    diagModal.onOpen();
    await vi.waitFor(() => {
      expect(
        diagModal.contentEl.querySelector('[data-pf-testid="ocr-diag-retry"]')
      ).not.toBeNull();
    });
    diagModal.contentEl
      .querySelector<HTMLButtonElement>('[data-pf-testid="ocr-diag-retry"]')!
      .click();
    await vi.waitFor(() => {
      expect(diagModal.contentEl.textContent).toContain("部分解析");
    });
    diagModal.onClose();

    // 3. WelcomeModal A11y + focus return
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    const welcome = new PaperForgeWelcomeModal({} as never, { lang: "zh" });
    welcome.onOpen();
    expect(welcome.contentEl.getAttribute("role")).toBe("dialog");
    expect(welcome.contentEl.getAttribute("aria-modal")).toBe("true");
    welcome.onClose();
    expect(document.activeElement).toBe(opener);
  });
});

describe("Wave 3 — Quick Switcher, Citation Suggest & Evidence List (W3-01)", () => {
  it("shows loading state on QuickSwitcher cold start and aligns indexed_text_only to 已 OCR / OCR Done", () => {
    expect(
      formatQuickSwitcherStatusBadge(
        makeBaseRow({
          zotero_key: "X1",
          index_status: "indexed_text_only",
          ocr_status: "done",
        }),
        true
      )?.text
    ).toBe("已 OCR");
    expect(
      formatQuickSwitcherStatusBadge(
        makeBaseRow({
          zotero_key: "X1",
          index_status: "indexed_text_only",
          ocr_status: "done",
        }),
        false
      )?.text
    ).toBe("OCR Done");

    const coldModal = new PaperForgeQuickSwitcherModal(
      {} as never,
      {
        getBaseSnapshotCache: () => null,
        refreshBaseSnapshot: () => new Promise(() => {}),
        openPaperPdf: vi.fn(async () => undefined),
        openPaperSplitReading: vi.fn(async () => undefined),
      },
      "open"
    );
    coldModal.onOpen();
    const suggestions = coldModal.getSuggestions("");
    expect(suggestions).toHaveLength(1);
    expect(isLoadingSuggestion(suggestions[0])).toBe(true);
    const el = document.createElement("div");
    coldModal.renderSuggestion(suggestions[0], el);
    expect(el.getAttribute("data-pf-testid")).toBe("qs-loading-item");
  });

  it("highlights matched terms with <mark> and shows error hint on CitationSuggest cold-start failure", async () => {
    const failingSuggest = new PaperForgeCitationSuggest({} as never, {
      getBaseSnapshotCache: () => null,
      refreshBaseSnapshot: vi
        .fn()
        .mockRejectedValue(new Error("daemon unreachable")),
    });
    const errRows = await failingSuggest.getSuggestions({
      query: "smith",
    } as never);
    expect(errRows).toHaveLength(1);
    expect(errRows[0].zotero_key).toBe(CITATION_ERROR_KEY);

    const okSuggest = new PaperForgeCitationSuggest({} as never, {
      getBaseSnapshotCache: () => ({
        generated_at: "2026-01-01T00:00:00Z",
        row_count: 1,
        rows: {
          P1: makeBaseRow({
            zotero_key: "P1",
            citation_key: "smith2024",
            title: "Tendon Matrix Synthesis",
            first_author: "Smith",
          }),
        },
      }),
    });
    const hits = await okSuggest.getSuggestions({ query: "tendon" } as never);
    expect(hits).toHaveLength(1);
    const el = document.createElement("div");
    okSuggest.renderSuggestion(hits[0], el);
    expect(el.querySelector("mark.pf-qs-hl")?.textContent?.toLowerCase()).toBe(
      "tendon"
    );
  });

  it("localizes Evidence comparison Markdown headers and catches clipboard write rejections", async () => {
    const sampleHit: NormalizedEvidenceHit = {
      unitId: "u1",
      paperKey: "P1",
      title: "Sample Paper",
      firstAuthor: "Chen",
      year: "2025",
      journal: "Nature",
      evidenceType: "body",
      sectionBreadcrumb: "Results",
      objectLabel: "",
      page: 3,
      excerpt: "Statistically significant improvement.",
      matchedSnippet: "",
      localizationTier: "L3_exact",
      assetStatus: "ready",
      score: 0.9,
      channels: ["semantic"],
      raw: {} as never,
    };

    const zhMd = formatCollectedComparisonMarkdown(
      [sampleHit],
      () => null,
      "zh"
    );
    expect(zhMd).toContain("| 论文 / 来源 | 章节与定位 | 关键证据 |");
    const enMd = formatCollectedComparisonMarkdown(
      [sampleHit],
      () => null,
      "en"
    );
    expect(enMd).toContain(
      "| Paper / Source | Section & Location | Key Evidence |"
    );

    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    expect(await copyEvidenceClipboard("hello")).toBe(false);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    expect(await copyEvidenceClipboard("hello")).toBe(true);
    Object.defineProperty(navigator, "clipboard", {
      value: origClipboard,
      configurable: true,
    });
  });
});
