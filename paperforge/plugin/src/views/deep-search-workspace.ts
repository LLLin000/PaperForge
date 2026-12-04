import { ItemView, Notice, WorkspaceLeaf } from "obsidian";
import type {
  PaperForgeClient,
  RelatedPapersResponseDto,
} from "../client/paperforge-client";
import { t } from "../i18n";
import {
  formatCollectedComparisonMarkdown,
  formatEvidenceCitation,
  getExactFocusRects,
  normalizeEvidenceHit,
  renderEvidenceList,
  type EvidenceFilterKind,
  type NormalizedEvidenceHit,
} from "./evidence-list";
import {
  DeepSearchSessionStore,
  type WorkspaceInspectorTab,
} from "./deep-search-session";
import { renderRelatedPapersPanel } from "./related-papers";
import { setPfIcon } from "./icons";

export const DEEP_SEARCH_WORKSPACE_VIEW_TYPE =
  "paperforge-deep-search-workspace";

export interface DeepSearchWorkspaceDeps {
  getClient: () => PaperForgeClient | null;
  getSession: () => DeepSearchSessionStore;
  openPaperPdf?: (
    paperKey: string,
    opts?: { page?: number; focusRects?: number[][]; focusLabel?: string }
  ) => Promise<void>;
  openPaperSplitReading?: (
    paperKey: string,
    notePath?: string,
    opts?: { page?: number; focusRects?: number[][]; focusLabel?: string }
  ) => Promise<void>;
  openPaperNote?: (
    notePath: string | null,
    paperKey: string,
    mod: boolean
  ) => Promise<void>;
  resolveNotePath?: (paperKey: string) => string | null;
}

export class PaperForgeDeepSearchWorkspaceView extends ItemView {
  private _deps: DeepSearchWorkspaceDeps;
  private _inputEl: HTMLInputElement | null = null;
  private _listColEl: HTMLElement | null = null;
  private _inspectorColEl: HTMLElement | null = null;
  private _basketCountEl: HTMLElement | null = null;
  private _loading = false;
  private _loadingMore = false;
  private _errorMsg: string | null = null;
  private _relatedCache = new Map<string, RelatedPapersResponseDto>();
  private _relatedLoading = false;
  private _relatedError: string | null = null;
  private _selectedRelatedKey: string | null = null;
  private _unsubSession: (() => void) | null = null;
  private _generation = 0;

  constructor(leaf: WorkspaceLeaf, deps: DeepSearchWorkspaceDeps) {
    super(leaf);
    this._deps = deps;
  }

  getViewType(): string {
    return DEEP_SEARCH_WORKSPACE_VIEW_TYPE;
  }

  getDisplayText(): string {
    return t("ws_title");
  }

  getIcon(): string {
    return "search";
  }

  async onOpen(): Promise<void> {
    this._unsubSession?.();
    this._unsubSession = this._deps
      .getSession()
      .onChange(() => this._renderBody());
    this.render();
  }

  async onClose(): Promise<void> {
    this._unsubSession?.();
    this._unsubSession = null;
  }

  setActiveTab(tab: WorkspaceInspectorTab): void {
    const session = this._deps.getSession();
    session.state.activeTab = tab;
    this._renderInspector();
  }

  render(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("pf-dsw-root");

    const session = this._deps.getSession();
    const topbar = root.createDiv({ cls: "pf-dsw-topbar" });

    // Mode switch
    const seg = topbar.createDiv({ cls: "pf-search-mode-segmented" });
    const evBtn = seg.createEl("button", {
      cls: `pf-search-seg-btn${session.state.mode === "evidence" ? " is-active" : ""}`,
      text: t("search_tab_evidence"),
      attr: { type: "button", "data-pf-testid": "dsw-mode-evidence" },
    });
    const paperBtn = seg.createEl("button", {
      cls: `pf-search-seg-btn${session.state.mode === "papers" ? " is-active" : ""}`,
      text: t("search_tab_papers"),
      attr: { type: "button", "data-pf-testid": "dsw-mode-papers" },
    });
    evBtn.addEventListener("click", () => {
      session.state.mode = "evidence";
      session.state.pinnedDeep = true;
      this.render();
      if ((this._inputEl?.value || "").trim()) void this.runSearch();
    });
    paperBtn.addEventListener("click", () => {
      session.state.mode = "papers";
      session.state.pinnedDeep = false;
      this.render();
      if ((this._inputEl?.value || "").trim()) void this.runSearch();
    });

    // Search input
    this._inputEl = topbar.createEl("input", {
      cls: "pf-dsw-input",
      attr: {
        type: "text",
        placeholder:
          session.state.mode === "evidence"
            ? t("search_placeholder_evidence")
            : t("search_placeholder_papers"),
      },
    }) as HTMLInputElement;
    this._inputEl.value = session.state.query;
    this._inputEl.addEventListener("input", () => {
      session.state.query = this._inputEl?.value ?? "";
    });
    this._inputEl.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void this.runSearch();
      }
    });

    const searchBtn = topbar.createEl("button", {
      cls: "mod-cta pf-dsw-search-btn",
      text: t("dash_search"),
      attr: { type: "button", "data-pf-testid": "dsw-run-search" },
    });
    searchBtn.addEventListener("click", () => void this.runSearch());

    // Basket counter shortcut
    this._basketCountEl = topbar.createEl("button", {
      cls: "pf-dsw-basket-pill",
      text: t("ev_basket_summary").replace(
        "{n}",
        String(session.collected.size)
      ),
      attr: { type: "button", "data-pf-testid": "dsw-basket-pill" },
    });
    this._basketCountEl.addEventListener("click", () => {
      this.setActiveTab("compare");
    });

    const body = root.createDiv({ cls: "pf-dsw-body" });
    this._listColEl = body.createDiv({ cls: "pf-dsw-list-col" });
    this._inspectorColEl = body.createDiv({ cls: "pf-dsw-inspector-col" });

    this._renderBody();
  }

  async runSearch(): Promise<void> {
    const session = this._deps.getSession();
    const raw = (this._inputEl?.value ?? session.state.query).trim();
    session.state.query = raw;
    if (!raw) return;

    const isDeep =
      session.state.mode === "evidence" ||
      session.state.pinnedDeep ||
      raw.startsWith("@");
    const cleanQuery = raw.replace(/^@\s*/, "").trim();
    if (!cleanQuery) return;

    const client = this._deps.getClient();
    if (!client) {
      this._errorMsg = t("runtime_not_available") || "Backend unavailable";
      this._renderBody();
      return;
    }

    const gen = ++this._generation;
    this._loading = true;
    this._errorMsg = null;
    this._renderList();

    try {
      const results = isDeep
        ? await client.retrieve(cleanQuery, {
            deep: true,
            limit: 10,
            evidenceType: session.state.filter,
          })
        : await client.search(cleanQuery);
      if (gen !== this._generation) return;
      session.state.mode = isDeep ? "evidence" : "papers";
      session.state.results = results;
      session.state.hasMore = isDeep && results.length >= 10;
      const firstHit = isDeep ? normalizeEvidenceHit(results[0]) : null;
      session.state.selectedUnitId = firstHit ? firstHit.unitId : null;
    } catch (err: unknown) {
      if (gen !== this._generation) return;
      this._errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (gen === this._generation) {
        this._loading = false;
        this._renderBody();
      }
    }
  }

  private async _loadMore(): Promise<void> {
    const session = this._deps.getSession();
    const client = this._deps.getClient();
    const cleanQuery = session.state.query.replace(/^@\s*/, "").trim();
    if (!client || !cleanQuery || this._loadingMore) return;
    this._loadingMore = true;
    this._renderList();
    try {
      const existing = session.state.results ?? [];
      const more = await client.retrieve(cleanQuery, {
        deep: true,
        limit: 10,
        offset: existing.length,
        evidenceType: session.state.filter,
      });
      const seen = new Set(
        existing
          .map((r) => normalizeEvidenceHit(r)?.unitId)
          .filter((x): x is string => Boolean(x))
      );
      const merged = [...existing];
      for (const item of more) {
        const hit = normalizeEvidenceHit(item);
        if (hit && !seen.has(hit.unitId)) {
          seen.add(hit.unitId);
          merged.push(item);
        }
      }
      session.state.results = merged;
      session.state.hasMore = more.length >= 10;
    } finally {
      this._loadingMore = false;
      this._renderBody();
    }
  }

  private _renderBody(): void {
    const session = this._deps.getSession();
    if (this._basketCountEl) {
      this._basketCountEl.setText(
        t("ev_basket_summary").replace("{n}", String(session.collected.size))
      );
    }
    this._renderList();
    this._renderInspector();
  }

  private _resolveHitNotePath(hit: NormalizedEvidenceHit): string | null {
    return (
      hit.mainNotePath ||
      hit.notePath ||
      this._deps.resolveNotePath?.(hit.paperKey) ||
      null
    );
  }

  private _renderList(): void {
    if (!this._listColEl) return;
    this._listColEl.empty();
    const session = this._deps.getSession();

    if (this._loading) {
      const loadingEl = this._listColEl.createDiv({
        cls: "paperforge-search-loading",
      });
      loadingEl.createDiv({
        cls: "pf-search-loading-title",
        text: t("retrieval_searching_deep"),
      });
      loadingEl.createDiv({
        cls: "pf-search-loading-hint",
        text: t("retrieval_searching_deep_hint"),
      });
      return;
    }

    if (this._errorMsg) {
      this._listColEl.createDiv({
        cls: "paperforge-search-error",
        text: this._errorMsg,
      });
      return;
    }

    const results = session.state.results;
    if (!results) {
      this._listColEl.createDiv({
        cls: "paperforge-search-empty",
        text: t("retrieval_search_idle_hint"),
      });
      return;
    }

    if (session.state.mode === "papers") {
      if (results.length === 0) {
        this._listColEl.createDiv({
          cls: "paperforge-search-empty",
          text: t("retrieval_empty"),
        });
        return;
      }
      for (const raw of results) {
        const rec = raw as Record<string, unknown>;
        const card = this._listColEl.createDiv({
          cls: "paperforge-search-result-card",
        });
        card.createDiv({
          cls: "paperforge-search-result-title",
          text: String(rec.title || rec.file_name || rec.zotero_key || ""),
        });
        const meta = [rec.first_author, rec.year, rec.journal]
          .filter(Boolean)
          .join(" · ");
        if (meta) {
          card.createDiv({ cls: "paperforge-search-result-meta", text: meta });
        }
        card.addEventListener("click", () => {
          const path =
            typeof rec.main_note_path === "string"
              ? rec.main_note_path
              : typeof rec.note_path === "string"
                ? rec.note_path
                : null;
          void this._deps.openPaperNote?.(
            path,
            String(rec.zotero_key || ""),
            false
          );
        });
      }
      return;
    }

    const hits = results
      .map((r) => normalizeEvidenceHit(r))
      .filter((x): x is NormalizedEvidenceHit => x !== null);
    const activeIndex = hits.findIndex(
      (h) => h.unitId === session.state.selectedUnitId
    );

    renderEvidenceList(this._listColEl, {
      results,
      query: session.state.query,
      activeIndex,
      filter: session.state.filter,
      scopePaperKey: null,
      scopePaperOnly: false,
      hasMore: session.state.hasMore,
      loadingMore: this._loadingMore,
      alwaysShowFilter: true,
      collectedUnitIds: session.getCollectedIds(),
      resolveNotePath: (hit) => this._resolveHitNotePath(hit),
      onSelectCard: (hit) => {
        session.state.selectedUnitId = hit.unitId;
        session.state.activeTab = "detail";
        this._renderBody();
      },
      onToggleCollect: (hit) => {
        session.toggleCollect(hit);
      },
      onJumpToPdf: (hit) => {
        if (!hit.paperKey) return;
        void this._deps.openPaperPdf?.(hit.paperKey, {
          page: hit.page ?? undefined,
          focusRects: getExactFocusRects(hit),
          focusLabel:
            hit.objectLabel ||
            hit.sectionBreadcrumb ||
            (hit.page !== null ? `p.${hit.page}` : undefined),
        });
      },
      onOpenSplit: (hit, resolvedPath) => {
        if (!hit.paperKey) return;
        void this._deps.openPaperSplitReading?.(
          hit.paperKey,
          resolvedPath || undefined,
          hit.page !== null
            ? {
                page: hit.page,
                focusRects: getExactFocusRects(hit),
                focusLabel:
                  hit.objectLabel || hit.sectionBreadcrumb || `p.${hit.page}`,
              }
            : undefined
        );
      },
      onOpenNote: (hit, resolvedPath, mod) => {
        void this._deps.openPaperNote?.(resolvedPath, hit.paperKey, mod);
      },
      onExploreRelated: (hit) => {
        session.state.selectedUnitId = hit.unitId;
        session.state.activeTab = "related";
        this._renderInspector();
        void this._loadRelatedForKey(hit.paperKey);
      },
      onCopyCitation: (hit, resolvedPath) => {
        const cite = formatEvidenceCitation(hit, resolvedPath);
        if (
          typeof navigator !== "undefined" &&
          navigator.clipboard?.writeText
        ) {
          void navigator.clipboard.writeText(cite).catch(() => undefined);
        }
        new Notice(t("ev_citation_copied"), 2500);
      },
      onFilterChange: (nextFilter: EvidenceFilterKind) => {
        session.state.filter = nextFilter;
        void this.runSearch();
      },
      onLoadMore: () => {
        void this._loadMore();
      },
    });
  }

  private async _loadRelatedForKey(paperKey: string): Promise<void> {
    if (!paperKey || this._relatedCache.has(paperKey)) return;
    const client = this._deps.getClient();
    if (!client) return;
    this._relatedLoading = true;
    this._relatedError = null;
    this._renderInspector();
    try {
      const data = await client.relatedPapers(paperKey, { limit: 10 });
      this._relatedCache.set(paperKey, data);
    } catch (err: unknown) {
      this._relatedError = err instanceof Error ? err.message : String(err);
    } finally {
      this._relatedLoading = false;
      this._renderInspector();
    }
  }

  private _getSelectedHit(): NormalizedEvidenceHit | null {
    const session = this._deps.getSession();
    const results = session.state.results ?? [];
    for (const raw of results) {
      const hit = normalizeEvidenceHit(raw);
      if (hit && hit.unitId === session.state.selectedUnitId) {
        return hit;
      }
    }
    return results.length > 0 ? normalizeEvidenceHit(results[0]) : null;
  }

  private _renderInspector(): void {
    if (!this._inspectorColEl) return;
    this._inspectorColEl.empty();
    const session = this._deps.getSession();
    const tab = session.state.activeTab;

    const tabsBar = this._inspectorColEl.createDiv({ cls: "pf-dsw-tabs" });
    const tabSpecs: Array<{ id: WorkspaceInspectorTab; label: string }> = [
      { id: "detail", label: t("ws_tab_detail") },
      {
        id: "compare",
        label: t("ws_tab_compare").replace(
          "{n}",
          String(session.collected.size)
        ),
      },
      { id: "related", label: t("ws_tab_related") },
    ];
    for (const sp of tabSpecs) {
      const btn = tabsBar.createEl("button", {
        cls: `pf-dsw-tab-btn${tab === sp.id ? " is-active" : ""}`,
        text: sp.label,
        attr: { type: "button", "data-pf-testid": `dsw-tab-${sp.id}` },
      });
      btn.addEventListener("click", () => {
        session.state.activeTab = sp.id;
        this._renderInspector();
        if (sp.id === "related") {
          const hit = this._getSelectedHit();
          if (hit?.paperKey) void this._loadRelatedForKey(hit.paperKey);
        }
      });
    }

    const panel = this._inspectorColEl.createDiv({ cls: "pf-dsw-panel" });
    if (tab === "compare") {
      this._renderCompareTab(panel);
      return;
    }

    const selected = this._getSelectedHit();
    if (!selected) {
      panel.createDiv({
        cls: "pf-dsw-empty",
        text: t("ws_select_prompt"),
      });
      return;
    }

    if (tab === "related") {
      const cached = this._relatedCache.get(selected.paperKey) ?? null;
      if (!cached && !this._relatedLoading && !this._relatedError) {
        void this._loadRelatedForKey(selected.paperKey);
      }
      renderRelatedPapersPanel(panel, {
        data: cached,
        loading: this._relatedLoading,
        error: this._relatedError,
        selectedKey: this._selectedRelatedKey,
        onSelectPaper: (k) => {
          this._selectedRelatedKey = k;
          this._renderInspector();
        },
        onOpenRelatedNote: (paper) => {
          void this._deps.openPaperNote?.(null, paper.zotero_key, false);
        },
        onJumpToBridgeEvidence: (paper, ev) => {
          const page = ev.pdf_anchor?.page ?? undefined;
          const rects = ev.pdf_anchor?.rects;
          const q = String(
            (ev.pdf_anchor as { quality?: unknown } | undefined)?.quality ?? ""
          ).toLowerCase();
          const isExact =
            ev.localization_tier === "L3_exact" &&
            q !== "candidate" &&
            q !== "coarse" &&
            q !== "page_only";
          void this._deps.openPaperPdf?.(paper.zotero_key, {
            page,
            focusRects:
              isExact && rects && rects.length > 0 ? rects : undefined,
            focusLabel:
              ev.section_title ||
              (page !== undefined ? `p.${page}` : undefined),
          });
        },
        onRetry: () => {
          this._relatedCache.delete(selected.paperKey);
          void this._loadRelatedForKey(selected.paperKey);
        },
      });
      return;
    }

    // Detail tab
    const head = panel.createDiv({ cls: "pf-dsw-detail-head" });
    head.createEl("h4", { text: selected.title });
    const metaText = [
      selected.firstAuthor,
      selected.year,
      selected.journal,
      selected.sectionBreadcrumb || selected.objectLabel,
      selected.page !== null ? `p.${selected.page}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    if (metaText) {
      head.createDiv({ cls: "pf-dsw-detail-meta", text: metaText });
    }
    panel.createDiv({
      cls: "pf-dsw-detail-excerpt",
      text: selected.excerpt,
    });
    const actRow = panel.createDiv({ cls: "pf-dsw-detail-actions" });
    if (selected.page !== null) {
      const pdfBtn = actRow.createEl("button", {
        cls: "mod-cta",
        text: t("ev_action_jump_pdf"),
        attr: { type: "button" },
      });
      pdfBtn.addEventListener("click", () => {
        void this._deps.openPaperPdf?.(selected.paperKey, {
          page: selected.page ?? undefined,
          focusRects: getExactFocusRects(selected),
          focusLabel: selected.sectionBreadcrumb || selected.objectLabel,
        });
      });
    }
    const splitBtn = actRow.createEl("button", {
      text: t("ev_action_split"),
      attr: { type: "button" },
    });
    splitBtn.addEventListener("click", () => {
      const resolvedPath = this._resolveHitNotePath(selected);
      void this._deps.openPaperSplitReading?.(
        selected.paperKey,
        resolvedPath || undefined,
        selected.page !== null
          ? {
              page: selected.page,
              focusRects: getExactFocusRects(selected),
              focusLabel: selected.sectionBreadcrumb || selected.objectLabel,
            }
          : undefined
      );
    });
    const isCollected = session.collected.has(selected.unitId);
    const collectBtn = actRow.createEl("button", {
      text: isCollected ? t("ev_action_collected") : t("ev_action_collect"),
      attr: { type: "button" },
    });
    collectBtn.addEventListener("click", () => {
      session.toggleCollect(selected);
    });
  }

  private _renderCompareTab(panel: HTMLElement): void {
    const session = this._deps.getSession();
    const items = session.getCollectedList();
    if (items.length === 0) {
      panel.createDiv({
        cls: "pf-dsw-empty",
        text: t("ws_compare_empty"),
      });
      return;
    }

    const toolbar = panel.createDiv({ cls: "pf-dsw-compare-toolbar" });
    const copyBtn = toolbar.createEl("button", {
      cls: "mod-cta",
      text: t("ev_basket_copy_md"),
      attr: { type: "button", "data-pf-testid": "dsw-copy-compare-md" },
    });
    copyBtn.addEventListener("click", () => {
      const md = formatCollectedComparisonMarkdown(items, (h) =>
        this._resolveHitNotePath(h)
      );
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(md).catch(() => undefined);
      }
      new Notice(t("ev_basket_copied"), 2500);
    });
    const clearBtn = toolbar.createEl("button", {
      text: t("ev_basket_clear"),
      attr: { type: "button", "data-pf-testid": "dsw-clear-compare" },
    });
    clearBtn.addEventListener("click", () => session.clearCollected());

    const grid = panel.createDiv({ cls: "pf-dsw-compare-grid" });
    for (const hit of items) {
      const card = grid.createDiv({
        cls: "pf-dsw-compare-card",
        attr: { "data-pf-testid": "dsw-compare-card" },
      });
      const head = card.createDiv({ cls: "pf-dsw-compare-head" });
      head.createSpan({
        cls: "pf-dsw-compare-paper",
        text: `${[hit.firstAuthor, hit.year].filter(Boolean).join(" ") || hit.paperKey} · ${hit.sectionBreadcrumb || hit.objectLabel || ""}`,
      });
      const rmBtn = head.createEl("button", {
        cls: "pf-dsw-compare-rm",
        attr: { type: "button", title: "Remove" },
      });
      setPfIcon(rmBtn, "x", 12);
      rmBtn.addEventListener("click", () =>
        session.removeCollected(hit.unitId)
      );

      card.createDiv({
        cls: "pf-dsw-compare-title",
        text: hit.title,
      });
      card.createDiv({
        cls: "pf-dsw-compare-excerpt",
        text: hit.excerpt,
      });
    }
  }
}
