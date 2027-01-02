import {
  ItemView,
  WorkspaceLeaf,
  MarkdownRenderer,
  Modal,
  App,
  TFile,
  Platform,
  Scope,
} from "obsidian";
import { pfNotify } from "../services/notify";
import {
  formatReadingProgressLabel,
  getReadingProgress,
} from "../services/reading-progress";
import * as fs from "fs";
import * as path from "path";
import {
  VIEW_TYPE_PAPERFORGE,
  VIEW_TYPE_PAPERFORGE_PDF,
  ACTIONS,
  ActionDef,
  PaperForgeSettings,
  PF_ICON_ID,
  isPaperMissingPdf,
  patchEntryWorkflowState,
} from "../constants";
import { getActiveLang, t } from "../i18n";

export interface NormalizedRelevanceBadge {
  pct: number;
  label: string;
  tier: "high" | "medium" | "low";
  rawTitle: string;
}

/**
 * Normalize raw SQLite FTS5 negative BM25 scores (e.g. -10.46) or positive
 * cosine/hybrid scores into a calm 0–99% human-readable relevance meter.
 */
export function formatNormalizedRelevance(
  rawScore: unknown,
  isZh = false
): NormalizedRelevanceBadge | null {
  const num = typeof rawScore === "number" ? rawScore : Number(rawScore);
  if (!Number.isFinite(num)) return null;
  let pct: number;
  if (num < 0) {
    // SQLite FTS5 bm25(): more negative = stronger match
    const mag = Math.abs(num);
    pct = Math.max(
      15,
      Math.min(99, Math.round((1 - Math.exp(-mag / 6.5)) * 100))
    );
  } else if (num <= 1) {
    pct = Math.max(10, Math.min(99, Math.round(num * 100)));
  } else {
    pct = Math.max(
      15,
      Math.min(99, Math.round((1 - Math.exp(-num / 6.5)) * 100))
    );
  }
  const tier: "high" | "medium" | "low" =
    pct >= 75 ? "high" : pct >= 45 ? "medium" : "low";
  const tierLabel = isZh
    ? tier === "high"
      ? "高相关"
      : tier === "medium"
        ? "相关"
        : "参考"
    : tier === "high"
      ? "High"
      : tier === "medium"
        ? "Match"
        : "Related";
  return {
    pct,
    label: `${pct}%`,
    tier,
    rawTitle: `${tierLabel} · ${pct}% (raw ${num.toFixed(3)})`,
  };
}

/**
 * Build an MCP-first deep-reading prompt that works across Claude Code,
 * Claude Desktop, Cursor, OpenCode, Codex, and Antigravity without relying
 * on legacy slash commands like /pf-deep.
 */
export function buildMcpDeepReadPrompt(
  paperKey: string,
  title?: string
): string {
  const safeKey = String(paperKey || "").trim();
  const titleHint = title ? ` ("${String(title).trim().slice(0, 120)}")` : "";
  return `Deep read paper ${safeKey}${titleHint} using PaperForge MCP (paperforge_deep_read / paperforge_paper_board / paperforge_read_paper): run a 3-pass critical appraisal, refine Living Memory facets via paperforge_memory_refine, and record verified reading-log evidence.`;
}
import type { ActiveBackgroundTask } from "../main";
import { formatHumanError } from "../services/feedback";
import { classifyError } from "../services/python-bridge";
import { getDisclosureState, toggleDisclosureState } from "../utils/disclosure";
import {
  checkOrphanState,
  installModalA11y,
  type ModalA11yHandle,
} from "./modals";
import { orchestrateFromSync } from "../services/next-actions-bridge";
import {
  type BaseTableSnapshotDto,
  type MemoryHistoryEntryDto,
  type PaperMemoryCardDto,
  type PaperVersionInfoDTO,
  type RelatedPapersResponseDto,
  type RetrievalMetaDto,
  type VersionEntryDTO,
  type VaultUpgradePlanDto,
} from "../client/paperforge-client";
import { diffFulltext } from "../services/version-diff";
import {
  bindObsidianHoverPreview,
  formatCanonicalIndexStatusLabel,
  isCanonicalFetchLoginWall,
  isCanonicalFetchSuccess,
  openUnifiedPaperContextMenu,
  openVaultFileSafely,
  type CanonicalIndexStatus,
} from "./paper-interactions";
import { LAYER_PRIORITY } from "../uikit/layer-stack";
import { VersionRestoreModal } from "./version-restore-modal";
import {
  rejectionCode,
  rejectionData,
  traceConsoleError,
} from "../client/trace";
import type { PaperForgeClient } from "../client";
import { ResearchRecordModal } from "./research-record";
import { createPfIconBtn, setPfIcon, type PfIconName } from "./icons";
import { renderUpgradeAvailableBanner } from "./upgrade-modal";
import {
  copyEvidenceClipboard,
  evidenceCollectKey,
  formatCollectedComparisonMarkdown,
  formatEvidenceCitation,
  getExactFocusRects,
  renderEvidenceList,
  type EvidenceFilterKind,
  type NormalizedEvidenceHit,
} from "./evidence-list";
import { DeepSearchSessionStore } from "./deep-search-session";
import { renderRelatedPapersPanel } from "./related-papers";

function formatTechnicalHealthLabel(raw: unknown, isZh: boolean): string {
  const s = String(raw ?? "").trim();
  if (!s) return "\u2014";
  const key = s.toLowerCase();
  const map: Record<string, [string, string]> = {
    ok: ["正常", "Healthy"],
    healthy: ["正常", "Healthy"],
    ready: ["就绪", "Ready"],
    green: ["正常", "Healthy"],
    present: ["已关联", "Available"],
    valid: ["正常", "Valid"],
    missing: ["缺失", "Missing"],
    missing_pdf: ["无 PDF", "No PDF"],
    no_pdf: ["无 PDF", "No PDF"],
    nopdf: ["无 PDF", "No PDF"],
    corrupt: ["文件损坏", "Corrupted"],
    unreadable: ["无法读取", "Unreadable"],
    outdated: ["可本地升级", "Upgrade available"],
    stale: ["可本地升级", "Needs refresh"],
    incomplete: ["待修复", "Needs Repair"],
    degraded: ["待修复", "Needs Repair"],
    conflict: ["源文件冲突", "Source conflict"],
    source_conflict: ["源文件冲突", "Source conflict"],
    quarantined: ["已隔离", "Quarantined"],
    pending: ["待处理", "Pending"],
    not_applicable: ["无附件", "Not applicable"],
    none: ["无", "None"],
    unknown: ["未知", "Unknown"],
  };
  const hit = map[key];
  return hit ? hit[isZh ? 0 : 1] : s.replace(/_/g, " ");
}

function formatVersionSourceLabel(raw: unknown, isZh: boolean): string {
  const s = String(raw ?? "").trim();
  if (!s) return isZh ? "系统快照" : "Snapshot";
  const key = s.toLowerCase();
  if (key === "ocr" || key.startsWith("ocr")) {
    return isZh ? "全文解析" : "Full-text OCR";
  }
  if (key === "pre-rebuild" || key === "pre_rebuild") {
    return isZh ? "修复前自动备份" : "Pre-repair backup";
  }
  if (key.startsWith("rebuild")) {
    return isZh ? "本地结构升级" : "Local layout upgrade";
  }
  if (key.includes("restore") || key.includes("rollback")) {
    return isZh ? "历史版本恢复" : "Version restore";
  }
  if (key === "manual" || key === "user") {
    return isZh ? "手动备份" : "Manual backup";
  }
  if (key === "auto" || key === "auto-backup" || key === "auto_backup") {
    return isZh ? "自动备份" : "Auto backup";
  }
  if (key === "migration" || key === "upgrade") {
    return isZh ? "升级迁移备份" : "Upgrade backup";
  }
  return isZh ? "历史快照" : "Backup snapshot";
}

// ── Interface for plugin ref used by static open ──

interface IPluginRef {
  app: App;
  manifest: { version: string };
  settings?: PaperForgeSettings;
  openModuleSettings?: (module: string) => boolean;
  openSetupJourney?: () => boolean;
  [key: string]: unknown;
}

export class PaperForgeStatusView extends ItemView {
  _currentMode: "global" | "paper" | "collection" | "versions" | null = null;
  _currentDomain: string | null = null;
  _currentPaperKey: string | null = null;
  _currentPaperEntry: Record<string, any> | null = null;
  _currentFilePath: string | null = null;
  _cachedItems: any[] | null = null;
  private _baseSnapshot: BaseTableSnapshotDto | null = null;
  _modeSubscribers: { event: string; ref: any }[] = [];

  private _pf(): any {
    return (this.app as any)?.plugins?.plugins?.paperforge;
  }

  private _zh(): boolean {
    return getActiveLang(this.app) === "zh";
  }

  _getClient(): PaperForgeClient | null {
    const plugin = this._pf();
    return typeof plugin?.getClient === "function" ? plugin.getClient() : null;
  }

  private _snapshotHost():
    | {
        getBaseSnapshotCache?: () => BaseTableSnapshotDto | null;
        refreshBaseSnapshot?: () => Promise<BaseTableSnapshotDto | null>;
      }
    | undefined {
    return this._pf();
  }

  _leafChangeTimer: ReturnType<typeof setTimeout> | null = null;
  _ocrPrivacyShown = false;
  _cachedStats: any = null;
  _backendUnavailable = false;
  _techDetailsExpanded = false;
  _paperforgeVersion = "";
  private _showingLoadFailure = false;
  private _loadFailureKind: "config_missing" | "unreachable" | null = null;
  private _livingMemoryBodyEl: HTMLElement | null = null;
  _dashboardPermissions: Record<string, boolean> = {};
  _headerTitle: HTMLElement | null = null;
  _versionBadge: HTMLElement | null = null;
  _messageEl: HTMLElement | null = null;
  _activityStripEl: HTMLElement | null = null;
  private _activityStripSig = "";
  private _upgradeBannerSig = "";
  private _librarySnapshotHost: HTMLElement | null = null;
  private _librarySnapshotSig = "";
  _upgradeBannerEl: HTMLElement | null = null;
  _recoveryBannerEl: HTMLElement | null = null;
  private _recoveryState: {
    title: string;
    cause: string;
    actions: Array<{ label: string; primary?: boolean; run: () => void }>;
  } | null = null;
  _contentEl!: HTMLElement;
  _modeContextEl!: HTMLElement;
  // ── Search state ──
  // ── Version state ──
  _versionPapers: PaperVersionInfoDTO[] | null = null;
  private _versionSearchIndex = new Map<PaperVersionInfoDTO, string>();
  private _versionRestoreFeedback = new Map<string, string>();
  _versionsLoadError: string | null = null;
  _versionFilter: string = "";
  // ── Search state ──
  _searchContainer: HTMLElement | null = null;
  _searchInput: HTMLInputElement | null = null;
  _searchQuery = "";
  _searchRequestInput = "";
  _searchResultsEl: HTMLElement | null = null;
  _searchResultsHeadingEl: HTMLElement | null = null;
  _searchTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private _searchComposing = false;
  _recordResultsEl: HTMLElement | null = null;
  _recordHistory = false;
  _searchGeneration = 0;
  _searchAbortController: AbortController | null = null;
  _searchSlowTimer: ReturnType<typeof setTimeout> | null = null;
  _searchSlowCold = false;
  _lastWarmupMs = 0;
  _searchState: string = "idle";
  _searchMode: "M" | "@" = "M";
  _searchModePinnedDeep = false;
  _searchModeBadgeEl: HTMLButtonElement | null = null;
  _searchEnterHintEl: HTMLElement | null = null;
  _searchResults: unknown[] | null = null;
  _searchRetrievalMeta: RetrievalMetaDto | null = null;
  _searchActiveIndex: number = -1;
  _searchDeep = false;
  _searchDockEl: HTMLElement | null = null;
  _searchOrbBtn: HTMLButtonElement | null = null;
  _searchOrbBadgeEl: HTMLElement | null = null;
  _searchDrawerEl: HTMLElement | null = null;
  _searchPinBtn: HTMLButtonElement | null = null;
  _recordSearchEl: HTMLElement | null = null;
  _searchOpen = false;
  _searchPinned = false;
  _searchOutsideClickHandler: ((ev: MouseEvent) => void) | null = null;
  _searchEvidenceFilter: EvidenceFilterKind = "all";
  _searchScopePaperOnly = false;
  _searchScopedPaperKey: string | null = null;
  _searchHasMore = false;
  _searchLoadingMore = false;
  _searchLoadMoreError: string | null = null;
  _searchLoadMoreAbortController: AbortController | null = null;
  _searchModePapersEl: HTMLButtonElement | null = null;
  _searchModeIndicatorEl: HTMLSpanElement | null = null;
  private _localDeepSearchSession = new DeepSearchSessionStore();
  _onKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private _resolvedFileCache = new Map<
    string,
    {
      mode: "global" | "paper" | "collection";
      filePath: string | null;
      key: string | null;
      domain: string | null;
    }
  >();
  private _overviewTextCache = new Map<string, string>();
  private _memoryCardCache = new Map<string, PaperMemoryCardDto>();
  private _relatedCache = new Map<string, RelatedPapersResponseDto>();
  private _relatedSelectedKey: string | null = null;
  private _relatedBodyEl: HTMLElement | null = null;
  private _relatedExpanded = false;
  private _relatedReqSeq = 0;
  private _versionsLoading = false;
  private _searchReturnFocusEl: HTMLElement | null = null;
  private _figureLightboxReturnFocusEl: HTMLElement | null = null;
  private _scrollOffsets = new Map<string, number>();
  private _dirtyOnReveal = false;
  private _pendingRevealLeaf: WorkspaceLeaf | null = null;
  /** Resolves after onOpen's initial dashboard bootstrap so deep links do
   * not race the panel's first context resolution. */
  _openReady: Promise<void> | null = null;

  private _setBoundedCache<K, V>(
    cache: Map<K, V>,
    key: K,
    value: V,
    limit = 128
  ): void {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, value);
    if (cache.size > limit) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  // ── Scoped Ctrl+Enter (#356): one Scope for the life of this view.
  // The global keymap owns Ctrl+Enter (editor:open-link-in-new-leaf) and
  // stops it before the search input's keydown listener, so the input
  // handler alone can never see the gesture. The pushed Scope is the ONLY
  // Ctrl+Enter owner: focus pushes it, blur/close/re-render pops it.
  // Registered chord is ["Ctrl"]+Enter only (the documented contract is
  // ctrlKey); plain Enter and every other shortcut are never registered.
  _ctrlEnterScope: Scope | null = null;
  _ctrlEnterActive = false;
  _ctrlEnterBoundInput: HTMLInputElement | null = null;
  _paperBoardObjectsCache = new Map<
    string,
    Array<{
      id: string;
      kind: string;
      page: number;
      caption: string;
      bbox?: number[];
      imagePath?: string;
      embedWikilink?: string;
    }>
  >();
  private _paperBoardInflight = new Map<string, Promise<unknown>>();
  private _fetchPaperBoardDedup(
    client: { paperBoard?: (k: string) => Promise<unknown> },
    key: string
  ): Promise<unknown> {
    const existing = this._paperBoardInflight.get(key);
    if (existing) return existing;
    const req = Promise.resolve(client.paperBoard?.(key)).finally(() => {
      if (this._paperBoardInflight.get(key) === req) {
        this._paperBoardInflight.delete(key);
      }
    });
    this._paperBoardInflight.set(key, req);
    return req;
  }
  _activeCompanionLens: "outline" | "memory" | "figures" | "annotations" =
    "memory";
  _companionProgressPct = 0;
  _companionActivePage = 1;
  _companionTransMode: "original" | "overlay" | "bilingual" | "side_by_side" =
    "original";
  _companionYieldOverridden = false;
  _companionAnnFilter: "all" | "user" | "agent" = "all";
  _activeLibraryCollectionKey = "";
  private _figureZoomPeekEl: HTMLElement | null = null;
  private _figureZoomPeekCleanup: (() => void) | null = null;
  private _figureLightboxEl: HTMLElement | null = null;
  private _figureLightboxCleanup: (() => void) | null = null;
  private _figureLightboxRevealTimer: ReturnType<typeof setTimeout> | null =
    null;
  private _lastActivePaperRunningState: boolean | null = null;
  private _companionAnnReqSeq = 0;
  private _globalStateReloadInFlight = false;
  private _globalStateReloadPending = false;
  private _companionAnnLiveCount: number | null = null;
  private _companionAnnCache = new Map<
    string,
    {
      count: number;
      items: Array<{
        ann_id?: string;
        id?: string;
        page?: number;
        color?: string;
        author?: string;
        quote?: string;
        exact_text?: string;
        comment?: string;
        rects?: number[][];
      }>;
    }
  >();
  private _companionPaperViewEl: HTMLElement | null = null;
  private _companionPulseFillEl: HTMLElement | null = null;
  private _companionLensCountEls = new Map<string, HTMLElement>();
  private _companionLensPanels = new Map<string, HTMLElement>();
  private _companionLensChips = new Map<string, HTMLButtonElement>();
  private _companionOutlineCache = new Map<
    string,
    Array<{ title: string; level: number; page: number; bbox?: number[] }>
  >();

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
    this._currentMode = null;
    this._currentDomain = null;
    this._currentPaperKey = null;
    this._currentPaperEntry = null;
    this._currentFilePath = null;
    this._cachedItems = null;
    this._modeSubscribers = [];
    this._leafChangeTimer = null;
    this._ocrPrivacyShown = false;
  }

  getViewType() {
    return VIEW_TYPE_PAPERFORGE;
  }
  getDisplayText() {
    return "PaperForge";
  }
  getIcon() {
    return PF_ICON_ID;
  }

  async onOpen() {
    this._buildPanel();
    this._modeSubscribers = [];
    this._leafChangeTimer = null;
    this._setupEventSubscriptions();
    const host = this._snapshotHost();
    this._baseSnapshot = host?.getBaseSnapshotCache?.() ?? null;
    if (!this._baseSnapshot) void host?.refreshBaseSnapshot?.();
    this._fetchVersion();
    const bootstrap = this._bootstrapDashboard();
    this._openReady = Promise.resolve(bootstrap)
      .then(() => undefined)
      .catch(() => undefined);
    void this._openReady;

    // Companion-scoped "/" shortcut (never hijacks Obsidian CodeMirror or external inputs)
    this._onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        if (
          tag !== "input" &&
          tag !== "textarea" &&
          tag !== "select" &&
          !target?.isContentEditable &&
          !target?.closest?.(".cm-editor, [contenteditable='true']")
        ) {
          e.preventDefault();
          this._searchInput?.focus();
        }
      }
    };
    this.containerEl.addEventListener("keydown", this._onKeyDown);
  }
  async onClose() {
    if (this._modeSubscribers && this._modeSubscribers.length > 0) {
      const ws = this.app.workspace as unknown as {
        offref?: (ref: unknown) => void;
        off?: (ev: string, cb: unknown) => void;
      };
      const vault = this.app.vault as unknown as {
        offref?: (ref: unknown) => void;
        off?: (ev: string, cb: unknown) => void;
      };
      for (const sub of this._modeSubscribers) {
        if (sub.event === "active-leaf-change") {
          if (typeof ws?.offref === "function") ws.offref(sub.ref);
          else ws?.off?.("active-leaf-change", sub.ref);
        } else if (sub.event === "layout-change") {
          if (typeof ws?.offref === "function") ws.offref(sub.ref);
          else ws?.off?.("layout-change", sub.ref);
        } else if (sub.event === "modify") {
          if (typeof vault?.offref === "function") vault.offref(sub.ref);
          else vault?.off?.("modify", sub.ref);
        } else if (sub.event === "paperforge:state-changed") {
          if (typeof ws?.offref === "function") ws.offref(sub.ref);
          else ws?.off?.("paperforge:state-changed", sub.ref);
        } else if (sub.event === "paperforge:pdf-state") {
          if (typeof ws?.offref === "function") ws.offref(sub.ref);
          else ws?.off?.("paperforge:pdf-state", sub.ref);
        }
      }
      this._modeSubscribers = [];
    }
    this._hideFigureZoomPeek();
    this._closeFigureLightbox();
    this._pf()?.layerStack?.unregister?.("companion:search-drawer");
    if (this._leafChangeTimer) {
      clearTimeout(this._leafChangeTimer);
      this._leafChangeTimer = null;
    }
    if (this._onKeyDown) {
      this.containerEl.removeEventListener("keydown", this._onKeyDown);
      this._onKeyDown = null;
    }
    if (this._searchOutsideClickHandler) {
      this.containerEl.ownerDocument?.removeEventListener(
        "mousedown",
        this._searchOutsideClickHandler
      );
      this._searchOutsideClickHandler = null;
    }
    // Release the scoped Ctrl+Enter (focus-pushed; blur may never fire on
    // close, so pop unconditionally — never leaks a global chord). Also
    // detach the focus/blur listeners so a dead input cannot re-push.
    this._resetSearchView();
    this._resolvedFileCache.clear();
    this._overviewTextCache.clear();
    this._memoryCardCache.clear();
    this._scrollOffsets.clear();
    this._cachedItems = null;
    this._cachedStats = null;
  }

  private _abortInFlightSearch(): void {
    if (this._searchSlowTimer) {
      clearTimeout(this._searchSlowTimer);
      this._searchSlowTimer = null;
    }
    this._searchSlowCold = false;
    if (this._searchLoadMoreAbortController) {
      this._searchLoadMoreAbortController.abort();
      this._searchLoadMoreAbortController = null;
    }
    if (this._searchAbortController) {
      this._searchAbortController.abort();
      this._searchAbortController = null;
      const client = this._getClient() as unknown as {
        cancelRetrieve?: () => Promise<void>;
      } | null;
      void client?.cancelRetrieve?.();
    }
  }

  private _maybeWarmupLocalEmbed(): void {
    const now = Date.now();
    if (now - this._lastWarmupMs < 60_000) return;
    this._lastWarmupMs = now;
    const client = this._getClient() as unknown as {
      warmupLocalEmbed?: () => Promise<void>;
    } | null;
    void client?.warmupLocalEmbed?.();
  }

  private _resetSearchView(): void {
    if (this._searchInput) this._searchQuery = this._searchInput.value;
    this._unbindCtrlEnterInput();
    if (this._searchTimer) clearTimeout(this._searchTimer);
    this._searchTimer = undefined;
    this._searchComposing = false;
    this._abortInFlightSearch();
    this._searchGeneration++;
    this._searchContainer = null;
    this._searchInput = null;
    this._searchEnterHintEl = null;
    this._searchResultsEl = null;
    this._searchResultsHeadingEl = null;
    this._recordResultsEl = null;
    this._searchState = "idle";
    this._searchResults = null;
    this._searchRetrievalMeta = null;
    this._searchLoadMoreError = null;
    this._searchActiveIndex = -1;
  }

  /* ---------------------------------------------------------------------- */
  /*  Build Panel                                                           */
  /* ---------------------------------------------------------------------- */
  _buildPanel() {
    this._hideFigureZoomPeek();
    const root = this.containerEl;
    root.empty();
    root.addClass("paperforge-status-panel");
    try {
      (
        this.app?.workspace as unknown as {
          trigger?: (ev: string, payload?: unknown) => void;
        }
      )?.trigger?.("paperforge:companion-opened", { mode: "open" });
    } catch {
      // Non-fatal in minimal mock workspaces
    }
    const header = root.createEl("div", {
      cls: "paperforge-header nav-header",
    });
    const headerLeft = header.createEl("div", {
      cls: "paperforge-header-left",
    });
    this._modeContextEl = headerLeft.createEl("div", {
      cls: "paperforge-mode-context",
    });
    this._headerTitle = headerLeft.createEl("h3", {
      cls: "paperforge-header-title pf-sr-only",
      text: "PaperForge",
    });
    this._versionBadge = headerLeft.createEl("span", {
      cls: "paperforge-header-badge pf-sr-only",
      text: "v\u2014",
    });
    const navActions = header.createEl("div", {
      cls: "nav-buttons-container paperforge-nav-actions",
    });
    const searchHeaderBtn = navActions.createEl("button", {
      cls: "clickable-icon nav-action-button paperforge-nav-action pf-header-search-btn",
      attr: {
        type: "button",
        "data-pf-testid": "floating-search-orb",
        "aria-label": t("search_orb_open") || t("dash_search") || "Search",
        "aria-expanded": this._searchOpen ? "true" : "false",
        title: t("search_orb_open") || t("dash_search") || "Search",
      },
    }) as HTMLButtonElement;
    this._searchOrbBtn = searchHeaderBtn;
    const searchHeaderIcon = searchHeaderBtn.createEl("span", {
      cls: "pf-search-orb-icon",
    });
    setPfIcon(searchHeaderIcon, "search", 14);
    this._searchOrbBadgeEl = searchHeaderBtn.createEl("span", {
      cls: "pf-search-orb-badge pf-is-hidden",
      text: "0",
      attr: { "data-pf-testid": "floating-search-orb-badge" },
    });
    searchHeaderBtn.addEventListener("click", () => {
      this._setSearchOpen(!this._searchOpen);
    });
    const hubAction = createPfIconBtn(navActions, {
      icon: "layout-grid",
      label: t("dash_open_hub") || "Open Literature Hub",
      size: 14,
      cls: "clickable-icon nav-action-button paperforge-nav-action",
      testid: "companion-open-hub",
    });
    hubAction.addEventListener("click", () => {
      const pf = this._pf() as
        | { openLiteratureBase?: () => Promise<void> }
        | undefined;
      void pf?.openLiteratureBase?.();
    });
    const refreshBtn = createPfIconBtn(navActions, {
      icon: "refresh-cw",
      label:
        t("dash_refresh_status") ||
        (this._zh() ? "刷新状态" : "Refresh status"),
      size: 14,
      cls: "clickable-icon nav-action-button paperforge-header-refresh",
      testid: "companion-refresh",
    });
    refreshBtn.addEventListener("click", () => {
      void (async () => {
        await this._invalidateIndex();
        await this._detectAndSwitch();
      })();
    });
    // 2.1.0: Background activity consolidated into the singleton Floating Action Orb.
    const settingsBtn = createPfIconBtn(navActions, {
      icon: "sliders",
      label:
        t("dash_open_settings") ||
        (this._zh() ? "PaperForge 设置" : "PaperForge Settings"),
      size: 14,
      cls: "clickable-icon nav-action-button paperforge-nav-action",
      testid: "companion-open-settings",
    });
    settingsBtn.addEventListener("click", () => {
      const setting = (
        this.app as unknown as {
          setting?: {
            open?: () => void;
            openTabById?: (id: string) => void;
          };
        }
      )?.setting;
      setting?.openTabById?.("paperforge");
      setting?.open?.();
    });
    this._messageEl = root.createEl("div", {
      cls: "paperforge-message",
      attr: { "aria-live": "polite" },
    });
    // 2.1.0: Removed permanent .pf-global-activity-strip (replaced by Floating Action Orb).
    this._activityStripEl = null;
    this._activityStripSig = "";
    this._upgradeBannerSig = "";
    this._librarySnapshotHost = null;
    this._librarySnapshotSig = "";
    this._upgradeBannerEl = root.createEl("div", {
      cls: "pf-upgrade-banner-host",
      attr: { "data-pf-testid": "upgrade-banner-host" },
    });
    this._recoveryBannerEl = root.createEl("div", {
      cls: "pf-recovery-banner-host",
      attr: { "data-pf-testid": "recovery-banner-host" },
    });
    this._renderGlobalActivityStrip();
    this._renderUpgradeBanner();
    this._renderRecoveryBanner();
    this._contentEl = root.createEl("div", { cls: "paperforge-content-area" });
    this._mountFloatingSearchDock(root);
  }

  private _setSearchOpen(open: boolean): void {
    const wasOpen = this._searchOpen;
    this._searchOpen = open;
    this._searchDockEl?.classList.toggle("is-open", open);
    this._searchDrawerEl?.classList.toggle("is-open", open);
    this._searchDrawerEl?.setAttribute("aria-hidden", open ? "false" : "true");
    this._searchOrbBtn?.setAttribute("aria-expanded", open ? "true" : "false");
    const layerStack = this._pf()?.layerStack;
    const layerId = "companion:search-drawer";
    if (open) {
      if (!wasOpen) {
        const doc = this.containerEl.ownerDocument || document;
        this._searchReturnFocusEl =
          (doc.activeElement as HTMLElement | null) ?? this._searchOrbBtn;
      }
      layerStack?.register?.(layerId, () => {
        if (this._searchOpen) this._setSearchOpen(false);
      });
      const win = this.containerEl.ownerDocument?.defaultView;
      if (typeof win?.requestAnimationFrame === "function") {
        win.requestAnimationFrame(() => this._searchInput?.focus());
      } else {
        this._searchInput?.focus();
      }
    } else {
      layerStack?.unregister?.(layerId);
      if (wasOpen) {
        const target = this._searchReturnFocusEl?.isConnected
          ? this._searchReturnFocusEl
          : this._searchOrbBtn;
        this._searchReturnFocusEl = null;
        if (target && typeof target.focus === "function") {
          try {
            target.focus();
          } catch {}
        }
      }
    }
  }

  private _syncSearchOrbBadge(): void {
    const count = Array.isArray(this._searchResults)
      ? this._searchResults.length
      : 0;
    const hasQuery =
      (this._searchInput?.value || this._searchQuery || "").trim().length > 0;
    if (this._searchOrbBadgeEl) {
      this._searchOrbBadgeEl.setText(count > 99 ? "99+" : String(count));
      this._searchOrbBadgeEl.classList.toggle("pf-is-hidden", count === 0);
    }
    this._searchOrbBtn?.classList.toggle("has-query", hasQuery || count > 0);
    if (this._recordSearchEl) {
      const isIdle = !hasQuery && this._searchState === "idle";
      this._recordSearchEl.classList.toggle("is-idle", isIdle);
    }
  }

  private _mountFloatingSearchDock(root: HTMLElement): void {
    if (this._searchOutsideClickHandler) {
      this.containerEl.ownerDocument?.removeEventListener(
        "mousedown",
        this._searchOutsideClickHandler
      );
      this._searchOutsideClickHandler = null;
    }
    const dock = root.createEl("div", {
      cls: `pf-search-dock pf-search-dock--header${this._searchOpen ? " is-open" : ""}`,
      attr: { "data-pf-testid": "floating-search-dock" },
    });
    this._searchDockEl = dock;
    // Insert docked search drawer directly below .nav-header so it never overlaps bottom sidebar content
    const navHeader = root.querySelector(".paperforge-header.nav-header");
    if (navHeader && navHeader.nextSibling) {
      root.insertBefore(dock, navHeader.nextSibling);
    }

    const drawer = dock.createEl("div", {
      cls: `pf-search-drawer${this._searchOpen ? " is-open" : ""}`,
      attr: {
        "data-pf-testid": "floating-search-drawer",
        "aria-hidden": this._searchOpen ? "false" : "true",
      },
    });
    this._searchDrawerEl = drawer;

    const chrome = drawer.createEl("div", { cls: "pf-search-drawer-chrome" });
    chrome.createEl("span", {
      cls: "pf-search-drawer-title",
      text: t("dash_search") || "Search",
    });
    const chromeActions = chrome.createEl("div", {
      cls: "pf-search-drawer-actions",
    });
    const pinBtn = createPfIconBtn(chromeActions, {
      icon: "pin",
      label: this._searchPinned
        ? t("search_orb_unpin") || "Unpin"
        : t("search_orb_pin") || "Pin open",
      size: 13,
      cls: `clickable-icon pf-search-drawer-btn${this._searchPinned ? " is-pinned" : ""}`,
      testid: "search-drawer-pin",
    });
    this._searchPinBtn = pinBtn;
    pinBtn.addEventListener("click", () => {
      this._searchPinned = !this._searchPinned;
      pinBtn.classList.toggle("is-pinned", this._searchPinned);
      pinBtn.setAttribute(
        "aria-pressed",
        this._searchPinned ? "true" : "false"
      );
      pinBtn.setAttribute(
        "aria-label",
        this._searchPinned
          ? t("search_orb_unpin") || "Unpin"
          : t("search_orb_pin") || "Pin open"
      );
    });
    const minBtn = createPfIconBtn(chromeActions, {
      icon: "minus",
      label: t("search_orb_minimize") || "Minimize",
      size: 13,
      cls: "clickable-icon pf-search-drawer-btn",
      testid: "search-drawer-minimize",
    });
    minBtn.addEventListener("click", () => {
      this._setSearchOpen(false);
    });

    const drawerBody = drawer.createEl("div", {
      cls: "pf-search-drawer-body",
    });
    this.renderSearchSection(drawerBody);

    const outsideHandler = (ev: MouseEvent) => {
      if (!this._searchOpen || this._searchPinned) return;
      const target = ev.target as Node | null;
      if (
        target &&
        (this._searchDockEl?.contains(target) ||
          this._searchOrbBtn?.contains(target))
      ) {
        return;
      }
      this._setSearchOpen(false);
    };
    this._searchOutsideClickHandler = outsideHandler;
    this.containerEl.ownerDocument?.addEventListener(
      "mousedown",
      outsideHandler
    );
    this._syncSearchOrbBadge();
  }

  private _clearBootstrapLoadingPlaceholder(): void {
    this._contentEl
      ?.querySelectorAll?.(".paperforge-bootstrap-loading")
      ?.forEach((el) => el.remove());
  }

  private _sanitizeRecoveryText(raw: unknown): string {
    const isZh = this._zh();
    const fallback = isZh
      ? "伴读面板遇到本地异常，请打开「设置 → 存储与维护」检查本地内核后重试。"
      : "Companion encountered a local error. Open Settings → Storage & Maintenance to check the local engine and retry.";
    const text =
      raw instanceof Error
        ? formatHumanError(raw)
        : typeof raw === "string"
          ? raw.trim()
          : formatHumanError(raw);
    if (!text) return fallback;
    const isRawJsError =
      /\b(TypeError|ReferenceError|RangeError|SyntaxError|URIError)\b/i.test(
        text
      ) ||
      /cannot read propert(y|ies) of (undefined|null)/i.test(text) ||
      /is not a function|is not defined|undefined is not an object/i.test(text);
    if (isRawJsError) return fallback;
    return text
      .replace(/设置\s*→\s*概览/g, "设置 → 存储与维护")
      .replace(/Settings\s*→\s*Overview/g, "Settings → Storage & Maintenance");
  }

  private _setRecoveryError(
    title: string,
    cause: string,
    actions: Array<{ label: string; primary?: boolean; run: () => void }> = []
  ): void {
    this._clearBootstrapLoadingPlaceholder();
    this._recoveryState = {
      title,
      cause: cause ? this._sanitizeRecoveryText(cause) : "",
      actions,
    };
    this._renderRecoveryBanner();
  }

  private _clearRecoveryError(): void {
    this._recoveryState = null;
    this._recoveryBannerEl?.empty();
  }

  private _renderRecoveryBanner(): void {
    if (!this._recoveryBannerEl) return;
    this._recoveryBannerEl.empty();
    if (!this._recoveryState) return;
    const { title, cause, actions } = this._recoveryState;
    const banner = this._recoveryBannerEl.createEl("div", {
      cls: "pf-recovery-banner",
      attr: { role: "alert", "data-pf-testid": "recovery-banner" },
    });
    const head = banner.createEl("div", { cls: "pf-recovery-banner-head" });
    head.createEl("span", { cls: "pf-recovery-banner-title", text: title });
    const dismiss = createPfIconBtn(head, {
      icon: "x",
      label: t("dash_recovery_dismiss") || "关闭",
      size: 13,
      cls: "pf-recovery-banner-dismiss",
    });
    dismiss.addEventListener("click", () => this._clearRecoveryError());
    if (cause) {
      banner.createEl("div", {
        cls: "pf-recovery-banner-cause",
        text: cause,
      });
    }
    if (actions.length > 0) {
      const bar = banner.createEl("div", { cls: "pf-recovery-banner-actions" });
      for (const act of actions) {
        const btn = bar.createEl("button", {
          cls: act.primary
            ? "paperforge-contextual-btn primary"
            : "paperforge-contextual-btn",
          type: "button",
          text: act.label,
        });
        btn.addEventListener("click", act.run);
      }
    }
  }

  private _renderUpgradeBanner(): void {
    if (!this._upgradeBannerEl) return;
    const plugin = this._pf();
    const plan = plugin?.getUpgradePlanCache?.() ?? null;
    const dismissed = Boolean(plugin?.isUpgradeBannerDismissed?.());
    const sig = `${plan?.provenance?.needs_upgrade ? "1" : "0"}:${dismissed ? "1" : "0"}`;
    if (sig === this._upgradeBannerSig) return;
    this._upgradeBannerSig = sig;
    this._upgradeBannerEl.empty();
    renderUpgradeAvailableBanner(this._upgradeBannerEl, plan, {
      dismissed: Boolean(plugin?.isUpgradeBannerDismissed?.()),
      onOpenModal: () => {
        void plugin?.openUpgradeModal?.();
      },
      onDismiss: () => {
        plugin?.dismissUpgradeBannerForSession?.();
        this._renderUpgradeBanner();
      },
    });
  }

  private _renderGlobalActivityStrip(): void {
    if (!this._activityStripEl) return;
    const plugin = this._pf();
    const tasks = plugin?.getActiveBackgroundTasks?.() ?? [];
    if (!tasks.length) {
      if (
        this._activityStripSig !== "" ||
        this._activityStripEl.childElementCount > 0
      ) {
        this._activityStripEl.empty();
        this._activityStripSig = "";
      }
      return;
    }

    const sig = tasks
      .map(
        (tk: any) =>
          `${tk.kind}|${typeof tk.current === "number" && typeof tk.total === "number" && tk.total > 0 ? 1 : 0}|${tk.kind === "embed" && tk.pausable !== false && plugin?.pauseEmbedBuild ? 1 : 0}|${tk.key ? 1 : 0}`
      )
      .join(";");

    // Surgical update: preserve DOM nodes & hover state and update only numbers/labels
    if (
      sig === this._activityStripSig &&
      this._activityStripEl.children.length === tasks.length
    ) {
      for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        const row = this._activityStripEl.children[i] as HTMLElement;
        row.dataset.taskKey = task.key || "";
        const lblEl = row.querySelector<HTMLElement>(
          ".pf-activity-strip-label"
        );
        const nextLbl =
          task.kind === "index" ? task.phase || task.label : task.label;
        if (lblEl && lblEl.textContent !== nextLbl) {
          lblEl.textContent = nextLbl;
        }
        const cntEl = row.querySelector<HTMLElement>(
          ".pf-activity-strip-count"
        );
        if (
          cntEl &&
          typeof task.current === "number" &&
          typeof task.total === "number"
        ) {
          const nextCnt = `${task.current}/${task.total}`;
          if (cntEl.textContent !== nextCnt) {
            cntEl.textContent = nextCnt;
          }
        }
      }
      return;
    }

    this._activityStripEl.empty();
    this._activityStripSig = sig;
    for (const task of tasks) {
      const row = this._activityStripEl.createEl("div", {
        cls: "pf-activity-strip-item",
        attr: {
          "data-activity-kind": task.kind,
          "data-task-key": task.key || "",
        },
      });
      row.createEl("span", { cls: "pf-activity-strip-dot" });
      row.createEl("span", {
        cls: "pf-activity-strip-label",
        text: task.kind === "index" ? task.phase || task.label : task.label,
      });
      if (
        typeof task.current === "number" &&
        typeof task.total === "number" &&
        task.total > 0
      ) {
        row.createEl("span", {
          cls: "pf-activity-strip-count pf-tnum",
          text: `${task.current}/${task.total}`,
        });
      }
      if (
        task.kind === "embed" &&
        task.pausable !== false &&
        plugin?.pauseEmbedBuild
      ) {
        const pauseBtn = row.createEl("button", {
          cls: "pf-activity-strip-link",
          type: "button",
          text: t("status_pause_task"),
          attr: { "data-pf-testid": "activity-pause-embed" },
        });
        pauseBtn.addEventListener("click", () => {
          void plugin.pauseEmbedBuild?.();
        });
      }
      if (task.key) {
        const jumpBtn = row.createEl("button", {
          cls: "pf-activity-strip-link",
          type: "button",
          text: t("activity_jump") || "查看",
          attr: { "data-pf-testid": `activity-jump-${task.kind}` },
        });
        jumpBtn.addEventListener("click", () => {
          const k = row.dataset.taskKey || task.key;
          if (!k) return;
          if (task.kind === "ocr" && plugin?.openOcrDiagnostic) {
            plugin.openOcrDiagnostic(k);
          } else if (plugin?.openPaperPdf) {
            void plugin.openPaperPdf(k);
          }
        });
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /*  Fetch & Render Stats                                                  */
  /* ---------------------------------------------------------------------- */
  _fetchVersion() {
    void this._getClient()
      ?.backendVersion()
      .then((raw) => {
        if (!raw) return;
        const v = raw.startsWith("v") ? raw : "v" + raw;
        this._paperforgeVersion = v;
        if (this._versionBadge) this._versionBadge.setText(v);
      })
      .catch(() => undefined);
  }

  /* ── Read-model acquisition (D-14) ──
   * The dashboard data load is DATA acquisition, not presentation: it must
   * never be gated by metrics DOM state. `dashboardStats()` fills
   * _cachedStats/_cachedItems/_dashboardPermissions; the current mode
   * re-renders from the loaded read model. */
  async _loadDashboardData(quiet: boolean): Promise<void> {
    // quiet means "fetch, but no presentation side effects" — NEVER
    // "forbid the fetch when no old data exists": after a failed initial
    // load (_cachedStats === null) the quiet Refresh/Doctor/Repair path is
    // the recovery route and must still acquire (Step 5 round 3).
    try {
      // Ticket 07 step 5 corrective: `dashboardStats()` resolves to the
      // UNWRAPPED PFResult data (the client owns the envelope; ok:false
      // rejects fail-closed upstream). The payload carries BOTH the stats
      // and the canonical index items — the paper/collection lists come
      // from the same authority read, never from a direct file inspection.
      const data = await this._getClient()?.dashboardStats();
      if (!data) throw new Error("no dashboard payload");
      this._cachedStats = this._normalizeDashboardData(data);
      this._cachedItems = Array.isArray(data.items) ? data.items : [];
      this._dashboardPermissions = data.permissions ?? {};
      this._backendUnavailable = false;
      this._loadFailureKind = null;
      // A recovered acquisition must not leave the old backend-failure
      // message hanging in the message bar.
      if (this._showingLoadFailure) {
        this._showingLoadFailure = false;
        this._showMessage("", "idle");
        this._clearRecoveryError();
      }
    } catch (err) {
      this._backendUnavailable = true;
      if (!quiet && !this._cachedStats) {
        this._showingLoadFailure = true;
        const message = err instanceof Error ? err.message : String(err);
        const configMissing = /config\.not_found|config_missing/i.test(message);
        this._loadFailureKind = configMissing
          ? "config_missing"
          : "unreachable";
        // Avoid stacking a red message bar + recovery banner on top of the
        // unified backend recovery card rendered inside _renderBackendBanner().
        this._showMessage("", "idle");
        this._clearRecoveryError();
        // onOpen starts acquisition before context detection. Render the
        // fail-closed global fallback now; _detectAndSwitch() will replace it
        // if an active paper or collection is later resolved.
        if (!this._currentMode && this._contentEl) {
          this._currentMode = "global";
          this._currentFilePath = null;
          this._contentEl.empty();
          this._renderModeHeader("global");
          this._renderBackendBanner();
          this._renderGlobalMode();
        } else if (this._currentMode === "global") {
          await this._refreshCurrentMode();
        }
      }
    }
  }

  private _renderInitialLoadingPlaceholder(): void {
    if (
      !this._contentEl ||
      this._currentMode ||
      this._contentEl.childElementCount > 0
    ) {
      return;
    }
    if (this._modeContextEl && this._modeContextEl.childElementCount === 0) {
      this._renderModeHeader("global");
    }
    const loading = this._contentEl.createEl("div", {
      cls: "paperforge-empty-state paperforge-bootstrap-loading",
      attr: { "data-pf-testid": "companion-loading" },
    });
    this._renderSkeleton(loading);
    loading.createEl("div", {
      cls: "paperforge-empty-title",
      text: t("dash_bootstrap_loading") || "Loading Companion…",
    });
  }

  /** Production lifecycle: load the read model FIRST, then resolve the
   * active context against the loaded items (Step 5 corrective: the old
   * cold path never called dashboardStats at all, so every mode rendered
   * from an empty cache). */
  async _bootstrapDashboard() {
    this._renderInitialLoadingPlaceholder();
    try {
      await this._loadDashboardData(false);
      await this._detectAndSwitch();
    } catch (err) {
      this._clearBootstrapLoadingPlaceholder();
      this._showMessage("", "idle");
      const isBackendFailure = this._loadFailureKind !== null;
      if (isBackendFailure) {
        this._backendUnavailable = true;
      }
      if (!this._currentMode && this._contentEl) {
        this._currentMode = "global";
        this._currentFilePath = null;
        this._contentEl.empty();
        this._renderModeHeader("global");
        if (isBackendFailure) {
          this._renderBackendBanner();
        }
        this._renderGlobalMode();
      }
      if (
        !isBackendFailure ||
        !this._contentEl?.querySelector?.(".paperforge-setup-cta")
      ) {
        this._setRecoveryError(
          t("dash_doctor_issues") || "Companion failed to initialize",
          this._sanitizeRecoveryText(err),
          [
            {
              label: t("dash_recovery_retry") || "Retry",
              primary: true,
              run: () => void this._bootstrapDashboard(),
            },
          ]
        );
      }
    }
  }

  _normalizeDashboardData(data: any) {
    const stats = data.stats || {};
    const ocrHealth = stats.ocr_health || {};
    const pdfHealth = stats.pdf_health || {};
    const ocrVersionState = data.ocr_version_state || {};
    const ocrTotal =
      (ocrHealth.done || 0) +
      (ocrHealth.pending || 0) +
      (ocrHealth.failed || 0);
    return {
      total_papers: stats.papers || 0,
      formal_notes: stats.papers || 0,
      exports: 0,
      bases: 0,
      ocr: {
        total: ocrTotal,
        pending: ocrHealth.pending || 0,
        processing: 0,
        done: ocrHealth.done || 0,
        failed: ocrHealth.failed || 0,
      },
      path_errors: (pdfHealth.broken || 0) + (pdfHealth.missing || 0),
      ocr_version_state: {
        total_papers: ocrVersionState.total_papers || 0,
        derived_stale_count: ocrVersionState.derived_stale_count || 0,
        raw_upgradable_count: ocrVersionState.raw_upgradable_count || 0,
      },
    };
  }

  /* ── Loading Skeleton Utility (D-24) ── */
  _renderSkeleton(container: HTMLElement) {
    container.addClass("paperforge-loading");
  }

  /* ── Empty State Utility (D-25) ── */
  _renderEmptyState(container: HTMLElement, message: string) {
    container.createEl("div", {
      cls: "paperforge-empty-state",
      text: message || "No data",
    });
  }

  /* ── Metric Progress Bar Helper (D-05) ── */
  /* ── Cached Index Accessor (D-14) ── */
  /* The canonical item list comes ONLY from the client's dashboard payload
   * (P1 corrective: the direct `formal-library.json` inspection violated
   * the thin-client boundary — business views never read canonical files). */
  _getCachedIndex(): any {
    return this._cachedItems ?? [];
  }

  /* ── Single Paper Lookup by Key (D-12, D-18) ── */
  _findEntry(key: string): any {
    if (!key) return null;
    const entry =
      this._getCachedIndex().find((item: any) => item.zotero_key === key) ||
      null;
    const row = this._baseSnapshot?.rows[key];
    return entry && row
      ? {
          ...entry,
          index_status: row.index_status ?? entry.index_status,
          valid_vector_count:
            row.valid_vector_count ?? entry.valid_vector_count,
        }
      : entry ||
          (row
            ? {
                ...row,
                authors: row.first_author ? [row.first_author] : undefined,
              }
            : null);
  }

  _patchCachedEntry(key: string, patch: any) {
    if (!key || !this._cachedItems) return;
    const idx = this._cachedItems.findIndex(
      (item: any) => item.zotero_key === key
    );
    if (idx === -1) return;
    this._cachedItems[idx] = patchEntryWorkflowState(
      this._cachedItems[idx],
      patch
    );
  }

  /* ── Filter Papers by Domain (D-13, D-16) ── */
  _filterByDomain(domain: string): any[] {
    if (!domain) return [];
    return this._getCachedIndex().filter((item: any) => item.domain === domain);
  }

  /* ── Invalidate cached index (D-14) ── */
  async _invalidateIndex() {
    // The canonical list is a client payload now — invalidation is a quiet
    // re-fetch, never a direct file re-read.
    this._resolvedFileCache.clear();
    this._overviewTextCache.clear();
    this._memoryCardCache.clear();
    this._companionAnnCache.clear();
    await this._loadDashboardData(true);
  }

  /* ── Extract zotero_key from workspace directory name ── */
  /* ── Pure Mode Resolution (D-07, Phase 32) ──
   * Host facts: extension + path only. Canonical identity (frontmatter,
   * canonical index, workspace keys) is Python authority via
   * paper-lookup --from-path — never inferred from files client-side. */
  async _resolveModeForFile(file: any): Promise<{
    mode: "global" | "paper" | "collection";
    filePath: string | null;
    key: string | null;
    domain: string | null;
  }> {
    if (!file)
      return { mode: "global", filePath: null, key: null, domain: null };
    const filePath = file.path as string;
    const cached = this._resolvedFileCache.get(filePath);
    if (cached) {
      return cached;
    }
    const ext = String((file as { extension?: string }).extension ?? "")
      .trim()
      .toLowerCase();
    if (ext && ext !== "md" && ext !== "base") {
      const nonDoc = {
        mode: "global" as const,
        filePath,
        key: null,
        domain: null,
      };
      this._setBoundedCache(this._resolvedFileCache, filePath, nonDoc);
      return nonDoc;
    }
    let resolvedOk = false;
    const identity = await this._getClient()
      ?.resolvePaperContext(filePath)
      .then((res) => {
        resolvedOk = true;
        return res;
      })
      .catch(() => null);
    let outcome: {
      mode: "global" | "paper" | "collection";
      filePath: string | null;
      key: string | null;
      domain: string | null;
    };
    if (identity && identity.kind === "paper" && identity.zotero_key) {
      outcome = {
        mode: "paper",
        filePath,
        key: identity.zotero_key,
        domain: null,
      };
    } else if (identity && identity.kind === "domain" && identity.domain) {
      outcome = {
        mode: "collection",
        filePath,
        key: null,
        domain: identity.domain,
      };
    } else {
      // Fail-closed: unresolved identity -> global mode, no filename inference.
      outcome = { mode: "global", filePath, key: null, domain: null };
    }
    if (resolvedOk) {
      this._setBoundedCache(this._resolvedFileCache, filePath, outcome);
    }
    return outcome;
  }

  async _resolveWorkspaceContext(activeLeaf?: WorkspaceLeaf | null): Promise<
    | "keep"
    | {
        mode: "global" | "paper" | "collection";
        filePath: string | null;
        key: string | null;
        domain: string | null;
      }
  > {
    const leaf =
      activeLeaf ??
      (
        this.app?.workspace as unknown as {
          getMostRecentLeaf?: () => WorkspaceLeaf | null;
        }
      )?.getMostRecentLeaf?.() ??
      null;
    const viewType = leaf?.view?.getViewType?.() ?? "";
    if (viewType === VIEW_TYPE_PAPERFORGE && this._currentMode) {
      return "keep";
    }
    if (viewType === VIEW_TYPE_PAPERFORGE_PDF) {
      const pdfState = (
        leaf?.view as { getState?: () => Record<string, unknown> } | undefined
      )?.getState?.();
      const pdfKey = String(pdfState?.paperKey ?? "").trim();
      if (pdfKey) {
        return {
          mode: "paper",
          filePath: `pdf:${pdfKey}`,
          key: pdfKey,
          domain: null,
        };
      }
    }
    const leafFile =
      (
        leaf?.view as
          | { file?: { path: string; extension?: string } | null }
          | undefined
      )?.file ?? null;
    return this._resolveModeForFile(
      leafFile ?? this.app.workspace.getActiveFile()
    );
  }

  /* ── Context Detection & Mode Switch (D-01, D-02, D-03, D-04, D-10) ── */
  async _detectAndSwitch(resolved?: {
    mode: "global" | "paper" | "collection";
    filePath: string | null;
    key: string | null;
    domain: string | null;
  }) {
    // One leaf change = one paper-lookup: callers that already resolved
    // (leaf-change debounce) commit their result; no second subprocess.
    if (!resolved) {
      const ctx = await this._resolveWorkspaceContext();
      if (ctx === "keep") return;
      resolved = ctx;
    }
    this._currentDomain = resolved.domain || null;
    this._currentPaperKey = resolved.key || null;
    this._currentPaperEntry = resolved.key
      ? this._findEntry(resolved.key)
      : null;
    await this._switchMode(resolved.mode, resolved.filePath);
  }

  /* ── Mode Switching (D-05, D-06) ── */
  async _switchMode(mode: string, filePath: string | null) {
    if (this._currentMode === mode && this._currentFilePath === filePath) {
      await this._refreshCurrentMode();
      return;
    }
    if (
      this._currentMode === "global" &&
      mode === "global" &&
      filePath &&
      /\.base$/i.test(filePath) &&
      this._contentEl?.querySelector(".paperforge-global-view")
    ) {
      this._currentFilePath = filePath;
      return;
    }
    if (this._contentEl && this._currentMode) {
      const prevScrollKey = `${this._currentMode}:${this._currentPaperKey || this._currentDomain || ""}`;
      this._scrollOffsets.set(prevScrollKey, this._contentEl.scrollTop);
    }
    this._currentMode = mode as "global" | "paper" | "collection";
    this._currentFilePath = filePath;
    this._techDetailsExpanded = false;
    if (!this._contentEl) return;
    this._contentEl.empty();
    this._contentEl.removeClass("switching");
    this._renderModeHeader(mode);
    this._renderBackendBanner();
    switch (mode) {
      case "global":
        this._renderGlobalMode();
        break;
      case "paper":
        this._renderPaperMode();
        break;
      case "collection":
        this._renderCollectionMode();
        break;
      case "versions":
        this._renderVersionMode();
        break;
    }
    const nextScrollKey = `${mode}:${this._currentPaperKey || this._currentDomain || ""}`;
    const savedOffset = this._scrollOffsets.get(nextScrollKey) ?? 0;
    this._contentEl.scrollTop = savedOffset;
  }

  /* ── Global Mode Render: Unified Compact Library Companion ── */
  _renderGlobalMode() {
    if (!this._contentEl) return;
    this._hideFigureZoomPeek();
    const view = this._contentEl.createEl("div", {
      cls: "paperforge-global-view",
    });
    this._renderLibraryCompanion(view);
    this._renderGlobalControls(view);
  }

  private _renderLibraryCompanion(view: HTMLElement): void {
    const isZh = this._zh();
    const items = this._baseSnapshot
      ? Object.values(this._baseSnapshot.rows)
      : this._getCachedIndex();

    const totalPapers = items.length;
    const ocrDone = items.filter(
      (it: Record<string, any>) =>
        !isPaperMissingPdf(it) && it?.ocr_status === "done"
    ).length;
    const indexedCount = items.filter((it: Record<string, any>) => {
      const missingPdf = isPaperMissingPdf(it);
      if (missingPdf) return false;
      const hasValidVec = (it?.valid_vector_count ?? 0) > 0;
      const st =
        it?.index_status &&
        !(it?.index_status === "indexed_text_only" && hasValidVec)
          ? it.index_status
          : it?.ocr_status === "done" || hasValidVec
            ? hasValidVec
              ? "indexed"
              : "indexed_text_only"
            : "pdf_only";
      return st === "indexed";
    }).length;
    const missingPdf = items.filter((it: Record<string, any>) =>
      isPaperMissingPdf(it)
    ).length;
    const pendingOcr = items.filter(
      (it: Record<string, any>) =>
        !isPaperMissingPdf(it) && it?.ocr_status !== "done"
    ).length;
    const needsRepairCount = items.filter((it: Record<string, any>) => {
      if (isPaperMissingPdf(it)) return false;
      const hasValidVec = (it?.valid_vector_count ?? 0) > 0;
      const st =
        it?.index_status &&
        !(it?.index_status === "indexed_text_only" && hasValidVec)
          ? it.index_status
          : it?.ocr_status === "done" || hasValidVec
            ? hasValidVec
              ? "indexed"
              : "indexed_text_only"
            : "pdf_only";
      return st === "needs_repair";
    }).length;
    const sourceConflict = items.filter((it: Record<string, any>) => {
      const st = String(it?.ocr_status ?? "");
      return st === "conflict" || st === "blocked" || st === "done_incomplete";
    }).length;
    const coveragePct =
      totalPapers > 0 ? Math.round((ocrDone / totalPapers) * 100) : 0;

    // 1. Unified Library Summary + Actionable Todo Bar (merges Library Snapshot + Todo Radar)
    const unifiedCard = view.createEl("div", {
      cls: "pf-lib-unified-card",
      attr: { "data-pf-testid": "library-unified-card" },
    });
    const kpiRow = unifiedCard.createEl("div", {
      cls: "pf-lib-kpi-row",
      attr: { "data-pf-testid": "library-snapshot-inline" },
    });
    const kpiItems: Array<{ label: string; value: string; accent?: boolean }> =
      [
        {
          label: isZh ? "文献" : "Papers",
          value: String(totalPapers),
          accent: true,
        },
        { label: isZh ? "已解析" : "Parsed", value: String(ocrDone) },
        { label: isZh ? "向量" : "Indexed", value: String(indexedCount) },
      ];
    for (const kpi of kpiItems) {
      const cell = kpiRow.createEl("div", { cls: "pf-lib-kpi-cell" });
      cell.createEl("span", {
        cls: `pf-lib-kpi-val pf-tnum${kpi.accent ? " is-accent" : ""}`,
        text: kpi.value,
      });
      cell.createEl("span", { cls: "pf-lib-kpi-label", text: kpi.label });
    }
    const snapshotHost = unifiedCard.createEl("div", {
      cls: "pf-library-snapshot-host is-unified-inline",
    });
    this._renderLibrarySnapshot(snapshotHost);

    // Inline Todo Radar Chips inside the same top card
    const radarStrip = unifiedCard.createEl("div", {
      cls: "pf-lib-todo-chips",
      attr: { "data-pf-testid": "library-todo-radar" },
    });
    const radarRows: Array<{
      id: string;
      tone: string;
      label: string;
      count: number;
      tooltip: string;
      onClick: () => void;
    }> = [];
    if (missingPdf > 0) {
      radarRows.push({
        id: "missing-pdf",
        tone: "is-warning",
        label: isZh ? "无 PDF" : "No PDF",
        count: missingPdf,
        tooltip: isZh
          ? `无 PDF · ${missingPdf}（点击筛选并补抓）`
          : `No PDF · ${missingPdf} (click to fetch)`,
        onClick: () => {
          const ws = this.app?.workspace as unknown as {
            trigger?: (name: string, payload?: unknown) => void;
          };
          ws?.trigger?.("paperforge:open-orb-tool", {
            tool: "fetch",
            missingPdf: true,
          });
        },
      });
    }
    if (pendingOcr > 0) {
      radarRows.push({
        id: "pending-ocr",
        tone: "is-accent",
        label: isZh ? "待 OCR" : "Pending OCR",
        count: pendingOcr,
        tooltip: isZh
          ? `待 OCR · ${pendingOcr}（点击运行全文解析）`
          : `Pending OCR · ${pendingOcr} (click to run)`,
        onClick: () => {
          const pf = this._pf() as
            | { requestOcrRun?: (scope?: unknown) => void }
            | undefined;
          pf?.requestOcrRun?.({ kind: "pending" });
        },
      });
    }
    if (needsRepairCount > 0) {
      radarRows.push({
        id: "needs-repair",
        tone: "is-warning",
        label:
          t("index_status_needs_repair") || (isZh ? "待修复" : "Needs repair"),
        count: needsRepairCount,
        tooltip: isZh
          ? "点开查看详情，原始 PDF 与笔记未受损"
          : "Click to review — original PDFs and notes are safe",
        onClick: () => {
          const pf = this._pf() as
            | {
                openLiteratureBase?: (opts?: {
                  filter?: string;
                }) => Promise<void> | void;
              }
            | undefined;
          if (typeof pf?.openLiteratureBase === "function") {
            void pf.openLiteratureBase({ filter: "needs_repair" });
          } else {
            const ws = this.app?.workspace as unknown as {
              trigger?: (name: string, payload?: unknown) => void;
            };
            ws?.trigger?.("paperforge:base-focus-filter", {
              filter: "needs_repair",
            });
          }
        },
      });
    }
    if (sourceConflict > 0) {
      radarRows.push({
        id: "source-conflict",
        tone: "is-danger",
        label: isZh ? "冲突" : "Conflicts",
        count: sourceConflict,
        tooltip: isZh
          ? `冲突 · ${sourceConflict}（点击打开处理队列）`
          : `Conflicts · ${sourceConflict} (click to fix)`,
        onClick: () => {
          const ws = this.app?.workspace as unknown as {
            trigger?: (name: string, payload?: unknown) => void;
          };
          ws?.trigger?.("paperforge:open-orb-tool", { tool: "queue" });
        },
      });
    }
    const hasError = Boolean(
      this._backendUnavailable ||
      this._showingLoadFailure ||
      this._recoveryState
    );
    const indexReady =
      !this._backendUnavailable &&
      (this._cachedStats !== null ||
        this._baseSnapshot !== null ||
        totalPapers > 0);
    if (radarRows.length === 0) {
      if (totalPapers > 0 && indexReady && !hasError) {
        const okChip = radarStrip.createEl("span", {
          cls: "pf-lib-todo-chip is-clear",
          attr: { "data-pf-testid": "library-radar-all-clear" },
        });
        okChip.createEl("span", { cls: "pf-lib-radar-dot is-success" });
        okChip.createEl("span", {
          text: isZh ? "全部文献已就绪" : "All papers ready",
        });
      } else {
        const emptyChip = radarStrip.createEl("span", {
          cls: "pf-lib-todo-chip is-clear is-muted",
          attr: { "data-pf-testid": "library-radar-empty" },
        });
        emptyChip.createEl("span", {
          cls: "pf-lib-radar-dot is-muted",
        });
        emptyChip.createEl("span", {
          text: isZh ? "尚未导入文献" : "No papers synced yet",
        });
      }
    } else {
      for (const r of radarRows) {
        const chip = radarStrip.createEl("button", {
          cls: "pf-lib-todo-chip is-compact",
          attr: {
            type: "button",
            "data-pf-testid": `library-radar-${r.id}`,
            title: r.tooltip,
          },
        });
        chip.createEl("span", { cls: `pf-lib-radar-dot ${r.tone}` });
        chip.createEl("span", {
          cls: "pf-lib-todo-chip-label pf-tnum",
          text: `${r.label} ${r.count}`,
        });
        chip.addEventListener("click", r.onClick);
      }
    }

    // 2. Recent Reading (compact grouped list; Zotero collections live in the Base left organizer tree)
    const recentItems = items
      .filter((it: Record<string, any>) => it && (it.zotero_key || it.title))
      .slice(0, 5);
    if (recentItems.length > 0) {
      const recentSec = view.createEl("div", {
        cls: "pf-lib-section",
        attr: { "data-pf-testid": "library-recent-reading" },
      });
      const recentHead = recentSec.createEl("div", {
        cls: "pf-lib-section-head",
      });
      recentHead.createEl("span", {
        cls: "pf-lib-section-title",
        text: isZh ? "最近阅读" : "Recent Reading",
      });
      let showAllRecent = false;
      const recentGroup = recentSec.createEl("div", { cls: "pf-lib-group" });
      const renderRecentRows = () => {
        recentGroup.empty();
        const visible = showAllRecent ? recentItems : recentItems.slice(0, 4);
        for (const it of visible) {
          const itemKey = String(it.zotero_key || "");
          const rec = it as Record<string, unknown>;
          const rawPct = Number(
            rec.reading_progress ?? rec.progress_pct ?? NaN
          );
          const hasRealProgress =
            (Number.isFinite(rawPct) && rawPct > 0) ||
            it.deep_reading_status === "done";
          const pct =
            Number.isFinite(rawPct) && rawPct > 0
              ? Math.max(1, Math.min(100, Math.round(rawPct)))
              : it.deep_reading_status === "done"
                ? 100
                : 0;
          const btn = recentGroup.createEl("button", {
            cls: "pf-lib-recent-row",
            attr: {
              type: "button",
              "data-pf-testid": "library-recent-item",
              "data-paper-key": itemKey,
              title: String(it.title || itemKey || ""),
            },
          });
          const main = btn.createEl("div", { cls: "pf-lib-recent-main" });
          main.createEl("span", {
            cls: "pf-lib-recent-title",
            text: String(it.title || itemKey || "Untitled"),
          });
          const savedProgress = itemKey ? getReadingProgress(itemKey) : null;
          const savedProgressLabel = formatReadingProgressLabel(
            savedProgress,
            isZh
          );
          if (savedProgressLabel) {
            btn.createEl("span", {
              cls: "pf-read-progress-pill pf-tnum",
              attr: { "data-pf-testid": "library-recent-progress-pill" },
              text: savedProgressLabel,
            });
          } else if (hasRealProgress) {
            const track = main.createEl("div", {
              cls: "pf-lib-micro-progress",
            });
            const fill = track.createEl("div", {
              cls: "pf-lib-micro-progress-fill",
            });
            fill.style.width = `${pct}%`;
            btn.createEl("span", {
              cls: "pf-lib-row-count pf-tnum",
              text: `${pct}%`,
            });
          } else {
            btn.createEl("span", {
              cls: "pf-lib-row-count pf-lib-row-unread",
              text: isZh ? "未读" : "Unread",
            });
          }
          btn.addEventListener("click", () => {
            const pf = this._pf() as
              | { openPaperPdf?: (k: string) => Promise<void> }
              | undefined;
            if (itemKey && typeof pf?.openPaperPdf === "function") {
              void pf.openPaperPdf(itemKey);
            }
          });
        }
      };
      renderRecentRows();
      if (recentItems.length > 4) {
        const moreBtn = recentHead.createEl("button", {
          cls: "pf-lib-more-btn",
          attr: { type: "button", "data-pf-testid": "library-recent-toggle" },
          text: isZh
            ? `全部 (${recentItems.length}) ▾`
            : `All (${recentItems.length}) ▾`,
        });
        moreBtn.addEventListener("click", () => {
          showAllRecent = !showAllRecent;
          moreBtn.setText(
            showAllRecent
              ? isZh
                ? "收起 ▴"
                : "Less ▴"
              : isZh
                ? `全部 (${recentItems.length}) ▾`
                : `All (${recentItems.length}) ▾`
          );
          renderRecentRows();
        });
      }
    }
  }

  private _renderLibrarySnapshot(view: HTMLElement): void {
    const items = this._baseSnapshot
      ? Object.values(this._baseSnapshot.rows)
      : this._getCachedIndex();
    const totalPapers = items.length;
    let pdfReady = 0,
      ocrDone = 0,
      deepReadDone = 0,
      indexedCount = 0,
      ocrOnlyCount = 0,
      indexingCount = 0,
      needsRepairCount = 0,
      pdfOnlyCount = 0;
    for (const item of items) {
      const missingPdf = isPaperMissingPdf(item);
      if (!missingPdf) pdfReady++;
      if (!missingPdf && item.ocr_status === "done") ocrDone++;
      if (item.deep_reading_status === "done") deepReadDone++;
      const hasValidVectors = (item.valid_vector_count ?? 0) > 0;
      const st =
        item.index_status &&
        !(item.index_status === "indexed_text_only" && hasValidVectors)
          ? item.index_status
          : missingPdf
            ? "no_pdf"
            : item.ocr_status === "done" || hasValidVectors
              ? hasValidVectors
                ? "indexed"
                : "indexed_text_only"
              : "pdf_only";
      if (st === "indexed" && !missingPdf) indexedCount++;
      else if (st === "indexed_text_only" && !missingPdf) ocrOnlyCount++;
      else if (st === "indexing" && !missingPdf) indexingCount++;
      else if (st === "needs_repair" && !missingPdf) needsRepairCount++;
      else if (st === "pdf_only" && !missingPdf) pdfOnlyCount++;
    }
    // Recovery guidance is rendered by the mode shell (#244), so it is
    // visible in every mode — not only here.
    const snapSig = [
      totalPapers,
      pdfReady,
      ocrDone,
      deepReadDone,
      indexedCount,
      ocrOnlyCount,
      indexingCount,
      needsRepairCount,
      pdfOnlyCount,
    ].join(":");
    if (
      view === this._librarySnapshotHost &&
      snapSig === this._librarySnapshotSig
    ) {
      return;
    }
    this._librarySnapshotHost = view;
    this._librarySnapshotSig = snapSig;
    view.empty();

    const isInlineUnified = view.classList.contains("is-unified-inline");
    if (!isInlineUnified) {
      const snapshot = view.createEl("div", {
        cls: "paperforge-library-snapshot",
      });
      snapshot.createEl("div", {
        cls: "paperforge-section-label",
        text: t("dash_library_snapshot"),
      });
      const pills = snapshot.createEl("div", {
        cls: "paperforge-snapshot-pills",
      });
      const snapData = [
        { value: totalPapers, label: t("dash_papers") },
        { value: pdfReady, label: t("dash_pdfs_ready") },
        { value: ocrDone, label: t("dash_ocr_done") },
        { value: deepReadDone, label: t("dash_deep_read_done") },
      ];
      for (const s of snapData) {
        const pill = pills.createEl("div", { cls: "paperforge-snapshot-pill" });
        pill.createEl("span", {
          cls: "paperforge-snapshot-value",
          text: String(s.value),
        });
        pill.createEl("span", {
          cls: "paperforge-snapshot-label",
          text: " " + s.label,
        });
      }
    }
    if (pdfReady > 0) {
      const idxSummary = view.createEl("div", {
        cls: "pf-sb-index-summary",
        attr: { "data-pf-testid": "sidebar-index-summary" },
      });
      const bar = idxSummary.createEl("div", { cls: "pf-sb-index-bar" });
      const idxSeg = bar.createEl("span", { cls: "is-indexed" });
      idxSeg.style.width = `${(indexedCount / pdfReady) * 100}%`;
      const ocrSeg = bar.createEl("span", { cls: "is-ocr" });
      ocrSeg.style.width = `${(ocrOnlyCount / pdfReady) * 100}%`;
      if (indexingCount > 0) {
        const ingSeg = bar.createEl("span", { cls: "is-indexing" });
        ingSeg.style.width = `${(indexingCount / pdfReady) * 100}%`;
      }
      if (needsRepairCount > 0) {
        const repSeg = bar.createEl("span", { cls: "is-repair" });
        repSeg.style.width = `${(needsRepairCount / pdfReady) * 100}%`;
      }
      const pdfSeg = bar.createEl("span", { cls: "is-pdf" });
      pdfSeg.style.width = `${(pdfOnlyCount / pdfReady) * 100}%`;
      const isZhSnap = this._zh();
      const legendParts: Array<{
        text: string;
        onClick?: () => void;
        cls?: string;
        testid?: string;
        title?: string;
      }> = [
        {
          text: `${t("index_status_indexed") || "已索引"} ${indexedCount}`,
        },
        ...(ocrOnlyCount > 0
          ? [
              {
                text: isZhSnap
                  ? `待建向量 ${ocrOnlyCount}`
                  : `Pending embed ${ocrOnlyCount}`,
              },
            ]
          : []),
        ...(indexingCount > 0
          ? [
              {
                text: `${t("index_status_indexing") || "索引中"} ${indexingCount}`,
              },
            ]
          : []),
        ...(needsRepairCount > 0
          ? [
              {
                text: `${t("index_status_needs_repair") || "待修复"} ${needsRepairCount}`,
                cls: "pf-sb-index-link is-repair",
                testid: "sidebar-filter-needs-repair",
                title: isZhSnap
                  ? "点开查看详情，原始 PDF 与笔记未受损"
                  : "Click to review — original PDFs and notes are safe",
                onClick: () => {
                  const pf = this._pf() as
                    | {
                        openLiteratureBase?: (opts?: {
                          filter?: string;
                        }) => Promise<void> | void;
                      }
                    | undefined;
                  if (typeof pf?.openLiteratureBase === "function") {
                    void pf.openLiteratureBase({ filter: "needs_repair" });
                  } else {
                    const ws = this.app?.workspace as unknown as {
                      trigger?: (name: string, payload?: unknown) => void;
                    };
                    ws?.trigger?.("paperforge:base-focus-filter", {
                      filter: "needs_repair",
                    });
                  }
                },
              },
            ]
          : []),
        {
          text: `${t("index_status_pdf_only") || "仅 PDF"} ${pdfOnlyCount}`,
        },
      ];
      const legendEl = idxSummary.createEl("div", {
        cls: "pf-sb-index-legend",
      });
      legendParts.forEach((part, idx) => {
        if (idx > 0) {
          legendEl.createEl("span", { text: " · " });
        }
        if (part.onClick) {
          const btn = legendEl.createEl("button", {
            cls: part.cls || "pf-sb-index-link",
            text: part.text,
            attr: {
              type: "button",
              ...(part.testid ? { "data-pf-testid": part.testid } : {}),
              ...(part.title ? { title: part.title } : {}),
            },
          });
          btn.addEventListener("click", part.onClick);
        } else {
          legendEl.createEl("span", { text: part.text });
        }
      });
    }
  }

  private _renderGlobalControls(view: HTMLElement): void {
    const statusSection = view.createEl("div", {
      cls: "paperforge-system-status",
    });
    statusSection.createEl("div", {
      cls: "paperforge-section-label",
      text: t("dash_system_status"),
    });
    const statusGrid = statusSection.createEl("div", {
      cls: "paperforge-status-grid pf-kv-grid",
    });
    const plugin = ((this.app as any).plugins.plugins as any)[
      "paperforge"
    ] as any;
    // The canonical item list is the client payload — never a file read.
    const indexItems = this._getCachedIndex();
    const totalPapers = indexItems.length;
    const indexOk = totalPapers > 0;
    const isZh = this._zh();
    const isLegacyBbtMode = plugin?.settings?.zotero_source_mode === "bbt";
    // Export health is Python's check_permissions().can_sync — the
    // host-local filesystem scan (Semantic Fact) is retired (#TB-2).
    const zoteroConnected = this._dashboardPermissions.can_sync === true;
    const exportOk = zoteroConnected;
    const isBlankOnboarding =
      !this._backendUnavailable && !zoteroConnected && totalPapers === 0;
    this._renderSystemStatusRow(
      statusGrid,
      t("dash_row_index"),
      indexOk ? "healthy" : isBlankOnboarding ? "optional" : "missing",
      indexOk
        ? `${totalPapers} ${t("dash_papers")}`
        : isBlankOnboarding
          ? isZh
            ? "等待首次同步"
            : "Waiting for first sync"
          : t("dash_index_not_loaded")
    );
    const zoteroRowLabel = isLegacyBbtMode
      ? t("dash_row_zotero")
      : isZh
        ? "Zotero 文献库"
        : "Zotero library";
    const exportDetail = exportOk
      ? isLegacyBbtMode
        ? t("dash_exports_detected")
        : isZh
          ? "Zotero 本地直连就绪"
          : plugin?.settings?.zotero_source_mode === "sqlite"
            ? "Zotero direct connection ready"
            : t("dash_exports_detected")
      : isLegacyBbtMode
        ? t("dash_exports_missing")
        : isZh
          ? "尚未连接 Zotero 数据库"
          : "Zotero library not connected";
    this._renderSystemStatusRow(
      statusGrid,
      zoteroRowLabel,
      exportOk ? "healthy" : isLegacyBbtMode ? "missing" : "optional",
      exportDetail
    );
    const pfPlugin = this._pf();
    const tokenRow = this._renderSystemStatusRow(
      statusGrid,
      t("dash_row_ocr_token"),
      "optional",
      t("dash_checking") || "Checking…"
    );
    void this._getClient()
      ?.credentialAvailable("ocr")
      .then(
        (available) => {
          if (!tokenRow.isConnected) return;
          const dot = tokenRow.querySelector(".paperforge-status-dot");
          dot?.classList.toggle("ok", available);
          dot?.classList.toggle("optional", !available);
          dot?.classList.remove("fail");
          const detail = tokenRow.querySelector(".paperforge-status-detail");
          if (detail)
            detail.textContent = available
              ? t("dash_configured")
              : t("dash_status_optional_unset") || t("dash_not_set");
        },
        () => {
          if (!tokenRow.isConnected) return;
          const detail = tokenRow.querySelector(".paperforge-status-detail");
          if (detail)
            detail.textContent =
              t("dash_status_optional_unset") || t("dash_status_unavailable");
        }
      );
    const vp2 =
      (this.app.vault.adapter as unknown as { basePath?: string }).basePath ??
      "";
    // #161/R: the memory row is derived from the memory probe envelope — the
    // snapshot health reader is retired.
    const memEnv = (
      plugin?.settings?.capabilityState as Record<string, unknown> | undefined
    )?.["memory"] as
      | {
          capability_state?: string;
          reason?: { code?: string; text?: string };
          details?: Record<string, unknown>;
        }
      | undefined;
    const vectorPool = (
      this._baseSnapshot ? Object.values(this._baseSnapshot.rows) : indexItems
    ) as Array<{ valid_vector_count?: number }>;
    const totalVectors = vectorPool.reduce(
      (sum: number, it: { valid_vector_count?: number }) =>
        sum + Math.max(0, Number(it?.valid_vector_count ?? 0) || 0),
      0
    );
    const memDetails = memEnv?.details;
    const embedApiKeyConfigured =
      memDetails?.api_key_configured === true ||
      Boolean(String(plugin?.settings?.embedding_api_key || "").trim());
    const localEmbedEnabled =
      plugin?.settings?.local_embedding_enabled === true ||
      String(plugin?.settings?.embedding_provider || "").toLowerCase() ===
        "local";
    const vectorsNotBuiltReason = /vectors not built/i.test(
      String(memEnv?.reason?.text || "")
    );
    const hasEmbeddingConfigured = embedApiKeyConfigured || localEmbedEnabled;
    const hasBuiltVectors =
      totalVectors > 0 ||
      (!vectorsNotBuiltReason &&
        Number(memDetails?.paper_count_index ?? 0) > 0);
    const memOk =
      memEnv?.capability_state === "ready" &&
      (hasBuiltVectors || hasEmbeddingConfigured);
    const memReasonKey =
      "cc_reason_" + (memEnv?.reason?.code ?? "").replace(/\./g, "_");
    const memReasonLocalized = t(memReasonKey);
    const memUnconfiguredLabel = isZh
      ? "未配置（按需）"
      : "Not configured (optional)";
    const memDetail = memOk
      ? t("dash_configured")
      : !hasBuiltVectors && !hasEmbeddingConfigured
        ? memUnconfiguredLabel
        : memReasonLocalized !== memReasonKey
          ? memReasonLocalized
          : t("dash_status_optional_unset") ||
            memEnv?.reason?.text ||
            memUnconfiguredLabel;
    this._renderSystemStatusRow(
      statusGrid,
      t("dash_row_memory"),
      memOk ? "healthy" : "optional",
      memDetail
    );
    if (isBlankOnboarding) {
      const onboardingSection = view.createEl("div", {
        cls: "paperforge-onboarding-cta",
        attr: { "data-pf-testid": "dashboard-zotero-onboarding" },
      });
      onboardingSection.createEl("div", {
        cls: "paperforge-onboarding-desc",
        text: isZh
          ? "连接本地 Zotero 数据库后，即可自动同步文献目录与阅读进度。"
          : "Connect your local Zotero database to sync your literature library.",
      });
      const connectBtn = onboardingSection.createEl("button", {
        cls: "paperforge-contextual-btn primary",
        attr: {
          type: "button",
          "data-pf-testid": "dashboard-connect-zotero-btn",
        },
        text: isZh ? "连接 Zotero 开始同步" : "Connect Zotero to Sync",
      });
      connectBtn.addEventListener("click", () => {
        const setting = (
          this.app as unknown as {
            setting?: {
              open?: () => void;
              openTabById?: (id: string) => void;
            };
          }
        )?.setting;
        setting?.open?.();
        setting?.openTabById?.("paperforge");
      });
    }
    const hasIssues =
      !isBlankOnboarding &&
      !this._backendUnavailable &&
      (!indexOk || (isLegacyBbtMode && !exportOk));
    if (hasIssues) {
      const issueSection = view.createEl("div", {
        cls: "paperforge-issue-summary",
      });
      issueSection.createEl("div", {
        cls: "paperforge-section-label",
        text: t("dash_needs_attention"),
      });
      const issueList = issueSection.createEl("div", {
        cls: "paperforge-issue-list",
      });
      if (!indexOk)
        issueList.createEl("div", {
          cls: "paperforge-issue-item",
          text: t("dash_issue_index"),
        });
      if (isLegacyBbtMode && !exportOk)
        issueList.createEl("div", {
          cls: "paperforge-issue-item",
          text: t("dash_issue_exports"),
        });
      const issueActions = issueSection.createEl("div", {
        cls: "paperforge-issue-actions",
      });
      const doctorBtn = issueActions.createEl("button", {
        cls: "paperforge-contextual-btn",
      });
      doctorBtn.createEl("span", { text: t("dash_run_doctor") });
      doctorBtn.addEventListener("click", () => {
        const action = ACTIONS.find((a) => a.id === "paperforge-doctor");
        if (action) this._runAction(action, doctorBtn);
      });
      const repairBtn = issueActions.createEl("button", {
        cls: "paperforge-contextual-btn",
      });
      repairBtn.createEl("span", { text: t("dash_repair_issues") });
      repairBtn.addEventListener("click", () => {
        const action = ACTIONS.find((a) => a.id === "paperforge-repair");
        if (action) this._runAction(action, repairBtn);
      });
    }
    const actionsRow = view.createEl("div", {
      cls: "paperforge-global-actions",
    });
    actionsRow.createEl("div", {
      cls: "paperforge-section-label",
      text: t("dash_start_working"),
    });
    const btnsRow = actionsRow.createEl("div", {
      cls: "paperforge-global-actions-row",
    });
    const setupBannerPrimary = this._backendUnavailable || !this._getClient();
    const hubBtn = btnsRow.createEl("button", {
      cls: setupBannerPrimary
        ? "paperforge-contextual-btn"
        : "paperforge-contextual-btn primary",
    });
    const hubIcon = hubBtn.createEl("span", {
      cls: "paperforge-contextual-btn-icon",
    });
    setPfIcon(hubIcon, "folder", 14);
    hubBtn.createEl("span", { text: t("dash_open_hub") });
    hubBtn.addEventListener("click", () => {
      const baseDir = plugin?.settings?.base_dir || "Bases";
      const baseFolder = this.app.vault.getAbstractFileByPath(baseDir);
      if (baseFolder) {
        let baseFile: any = null;
        if ((baseFolder as any).children) {
          const baseFiles = (baseFolder as any).children.filter(
            (f: any) => f.extension === "base"
          );
          baseFile =
            baseFiles.find(
              (f: any) =>
                !/(?:^|\/)inbox\.base$/i.test(String(f.name || f.path || ""))
            ) ??
            baseFiles[0] ??
            null;
        }
        if (baseFile) {
          const leaf = this.app.workspace.getLeaf(false);
          if (leaf) leaf.openFile(baseFile);
          this._clearRecoveryError();
        } else {
          this._setRecoveryError(
            t("dash_base_missing") || "Literature Hub .base file not found",
            baseDir,
            [
              {
                label: t("dash_sync_library"),
                primary: true,
                run: () => void this._runLibrarySync(),
              },
              {
                label: t("dash_recovery_open_settings") || "打开设置",
                run: () => {
                  const setting = (
                    this.app as unknown as {
                      setting?: {
                        open?: () => void;
                        openTabById?: (id: string) => void;
                      };
                    }
                  )?.setting;
                  setting?.openTabById?.("paperforge");
                  setting?.open?.();
                },
              },
            ]
          );
        }
      } else {
        this._setRecoveryError(
          t("dash_base_missing") || "Base directory not found",
          baseDir,
          [
            {
              label: t("dash_sync_library"),
              primary: true,
              run: () => void this._runLibrarySync(),
            },
          ]
        );
      }
    });
    const isZhGlobal = this._zh();
    const inboxBtn = btnsRow.createEl("button", {
      cls: "paperforge-contextual-btn is-quiet",
      attr: { "data-pf-testid": "open-inbox-base" },
    });
    const inboxIcon = inboxBtn.createEl("span", {
      cls: "paperforge-contextual-btn-icon",
    });
    setPfIcon(inboxIcon, "inbox", 14);
    inboxBtn.createEl("span", { text: isZhGlobal ? "收件箱" : "Inbox" });
    inboxBtn.addEventListener("click", () => {
      void (
        plugin as unknown as { openInboxBase?: () => Promise<void> }
      )?.openInboxBase?.();
      this._clearRecoveryError();
    });
    const globalSyncBtn = btnsRow.createEl("button", {
      cls: "paperforge-contextual-btn is-quiet",
      attr: { "data-pf-testid": "sync-library" },
    });
    const syncIcon = globalSyncBtn.createEl("span", {
      cls: "paperforge-contextual-btn-icon",
    });
    setPfIcon(syncIcon, "refresh-cw", 14);
    globalSyncBtn.createEl("span", { text: t("dash_sync_library") });
    globalSyncBtn.addEventListener("click", () => {
      void this._runLibrarySync();
    });
  }

  /** Guide users to install the external Core, then return to configure this Vault. */
  private _renderBackendMissingCard(view: HTMLElement): void {
    this._clearBootstrapLoadingPlaceholder();
    const isZh = this._zh();
    const card = view.createEl("div", { cls: "paperforge-setup-cta" });
    card.createEl("div", {
      cls: "paperforge-setup-cta-title",
      text: t("backend_missing_title") || "PaperForge Core not detected",
    });
    const bodyText =
      this._loadFailureKind === "config_missing"
        ? this._sanitizeRecoveryText(t("dash_config_missing"))
        : isZh
          ? "PaperForge 内核暂未响应。请打开「设置 → 存储与维护」检查或修复本地内核后重试。"
          : "PaperForge Core did not answer. Open Settings → Storage & Maintenance to check or repair the local engine, then retry.";
    card.createEl("div", {
      cls: "paperforge-setup-cta-body",
      text: bodyText,
    });
    const btn = card.createEl("button", {
      cls: "paperforge-contextual-btn primary",
      text: t("backend_missing_btn") || "Open Setup",
    });
    btn.addEventListener("click", () => {
      const plugin = this._pf() as
        | Pick<IPluginRef, "openSetupJourney">
        | undefined;
      if (!plugin?.openSetupJourney?.()) {
        pfNotify(this._pf() ?? this.app, t("dash_setup_unavailable"), 6000);
      }
    });
  }

  /** #244: recovery guidance belongs to the Dashboard shell, not one mode.
   * A refresh can fail while paper/collection mode still renders a
   * stale-but-useful read model; the one-click Setup entry must appear there
   * too. */
  private _renderBackendBanner(): void {
    if (!this._contentEl) return;
    if (this._backendUnavailable || !this._getClient()) {
      this._clearRecoveryError();
      this._renderBackendMissingCard(this._contentEl);
      return;
    }
    if (this._recoveryState) {
      return;
    }
    const pfPlugin = this._pf();
    const syncErr = pfPlugin?.getLastAutoSyncError?.();
    if (syncErr?.message) {
      const bar = this._contentEl.createDiv({
        cls: "pf-upgrade-banner pf-autosync-error-banner",
        attr: { role: "status", "data-pf-testid": "autosync-error-banner" },
      });
      const copy = bar.createDiv({ cls: "pf-upgrade-banner-copy" });
      copy.createEl("div", {
        cls: "pf-upgrade-banner-title",
        text: t("main_autosync_failed_title"),
      });
      copy.createEl("div", {
        cls: "pf-upgrade-banner-desc",
        text: this._sanitizeRecoveryText(syncErr.message),
      });
      const retryBtn = bar.createEl("button", {
        cls: "pf-action-btn",
        type: "button",
        text: t("main_autosync_retry"),
      });
      retryBtn.addEventListener("click", () => {
        pfPlugin?.triggerManualSync?.();
      });
    }
  }

  /* ── System Status Row helper ── */
  _renderSystemStatusRow(
    container: HTMLElement,
    label: string,
    status: string,
    detail: string
  ) {
    const isOk = status === "healthy" || status === "configured";
    const isOpt = status === "optional";
    const row = container.createEl("div", {
      cls: `paperforge-status-row pf-kv-row${isOk ? " is-quiet" : isOpt ? " is-optional" : " is-warn"}`,
    });
    const keyWrap = row.createEl("span", { cls: "pf-kv-key" });
    const dot = keyWrap.createEl("span", { cls: "paperforge-status-dot" });
    if (isOk) {
      dot.classList.add("ok", "is-quiet");
    } else if (isOpt) {
      dot.classList.add("optional");
    } else {
      dot.classList.add("fail");
    }
    keyWrap.createEl("span", { cls: "paperforge-status-label", text: label });
    row.createEl("span", {
      cls: "paperforge-status-detail pf-kv-val",
      text: detail || "",
    });
    return row;
  }

  /* ── Per-Paper Mode Render: Reading Companion ── */
  _renderPaperMode() {
    const entry = this._currentPaperEntry;
    const key = this._currentPaperKey;
    if (!this._contentEl) return;
    if (!key) {
      this._renderEmptyState(
        this._contentEl,
        t("pdf_select_paper_hint") || "Select a paper to view details."
      );
      return;
    }
    if (!entry) {
      this._contentEl.createEl("div", {
        cls: "paperforge-content-placeholder",
        text: t("dash_paper_not_found").replace("{key}", key),
      });
      return;
    }
    const view = this._contentEl.createEl("div", {
      cls: "paperforge-paper-view",
    });
    this._hideFigureZoomPeek();
    this._companionPaperViewEl = view;
    try {
      (
        this.app?.workspace as unknown as {
          trigger?: (ev: string, payload?: unknown) => void;
        }
      )?.trigger?.("paperforge:companion-opened", {
        mode: "paper",
        paperKey: key,
      });
    } catch {
      // Non-fatal in minimal mock workspaces
    }
    if (
      this._companionTransMode === "side_by_side" &&
      !this._companionYieldOverridden
    ) {
      view.classList.add("is-auto-yield");
    }
    const header = view.createEl("div", {
      cls: "paperforge-paper-header is-compact",
    });
    const titleEl = header.createEl("div", {
      cls: "paperforge-paper-title pf-copy",
      text: entry.title || "Untitled",
      attr: { title: entry.title || "" },
    });
    titleEl.addEventListener("click", () => {
      navigator.clipboard.writeText(entry.title || "");
      pfNotify(this._pf() ?? this.app, t("dash_title_copied"));
    });
    const noteLink = entry.main_note_path || entry.note_path || null;
    bindObsidianHoverPreview(this.app, titleEl, "paperforge", noteLink);
    header.addEventListener("contextmenu", (ev: MouseEvent) => {
      const pfPlugin = this._pf();
      openUnifiedPaperContextMenu(ev, {
        key: key!,
        title: entry.title || key!,
        notePath: noteLink,
        hasPdf: Boolean(entry.pdf_path || entry.has_pdf),
        onOpenNote: () => {
          if (noteLink || key) {
            void openVaultFileSafely(this.app, {
              filePath: noteLink,
              zoteroKey: key,
              preferRootLeaf: true,
            });
          }
        },
        onOpenPdf: () => void pfPlugin?.openPaperPdf?.(key),
        onOpenSplit:
          typeof pfPlugin?.openPaperSplitReading === "function"
            ? () => void pfPlugin.openPaperSplitReading(key, noteLink)
            : undefined,
        onRunOcr:
          typeof pfPlugin?.requestOcrRun === "function"
            ? () =>
                void pfPlugin.requestOcrRun({ kind: "papers", keys: [key!] })
            : undefined,
      });
    });
    const isZh = this._zh();
    const meta = header.createEl("div", { cls: "paperforge-paper-meta" });
    if (entry.authors && entry.authors.length > 0) {
      const authorsRow = meta.createEl("div", {
        cls: "paperforge-paper-meta-authors",
      });
      const authorsWrap = authorsRow.createEl("span", {
        cls: "paperforge-paper-authors-wrap",
      });
      if (entry.authors.length > 2) {
        let expanded = false;
        const collapsedText = entry.authors.slice(0, 2).join(", ");
        const fullText = entry.authors.join(", ");
        const remaining = entry.authors.length - 2;
        const authorsText = authorsWrap.createEl("span", {
          cls: "paperforge-paper-authors",
          text: collapsedText,
          attr: { "data-pf-testid": "paper-authors-text" },
        });
        const expandBtn = authorsWrap.createEl("button", {
          cls: "pf-authors-expand-pill",
          type: "button",
          text: `+${remaining} ▾`,
          attr: {
            "data-pf-testid": "paper-authors-expand",
            "aria-expanded": "false",
            title: fullText,
          },
        });
        expandBtn.addEventListener("click", () => {
          expanded = !expanded;
          authorsText.setText(expanded ? fullText : collapsedText);
          expandBtn.setText(
            expanded ? (isZh ? "收起 ▴" : "Less ▴") : `+${remaining} ▾`
          );
          expandBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
          authorsWrap.classList.toggle("is-expanded", expanded);
        });
      } else {
        authorsWrap.createEl("span", {
          cls: "paperforge-paper-authors",
          text: entry.authors.join(", "),
          attr: { "data-pf-testid": "paper-authors-text" },
        });
      }
    }
    if (entry.journal || entry.year) {
      const venueRow = meta.createEl("div", {
        cls: "paperforge-paper-meta-venue",
      });
      if (entry.journal) {
        venueRow.createEl("span", {
          cls: "paperforge-paper-journal",
          text: String(entry.journal),
        });
      }
      if (entry.year) {
        venueRow.createEl("span", {
          cls: `paperforge-paper-year pf-tnum${entry.journal ? " has-journal" : ""}`,
          text: String(entry.year),
        });
      }
    }
    const savedProgressLabel = key
      ? formatReadingProgressLabel(getReadingProgress(key), isZh)
      : "";
    if (entry.journal_partition || savedProgressLabel) {
      const badgesRow = meta.createEl("div", {
        cls: "paperforge-paper-meta-badges",
      });
      if (entry.journal_partition) {
        const cleanedPartition = String(entry.journal_partition)
          .trim()
          .replace(/[。.]+$/u, "");
        if (cleanedPartition) {
          const isTopTier = /(^|[\s·/])(Q1|1区|中科院1区|医学1区)/i.test(
            cleanedPartition
          );
          badgesRow.createEl("span", {
            cls: `pf-base-quartile-pill pf-meta-partition-pill${isTopTier ? " is-q1" : ""}`,
            text: cleanedPartition,
          });
        }
      }
      if (savedProgressLabel) {
        badgesRow.createEl("span", {
          cls: "pf-read-progress-pill pf-tnum",
          attr: { "data-pf-testid": "companion-reading-progress-pill" },
          text: savedProgressLabel,
        });
      }
    }
    const strip = view.createEl("div", { cls: "paperforge-status-strip" });
    const stripLeft = strip.createEl("div", {
      cls: "paperforge-status-strip-left",
    });
    const stripRight = strip.createEl("div", {
      cls: "paperforge-status-strip-right",
    });
    const isRunningLive = Boolean(key && this._pf()?.isOcrRunningForKey?.(key));
    this._lastActivePaperRunningState = isRunningLive;
    const hasValidVectors = (entry.valid_vector_count ?? 0) > 0;
    const derivedStatus: CanonicalIndexStatus = isRunningLive
      ? "indexing"
      : entry.index_status &&
          !(entry.index_status === "indexed_text_only" && hasValidVectors) &&
          [
            "no_pdf",
            "pdf_only",
            "indexing",
            "needs_repair",
            "indexed_text_only",
            "indexed",
          ].includes(entry.index_status)
        ? (entry.index_status as CanonicalIndexStatus)
        : ["failed", "blocked", "done_incomplete"].includes(
              entry.ocr_status || ""
            )
          ? "needs_repair"
          : ["queued", "processing"].includes(entry.ocr_status || "")
            ? "indexing"
            : entry.ocr_status === "done" || hasValidVectors
              ? hasValidVectors
                ? "indexed"
                : "indexed_text_only"
              : entry.has_pdf
                ? "pdf_only"
                : "no_pdf";
    const statusLang = isZh ? "zh" : "en";
    const statusBadgeMeta: Record<
      CanonicalIndexStatus,
      { cls: string; text: string }
    > = {
      indexed: {
        cls: "is-done",
        text: formatCanonicalIndexStatusLabel("indexed", statusLang),
      },
      indexed_text_only: {
        cls: "is-info",
        text: formatCanonicalIndexStatusLabel("indexed_text_only", statusLang),
      },
      indexing: {
        cls: "is-running",
        text: formatCanonicalIndexStatusLabel("indexing", statusLang),
      },
      needs_repair: {
        cls: "is-warn",
        text: formatCanonicalIndexStatusLabel("needs_repair", statusLang),
      },
      no_pdf: {
        cls: "is-muted",
        text: formatCanonicalIndexStatusLabel("no_pdf", statusLang),
      },
      pdf_only: {
        cls: "is-pending",
        text: formatCanonicalIndexStatusLabel("pdf_only", statusLang),
      },
    };
    const metaBadge =
      statusBadgeMeta[derivedStatus] || statusBadgeMeta.pdf_only;
    stripLeft.createEl("span", {
      cls: `pf-badge-outline ${metaBadge.cls}`,
      text: metaBadge.text,
      attr: { "data-pf-testid": "paper-index-status-badge" },
    });
    if (
      entry.deep_reading_status === "done" ||
      entry.deep_reading_status === "complete"
    ) {
      stripLeft.createEl("span", {
        cls: "pf-badge-outline is-done",
        text: t("dash_pill_deep"),
      });
    }
    const activeLeafType = (
      this.app?.workspace as unknown as {
        activeLeaf?: { view?: { getViewType?: () => string } };
      }
    )?.activeLeaf?.view?.getViewType?.();
    const isReadingPdf = activeLeafType === VIEW_TYPE_PAPERFORGE_PDF;
    if (entry.pdf_path) {
      const pdfBtn = stripRight.createEl("button", {
        cls: `paperforge-contextual-btn${isReadingPdf ? "" : " primary"}`,
        attr: { "data-pf-testid": "open-pdf" },
      });
      const pdfIcon = pdfBtn.createEl("span", {
        cls: "paperforge-contextual-btn-icon",
      });
      setPfIcon(pdfIcon, "file-text", 14);
      pdfBtn.createEl("span", { text: t("base_open_pdf") });
      pdfBtn.addEventListener("click", () => {
        const pfPlugin = this._pf();
        if (key && typeof pfPlugin?.openPaperPdf === "function") {
          void pfPlugin.openPaperPdf(key);
          return;
        }
        const pathMatch = entry.pdf_path.match(/\[\[([^\]]+)\]\]/);
        const isWikilink = pathMatch !== null;
        const targetPath = (pathMatch ? pathMatch[1] : entry.pdf_path)
          .replace(/^absolute:/i, "")
          .trim();
        if (path.isAbsolute(targetPath)) {
          this._openExternalPath(targetPath);
          return;
        }
        if (isWikilink) {
          // Vault-relative wikilink body: resolve through Obsidian's VFS safely.
          const file = this.app.vault.getAbstractFileByPath(targetPath);
          if (file) {
            void openVaultFileSafely(this.app, {
              filePath: targetPath,
              preferRootLeaf: true,
            });
            return;
          }
          this._setRecoveryError(
            t("dash_pdf_missing") || "PDF not found",
            targetPath,
            [
              {
                label: t("dash_sync_library"),
                primary: true,
                run: () => void this._runLibrarySync(),
              },
            ]
          );
          return;
        }
        // Junction-inside-vault paths (System/Zotero → outside storage) are
        // valid on the OS but invisible to Obsidian's VFS — open with the
        // system default app instead of failing.
        const base = (this.app.vault.adapter as any).getBasePath?.() ?? "";
        const openPdf = (Platform as any).openPath;
        if (base && typeof openPdf === "function") {
          openPdf.call(Platform, path.join(base, targetPath));
        } else {
          this._setRecoveryError(
            t("dash_pdf_missing") || "PDF not found",
            targetPath,
            [
              {
                label: t("dash_sync_library"),
                primary: true,
                run: () => void this._runLibrarySync(),
              },
            ]
          );
        }
      });
      if (noteLink) {
        const splitBtn = stripRight.createEl("button", {
          cls: "paperforge-contextual-btn is-icon-only",
          attr: {
            type: "button",
            "data-pf-testid": "open-split-reading",
            "aria-label": t("dash_btn_split_read"),
            title: t("dash_btn_split_read"),
          },
        });
        const splitIcon = splitBtn.createEl("span", {
          cls: "paperforge-contextual-btn-icon",
        });
        setPfIcon(splitIcon, "columns-2", 14);
        splitBtn.addEventListener("click", () => {
          const pfPlugin = this._pf();
          if (key && typeof pfPlugin?.openPaperSplitReading === "function") {
            void pfPlugin.openPaperSplitReading(key, noteLink);
          }
        });
      }
    }
    if (noteLink) {
      const isPrimaryNote = !entry.pdf_path;
      const noteBtn = stripRight.createEl("button", {
        cls: isPrimaryNote
          ? "paperforge-contextual-btn primary"
          : "paperforge-contextual-btn is-icon-only",
        attr: {
          type: "button",
          "data-pf-testid": "open-paper-note",
          "aria-label": t("base_open_note") || "打开笔记",
          title: t("base_open_note") || "打开笔记",
        },
      });
      const noteIcon = noteBtn.createEl("span", {
        cls: "paperforge-contextual-btn-icon",
      });
      setPfIcon(noteIcon, "book-open", 14);
      if (isPrimaryNote) {
        noteBtn.createEl("span", {
          text: t("base_open_note") || "打开笔记",
        });
      }
      noteBtn.addEventListener("click", () => {
        void openVaultFileSafely(this.app, {
          filePath: noteLink,
          zoteroKey: key,
          preferRootLeaf: true,
        });
      });
    }
    if (key) {
      const aiHandoffBtn = stripRight.createEl("button", {
        cls: "paperforge-contextual-btn is-icon-only pf-ai-handoff-btn",
        attr: {
          type: "button",
          "data-pf-testid": "paper-ai-handoff-btn",
          "aria-label": isZh ? "复制 AI 精读指令" : "Copy AI deep-read prompt",
          title: isZh ? "复制 AI 精读指令" : "Copy AI deep-read prompt",
        },
      });
      const aiIcon = aiHandoffBtn.createEl("span", {
        cls: "paperforge-contextual-btn-icon",
      });
      setPfIcon(aiIcon, "sparkles", 14);
      aiHandoffBtn.addEventListener("click", () => {
        const prompt = buildMcpDeepReadPrompt(key, entry.title);
        navigator.clipboard
          ?.writeText(prompt)
          .then(() => {
            setPfIcon(aiIcon, "check", 14);
            pfNotify(
              this._pf() ?? this.app,
              isZh
                ? "已复制 AI 精读指令，直接粘贴到你的 AI 助手"
                : "Copied AI deep-read prompt — paste into your AI assistant"
            );
          })
          .catch(() => {
            this._setRecoveryError(t("dash_clipboard_failed"), prompt, []);
          });
      });
    }
    if (derivedStatus === "pdf_only" && key) {
      const idxBtn = stripRight.createEl("button", {
        cls: "paperforge-contextual-btn is-icon-only",
        attr: {
          type: "button",
          "data-pf-testid": "sidebar-index-paper",
          "aria-label": t("dash_index_this_paper") || "为本篇建立索引",
          title: t("dash_index_this_paper") || "为本篇建立索引",
        },
      });
      const idxIcon = idxBtn.createEl("span", {
        cls: "paperforge-contextual-btn-icon",
      });
      setPfIcon(idxIcon, "database", 14);
      idxBtn.addEventListener("click", () => {
        const pfPlugin = this._pf();
        if (typeof pfPlugin?.requestIndexRun === "function") {
          void pfPlugin.requestIndexRun({ kind: "papers", keys: [key!] });
        } else if (typeof pfPlugin?.requestOcrRun === "function") {
          void pfPlugin.requestOcrRun({ kind: "papers", keys: [key!] });
        }
      });
    } else if (derivedStatus === "needs_repair" && key) {
      const repairRow = view.createEl("div", {
        cls: "pf-sb-index-summary is-actionable",
        attr: { "data-pf-testid": "sidebar-needs-repair-row" },
      });
      repairRow.createEl("span", {
        cls: "pf-sb-vectors-status",
        text: isZh ? "全文解析待修复" : "OCR needs repair",
      });
      const pfPlugin = this._pf();
      if (typeof pfPlugin?.openOcrDiagnostic === "function") {
        const diagBtn = repairRow.createEl("button", {
          cls: "paperforge-contextual-btn pf-sb-vectors-btn",
          attr: { type: "button", "data-pf-testid": "sidebar-open-diagnostic" },
        });
        diagBtn.createEl("span", {
          text: isZh ? "查看诊断" : "Diagnose",
        });
        diagBtn.addEventListener("click", () => {
          pfPlugin.openOcrDiagnostic?.(key);
        });
      }
      const retryBtn = repairRow.createEl("button", {
        cls: "paperforge-contextual-btn pf-sb-vectors-btn",
        attr: { type: "button", "data-pf-testid": "sidebar-retry-ocr" },
      });
      retryBtn.createEl("span", {
        text: isZh ? "重新解析" : "Re-run OCR",
      });
      retryBtn.addEventListener("click", () => {
        retryBtn.disabled = true;
        if (typeof pfPlugin?.requestIndexRun === "function") {
          void pfPlugin
            .requestIndexRun({ kind: "papers", keys: [key], force: true })
            .finally(() => {
              retryBtn.disabled = false;
            });
        } else if (typeof pfPlugin?.requestOcrRun === "function") {
          void pfPlugin
            .requestOcrRun({ kind: "papers", keys: [key] })
            .finally(() => {
              retryBtn.disabled = false;
            });
        } else {
          retryBtn.disabled = false;
        }
      });
    } else if (derivedStatus === "indexed_text_only") {
      const hintRow = view.createEl("div", {
        cls: "pf-sb-index-summary is-actionable",
        attr: { "data-pf-testid": "sidebar-vectors-pending-row" },
      });
      const statusText = hintRow.createEl("span", {
        cls: "pf-sb-vectors-status",
        text: t("dash_vectors_pending") || "待补全语义向量",
      });
      const buildVecBtn = hintRow.createEl("button", {
        cls: "paperforge-contextual-btn pf-sb-vectors-btn",
        attr: { type: "button", "data-pf-testid": "sidebar-build-vectors" },
      });
      buildVecBtn.createEl("span", {
        text: t("dash_build_vectors_btn") || "补全向量",
      });
      this._syncSidebarVectorsRow(hintRow);
      buildVecBtn.addEventListener("click", () => {
        buildVecBtn.disabled = true;
        const pfPlugin = this._pf();
        if (typeof pfPlugin?.requestIndexRun === "function") {
          void pfPlugin
            .requestIndexRun({ kind: "papers", keys: [key!] })
            .finally(() => {
              if (hintRow.isConnected) {
                this._syncSidebarVectorsRow(hintRow);
              }
            });
        } else {
          const client = this._getClient() as {
            embedBuild?: (opts?: { keys?: string[] }) => Promise<unknown>;
          } | null;
          if (typeof client?.embedBuild === "function") {
            void client.embedBuild({ keys: [key!] }).finally(() => {
              if (hintRow.isConnected) {
                this._syncSidebarVectorsRow(hintRow);
              }
            });
          } else {
            buildVecBtn.disabled = false;
          }
        }
      });
      const client = this._getClient();
      if (typeof client?.getLocalEmbedStatus === "function") {
        void client
          .getLocalEmbedStatus()
          .then((st) => {
            if (!hintRow.isConnected) return;
            const externalActive =
              st?.active_job_kind === "embed" ||
              st?.active_job_kind === "embed.model_install" ||
              Number(st?.external_build_pid) > 0;
            this._syncSidebarVectorsRow(hintRow, externalActive);
          })
          .catch(() => {
            // Non-fatal: keep manual trigger button synced with orb state
          });
      }
    }
    this._renderPaperPulseAndLenses(view, key, entry);
  }

  private _syncSidebarVectorsRow(
    rowEl?: HTMLElement | null,
    externalActive = false
  ): void {
    const row =
      rowEl ??
      (this._contentEl?.querySelector(
        '[data-pf-testid="sidebar-vectors-pending-row"]'
      ) as HTMLElement | null);
    if (!row || !row.isConnected) return;
    const statusText = row.querySelector<HTMLElement>(".pf-sb-vectors-status");
    const buildVecBtn = row.querySelector<HTMLButtonElement>(
      '[data-pf-testid="sidebar-build-vectors"]'
    );
    if (!statusText || !buildVecBtn) return;

    const pfPlugin = this._pf();
    const tasks = (pfPlugin?.getActiveBackgroundTasks?.() ?? []) as Array<{
      kind?: string;
      progressPct?: number;
      current?: number;
      total?: number;
    }>;
    const activeVecTask = tasks.find(
      (tk) => tk.kind === "embed" || tk.kind === "index"
    );
    if (activeVecTask || externalActive) {
      let pctSuffix = "";
      if (
        typeof activeVecTask?.progressPct === "number" &&
        Number.isFinite(activeVecTask.progressPct)
      ) {
        pctSuffix = ` ${Math.max(0, Math.min(100, Math.round(activeVecTask.progressPct)))}%`;
      } else if (
        activeVecTask?.total &&
        activeVecTask.total > 0 &&
        typeof activeVecTask.current === "number"
      ) {
        const p = Math.max(
          0,
          Math.min(
            100,
            Math.round((activeVecTask.current / activeVecTask.total) * 100)
          )
        );
        pctSuffix = ` ${p}%`;
      }
      statusText.setText(
        `${t("dash_vectors_building") || "正在后台补全语义向量…"}${pctSuffix}`
      );
      buildVecBtn.disabled = true;
      buildVecBtn.classList.add("pf-is-hidden");
    } else {
      statusText.setText(t("dash_vectors_pending") || "待补全语义向量");
      buildVecBtn.disabled = false;
      buildVecBtn.classList.remove("pf-is-hidden");
    }
  }

  private _setCompanionLens(
    lens: "outline" | "memory" | "figures" | "annotations"
  ): void {
    this._activeCompanionLens = lens;
    this._hideFigureZoomPeek();
    for (const [id, chip] of this._companionLensChips) {
      const active = id === lens;
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-selected", active ? "true" : "false");
    }
    for (const [id, panel] of this._companionLensPanels) {
      panel.classList.toggle("pf-is-hidden", id !== lens);
    }
    if (lens === "annotations") {
      const targetKey = String(this._currentPaperKey || "").trim();
      const cached = targetKey
        ? this._companionAnnCache?.get(targetKey)
        : undefined;
      const isFresh =
        Boolean(cached) &&
        (this._companionAnnLiveCount === null ||
          this._companionAnnLiveCount === undefined ||
          cached!.count === this._companionAnnLiveCount);
      if (!isFresh) {
        this._refreshCompanionAnnotationsLens(targetKey, true);
      }
    }
  }

  private _refreshCompanionAnnotationsLens(
    paperKey?: string,
    forceRefresh = false
  ): void {
    const targetKey = String(paperKey || this._currentPaperKey || "").trim();
    const panel = this._companionLensPanels.get("annotations");
    if (!targetKey || !panel) return;
    if (forceRefresh) {
      this._companionAnnCache?.delete(targetKey);
    }
    this._renderCompanionAnnotationsLens(panel, targetKey, { forceRefresh });
  }

  private _updateCompanionLensCount(lens: string, count: number): void {
    const el = this._companionLensCountEls.get(lens);
    if (!el) return;
    el.textContent = count > 0 ? String(count) : "";
  }

  private _renderPaperPulseAndLenses(
    view: HTMLElement,
    key: string,
    entry: Record<string, any>
  ): void {
    const isZh = this._zh();
    this._companionAnnLiveCount = null;
    this._companionLensChips.clear();
    this._companionLensPanels.clear();
    this._companionLensCountEls.clear();

    // Auto-yield compact strip (visible when side_by_side translation is active)
    const yieldBar = view.createEl("div", {
      cls: "pf-companion-yield-bar",
      attr: { "data-pf-testid": "companion-yield-bar" },
    });
    yieldBar.createEl("span", {
      text: isZh
        ? "并排翻译中 · 已自动精简侧栏"
        : "Side-by-side active · sidebar yielded",
    });
    const restoreBtn = yieldBar.createEl("button", {
      cls: "pf-companion-ann-action-btn",
      attr: { type: "button", "data-pf-testid": "companion-yield-restore" },
      text: isZh ? "展开" : "Expand",
    });
    restoreBtn.addEventListener("click", () => {
      this._companionYieldOverridden = true;
      view.classList.remove("is-auto-yield");
    });

    // Paper Pulse Strip: 2px reading progress hairline + 4 single-focus Lens chips
    const pulse = view.createEl("div", {
      cls: "pf-companion-pulse-strip",
      attr: { "data-pf-testid": "companion-paper-pulse" },
    });
    const track = pulse.createEl("div", { cls: "pf-companion-pulse-track" });
    this._companionPulseFillEl = track.createEl("div", {
      cls: "pf-companion-pulse-fill",
      attr: { "data-pf-testid": "companion-pulse-progress" },
    });
    const initialPct = Math.max(
      0,
      Math.min(
        100,
        this._companionProgressPct || Number(entry.reading_progress ?? 0) || 0
      )
    );
    this._companionPulseFillEl.style.width = `${initialPct.toFixed(1)}%`;

    const chipRow = pulse.createEl("div", {
      cls: "pf-companion-lens-chips",
      attr: { role: "tablist" },
    });
    const lensDefs: Array<{
      id: "outline" | "memory" | "figures" | "annotations";
      label: string;
    }> = [
      { id: "outline", label: isZh ? "大纲" : "Outline" },
      { id: "memory", label: isZh ? "记忆" : "Memory" },
      { id: "figures", label: isZh ? "图表" : "Figures" },
      { id: "annotations", label: isZh ? "批注" : "Notes" },
    ];
    for (const def of lensDefs) {
      const chip = chipRow.createEl("button", {
        cls: `pf-companion-lens-chip${this._activeCompanionLens === def.id ? " is-active" : ""}`,
        attr: {
          type: "button",
          role: "tab",
          "data-pf-testid": `companion-lens-${def.id}`,
          "aria-selected":
            this._activeCompanionLens === def.id ? "true" : "false",
        },
      });
      chip.createEl("span", { text: def.label });
      const countEl = chip.createEl("span", {
        cls: "pf-companion-lens-count pf-tnum",
        text: "",
      });
      this._companionLensCountEls.set(def.id, countEl);
      this._companionLensChips.set(def.id, chip);
      chip.addEventListener("click", () => this._setCompanionLens(def.id));
    }

    const lensBody = view.createEl("div", {
      cls: "pf-companion-lens-body",
      attr: { "data-pf-testid": "companion-lens-body" },
    });

    const outlinePanel = lensBody.createEl("div", {
      cls: `pf-companion-lens-panel${this._activeCompanionLens !== "outline" ? " pf-is-hidden" : ""}`,
      attr: {
        "data-pf-testid": "companion-panel-outline",
        "data-lens": "outline",
      },
    });
    const memoryPanel = lensBody.createEl("div", {
      cls: `pf-companion-lens-panel${this._activeCompanionLens !== "memory" ? " pf-is-hidden" : ""}`,
      attr: {
        "data-pf-testid": "companion-panel-memory",
        "data-lens": "memory",
      },
    });
    const figuresPanel = lensBody.createEl("div", {
      cls: `pf-companion-lens-panel${this._activeCompanionLens !== "figures" ? " pf-is-hidden" : ""}`,
      attr: {
        "data-pf-testid": "companion-panel-figures",
        "data-lens": "figures",
      },
    });
    const annotationsPanel = lensBody.createEl("div", {
      cls: `pf-companion-lens-panel${this._activeCompanionLens !== "annotations" ? " pf-is-hidden" : ""}`,
      attr: {
        "data-pf-testid": "companion-panel-annotations",
        "data-lens": "annotations",
      },
    });

    this._companionLensPanels.set("outline", outlinePanel);
    this._companionLensPanels.set("memory", memoryPanel);
    this._companionLensPanels.set("figures", figuresPanel);
    this._companionLensPanels.set("annotations", annotationsPanel);

    // Memory Lens (6-facet Living Memory Card + DeepLinks + Next Step)
    this._renderLivingMemoryCard(memoryPanel, key);
    if (
      entry.next_step === "ready" &&
      (entry.deep_reading_status === "done" ||
        entry.deep_reading_status === "complete")
    ) {
      const complete = memoryPanel.createEl("div", {
        cls: "paperforge-complete-row",
      });
      const checkEl = complete.createEl("span", { cls: "pf-complete-icon" });
      setPfIcon(checkEl, "check", 14);
      complete.createEl("span", { text: t("dash_ready_to_use") });
    } else if (
      entry.has_pdf === false ||
      entry.index_status === "no_pdf" ||
      (entry.next_step && entry.next_step !== "ocr")
    ) {
      this._renderNextStepCard(memoryPanel, entry, key);
    }
    this._renderRecentDiscussionCard(memoryPanel, entry);
    this._renderPaperTechnicalDetails(memoryPanel, entry);
    this._renderRelatedPapersSection(memoryPanel, key);

    // Figures Lens (collapsed behind 图表 Lens with leftward hover Zoom Peek)
    if (key) {
      this._renderPaperFiguresSection(figuresPanel, key);
      this._renderCompanionOutlineLens(outlinePanel, key);
      this._renderCompanionAnnotationsLens(annotationsPanel, key);
    }

    // Low-frequency Version History entry stays cleanly inside Memory lens
    const verFooter = memoryPanel.createEl("div", {
      cls: "paperforge-technical-footer",
    });
    const verBtn = verFooter.createEl("button", {
      cls: "pf-btn pf-btn-ghost",
      attr: { "data-pf-testid": "version-history" },
    });
    verBtn.createEl("span", { text: t("version_panel_title") });
    verBtn.addEventListener("click", () => {
      const k = key!;
      void (async () => {
        const client = this._getClient();
        if (!client) {
          pfNotify(
            this._pf() ?? this.app,
            t("runtime_not_available") || "Environment unavailable"
          );
          return;
        }
        try {
          const show = await client.versionsShow(k);
          const onRestored = () => {
            this._memoryCardCache.delete(k);
            this._companionAnnCache.delete(k);
            void this._refreshCurrentMode();
          };
          const resetLive =
            typeof client.versionsResetLive === "function"
              ? () => client.versionsResetLive(k)
              : undefined;
          const modalOpts = {
            isRestored: show.restored_pinned,
            sidecarImpact: show.sidecar_impact,
          };
          if (show.versions.length > 0) {
            new VersionRestoreModal(
              this.app,
              k,
              show.versions,
              show.current_label,
              show.current_path,
              (label) => client.versionsRestore(k, label),
              onRestored,
              resetLive,
              undefined,
              modalOpts
            ).open();
            return;
          }
          const backups = await client.versionsBackups(k);
          if (backups.length > 0) {
            new VersionRestoreModal(
              this.app,
              k,
              backups,
              "",
              show.current_path,
              (label) => client.versionsRestore(k, label),
              onRestored,
              resetLive,
              undefined,
              modalOpts
            ).open();
          } else {
            pfNotify(
              this._pf() ?? this.app,
              t("ocr_ws_restore_unavailable") || "No backup versions available"
            );
          }
        } catch (err: any) {
          this._setRecoveryError(
            t("version_error_read") || "无法读取版本历史",
            err?.message || String(err),
            [
              {
                label: t("dash_recovery_retry") || "重试",
                primary: true,
                run: () => verBtn.click(),
              },
            ]
          );
        }
      })();
    });
  }

  private _renderCompanionOutlineLens(panel: HTMLElement, key: string): void {
    const isZh = this._zh();
    const renderItems = (
      items: Array<{
        title: string;
        level: number;
        page: number;
        bbox?: number[];
      }>
    ) => {
      if (!panel.isConnected) return;
      panel.empty();
      this._updateCompanionLensCount("outline", items.length);
      if (items.length === 0) {
        panel.createEl("div", {
          cls: "paperforge-content-placeholder",
          text: isZh ? "暂无结构大纲" : "No outline detected",
        });
        return;
      }
      const pfPlugin = this._pf();
      for (const item of items) {
        const isActive = item.page === this._companionActivePage;
        const row = panel.createEl("button", {
          cls: `pf-companion-outline-row${isActive ? " is-active-page" : ""}`,
          attr: {
            type: "button",
            "data-pf-testid": "companion-outline-row",
            "data-page": String(item.page),
          },
        });
        row.style.paddingLeft = `${6 + Math.max(0, Math.min(3, item.level - 1)) * 12}px`;
        row.createEl("span", { cls: "pf-companion-outline-dot" });
        row.createEl("span", {
          cls: "pf-companion-outline-title",
          text: item.title,
          attr: { title: item.title },
        });
        row.createEl("span", {
          cls: "pf-companion-outline-page",
          text: `P${item.page}`,
        });
        row.addEventListener("click", () => {
          void pfPlugin?.openPaperPdf?.(key, {
            page: item.page,
            focusRects: item.bbox ? [item.bbox] : undefined,
            focusLabel: item.title,
          });
        });
      }
    };

    const cached = this._companionOutlineCache.get(key);
    if (cached) {
      renderItems(cached);
      return;
    }

    const client = this._getClient();
    if (!client || typeof client.paperBoard !== "function") {
      renderItems([]);
      return;
    }
    type RawOutlineNode = {
      title?: string;
      text?: string;
      depth?: number;
      level?: number;
      page?: number;
      page_span?: number[];
      bbox_norm?: number[];
      children?: RawOutlineNode[];
    };
    const parseOutlineNodes = (
      nodes: RawOutlineNode[] | undefined,
      fallbackDepth = 1
    ): Array<{
      title: string;
      level: number;
      page: number;
      bbox?: number[];
    }> => {
      if (!Array.isArray(nodes)) return [];
      const out: Array<{
        title: string;
        level: number;
        page: number;
        bbox?: number[];
      }> = [];
      const walk = (list: RawOutlineNode[], depthHint: number) => {
        for (const n of list) {
          if (!n) continue;
          const title = String(n.title || n.text || "").trim();
          const rawDepth = Number(n.depth);
          const rawLevel = Number(n.level);
          const level =
            Number.isFinite(rawDepth) && rawDepth >= 1
              ? Math.trunc(rawDepth)
              : Number.isFinite(rawLevel) && rawLevel >= 1
                ? Math.max(1, Math.trunc(rawLevel) - 1)
                : depthHint;
          const spanPage =
            Array.isArray(n.page_span) && n.page_span.length > 0
              ? Number(n.page_span[0])
              : NaN;
          const rawPage = Number.isFinite(spanPage)
            ? spanPage
            : Number(n.page ?? 1);
          const page =
            Number.isFinite(rawPage) && rawPage >= 1 ? Math.trunc(rawPage) : 1;
          const bbox =
            Array.isArray(n.bbox_norm) &&
            n.bbox_norm.length >= 4 &&
            n.bbox_norm.slice(0, 4).every((v) => Number.isFinite(Number(v)))
              ? n.bbox_norm.slice(0, 4).map(Number)
              : undefined;
          if (title) {
            out.push({ title, level, page, bbox });
          }
          if (Array.isArray(n.children) && n.children.length > 0) {
            walk(n.children, level + 1);
          }
        }
      };
      walk(nodes, fallbackDepth);
      return out;
    };
    void (
      this._fetchPaperBoardDedup(client, key) as Promise<{
        tier1_inventory?: { structure_tree?: { nodes?: unknown[] } };
      } | null>
    )
      .then((board) => {
        // Canonical Rust daemon PaperBoardDto path: tier1_inventory.structure_tree.nodes
        const rawNodes = board?.tier1_inventory?.structure_tree?.nodes as
          | RawOutlineNode[]
          | undefined;
        const parsed = parseOutlineNodes(rawNodes);
        this._setBoundedCache(this._companionOutlineCache, key, parsed, 40);
        if (
          (this._currentPaperKey && this._currentPaperKey !== key) ||
          !panel.isConnected
        )
          return;
        renderItems(parsed);
      })
      .catch(() => {
        if (
          (this._currentPaperKey && this._currentPaperKey !== key) ||
          !panel.isConnected
        )
          return;
        renderItems([]);
      });
  }

  private _renderCompanionAnnotationsLens(
    panel: HTMLElement,
    key: string,
    opts?: { forceRefresh?: boolean }
  ): void {
    const isZh = this._zh();
    const wasConnected = panel.isConnected;
    const reqSeq = (this._companionAnnReqSeq =
      (this._companionAnnReqSeq || 0) + 1);
    const client = this._getClient() as {
      listAnnotations?: (k: string) => Promise<
        Array<{
          ann_id?: string;
          id?: string;
          page?: number;
          color?: string;
          author?: string;
          quote?: string;
          exact_text?: string;
          comment?: string;
          rects?: number[][];
        }>
      >;
      promoteAnnotation?: (
        k: string,
        annId: string,
        opts?: Record<string, unknown>
      ) => Promise<unknown>;
      deleteAnnotation?: (k: string, annId: string) => Promise<unknown>;
    } | null;

    const renderList = (
      anns: Array<{
        ann_id?: string;
        id?: string;
        page?: number;
        color?: string;
        author?: string;
        quote?: string;
        exact_text?: string;
        comment?: string;
        rects?: number[][];
      }>,
      isFreshFetch = false
    ) => {
      if (wasConnected && !panel.isConnected) return;
      panel.empty();
      const displayCount = isFreshFetch
        ? anns.length
        : Math.max(anns.length, this._companionAnnLiveCount ?? anns.length);
      this._updateCompanionLensCount("annotations", displayCount);

      if (anns.length === 0) {
        const empty = panel.createEl("div", {
          cls: "pf-empty-guided",
          attr: { "data-pf-testid": "companion-ann-empty" },
        });
        const ico = empty.createEl("span", { cls: "pf-empty-guided-ico" });
        setPfIcon(ico, "highlighter", 16);
        empty.createEl("div", {
          cls: "pf-empty-guided-title",
          text: isZh ? "暂无批注" : "No annotations yet",
        });
        empty.createEl("div", {
          cls: "pf-empty-guided-desc",
          text: isZh
            ? "在 PDF 中选中文字高亮或添加笔记，将自动同步到这里。"
            : "Highlight text or add notes in the PDF to see them here.",
        });
        const openPdfBtn = empty.createEl("button", {
          cls: "paperforge-contextual-btn is-quiet",
          attr: { type: "button" },
          text: isZh ? "打开 PDF 阅读" : "Open PDF",
        });
        openPdfBtn.addEventListener("click", () => {
          void this._pf()?.openPaperPdf?.(key);
        });
        return;
      }

      const filterBar = panel.createEl("div", {
        cls: "pf-companion-ann-filter",
      });
      const filters: Array<{ id: "all" | "user" | "agent"; label: string }> = [
        { id: "all", label: isZh ? "全部" : "All" },
        { id: "user", label: isZh ? "我" : "Me" },
        { id: "agent", label: "Agent" },
      ];
      for (const f of filters) {
        const b = filterBar.createEl("button", {
          cls: `pf-companion-lens-chip${this._companionAnnFilter === f.id ? " is-active" : ""}`,
          attr: {
            type: "button",
            "data-pf-testid": `companion-ann-filter-${f.id}`,
          },
          text: f.label,
        });
        b.addEventListener("click", () => {
          this._companionAnnFilter = f.id;
          renderList(anns, false);
          if (
            this._companionAnnLiveCount !== null &&
            this._companionAnnLiveCount !== anns.length
          ) {
            this._refreshCompanionAnnotationsLens(key, true);
          }
        });
      }

      const visible = anns.filter((a) => {
        if (this._companionAnnFilter === "all") return true;
        const author = String(a.author || "user").toLowerCase();
        return this._companionAnnFilter === "agent"
          ? author === "agent"
          : author !== "agent";
      });

      if (visible.length === 0) {
        panel.createEl("div", {
          cls: "paperforge-content-placeholder",
          text: isZh ? "暂无批注" : "No annotations yet",
        });
        return;
      }

      const pfPlugin = this._pf();

      for (const ann of visible) {
        const annId = String(ann.ann_id || ann.id || "");
        const color = String(ann.color || "yellow").toLowerCase();
        const page = Math.max(1, Number(ann.page ?? 1) || 1);
        const quote = String(ann.exact_text || ann.quote || "").trim();
        const note = String(ann.comment || "").trim();

        const item = panel.createEl("div", {
          cls: "pf-companion-ann-item",
          attr: {
            "data-pf-testid": "companion-ann-item",
            "data-ann-color": color,
            "data-ann-id": annId,
          },
        });
        if (quote) {
          item.createEl("div", { cls: "pf-companion-ann-quote", text: quote });
        }
        if (note) {
          const noteEl = item.createEl("div", {
            cls: "pf-companion-ann-note",
          });
          this._renderLivingMemoryTextWithDeepLinks(noteEl, note, key);
        }
        const meta = item.createEl("div", { cls: "pf-companion-ann-meta" });
        meta.createEl("span", {
          text: `P${page}${String(ann.author).toLowerCase() === "agent" ? " · Agent" : ""}`,
        });

        const actions = meta.createEl("div", {
          cls: "pf-companion-ann-actions",
          attr: { "data-pf-testid": "companion-ann-actions" },
        });
        const jumpBtn = actions.createEl("button", {
          cls: "pf-companion-ann-action-btn",
          attr: { type: "button", "data-pf-testid": "companion-ann-jump" },
          text: isZh ? "跳转" : "Jump",
        });
        jumpBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void pfPlugin?.openPaperPdf?.(key, { page, annId });
        });
        if (typeof client?.promoteAnnotation === "function" && annId) {
          const promBtn = actions.createEl("button", {
            cls: "pf-companion-ann-action-btn",
            attr: {
              type: "button",
              "data-pf-testid": "companion-ann-promote",
            },
            text: isZh ? "升格" : "Promote",
          }) as HTMLButtonElement;
          promBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            if (promBtn.disabled) return;
            promBtn.disabled = true;
            void client
              .promoteAnnotation?.(key, annId, {})
              .then(() => {
                pfNotify(
                  this._pf() ?? this.app,
                  isZh ? "已升格为研究记录" : "Promoted to reading record",
                  3000
                );
                if (this._livingMemoryBodyEl && this._currentPaperKey === key) {
                  void this._loadLivingMemoryInto(
                    this._livingMemoryBodyEl,
                    key
                  );
                }
              })
              .catch((promErr: unknown) => {
                pfNotify(
                  this._pf() ?? this.app,
                  formatHumanError(promErr),
                  6000
                );
              })
              .finally(() => {
                promBtn.disabled = false;
              });
          });
        }
        if (typeof client?.deleteAnnotation === "function" && annId) {
          const delBtn = actions.createEl("button", {
            cls: "pf-companion-ann-action-btn",
            attr: { type: "button", "data-pf-testid": "companion-ann-delete" },
            text: isZh ? "删除" : "Delete",
          }) as HTMLButtonElement;
          delBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            if (delBtn.disabled) return;
            delBtn.disabled = true;
            const deletedSnapshot: Record<string, unknown> = { ...ann };
            void client
              .deleteAnnotation?.(key, annId)
              .then(() => {
                this._companionAnnReqSeq += 1;
                const next = anns.filter(
                  (x) => String(x.ann_id || x.id || "") !== annId
                );
                this._companionAnnLiveCount = next.length;
                if (!this._companionAnnCache) {
                  this._companionAnnCache = new Map();
                }
                this._setBoundedCache(
                  this._companionAnnCache,
                  key,
                  { count: next.length, items: next },
                  40
                );
                renderList(next, true);
                const addAnnFn = (
                  client as unknown as {
                    addAnnotation?: (
                      k: string,
                      payload: Record<string, unknown>
                    ) => Promise<Record<string, unknown> | null>;
                  }
                )?.addAnnotation;
                const toastQueue = pfPlugin?.toastQueue;
                if (typeof toastQueue?.push === "function") {
                  toastQueue.push({
                    id: `companion-ann-del-${annId}`,
                    tone: "info",
                    message: isZh ? "已删除批注" : "Annotation deleted",
                    undoLabel: isZh ? "撤销" : "Undo",
                    onUndo:
                      typeof addAnnFn === "function"
                        ? () => {
                            const rawRects = deletedSnapshot["rects"];
                            const validRects =
                              Array.isArray(rawRects) && rawRects.length > 0
                                ? rawRects
                                : undefined;
                            const rawTags = deletedSnapshot["tags"];
                            const rawStyle = deletedSnapshot["style"];
                            const undoPayload: Record<string, unknown> = {
                              page,
                              color,
                              quote: quote || undefined,
                              exact_text: quote || undefined,
                              comment: note || undefined,
                              ...(validRects ? { rects: validRects } : {}),
                              ...(deletedSnapshot["kind"]
                                ? { kind: deletedSnapshot["kind"] }
                                : {}),
                              ...(deletedSnapshot["intent"]
                                ? { intent: deletedSnapshot["intent"] }
                                : {}),
                              ...(Array.isArray(rawTags) && rawTags.length > 0
                                ? { tags: rawTags }
                                : {}),
                              ...(rawStyle && typeof rawStyle === "object"
                                ? { style: rawStyle }
                                : {}),
                              ...(deletedSnapshot["author"]
                                ? { author: deletedSnapshot["author"] }
                                : {}),
                              ...(deletedSnapshot["lens"]
                                ? { lens: deletedSnapshot["lens"] }
                                : {}),
                              ...(deletedSnapshot["grounding_tier"]
                                ? {
                                    grounding_tier:
                                      deletedSnapshot["grounding_tier"],
                                  }
                                : {}),
                            };
                            void addAnnFn
                              .call(client, key, undoPayload)
                              .then((restored) => {
                                const cur =
                                  this._companionAnnCache?.get(key)?.items ??
                                  next;
                                const restoredItem =
                                  restored && typeof restored === "object"
                                    ? { ...deletedSnapshot, ...restored }
                                    : deletedSnapshot;
                                const merged = [restoredItem, ...cur];
                                this._companionAnnLiveCount = merged.length;
                                this._setBoundedCache(
                                  this._companionAnnCache!,
                                  key,
                                  { count: merged.length, items: merged },
                                  40
                                );
                                if (this._currentPaperKey === key) {
                                  renderList(merged, true);
                                }
                              })
                              .catch((restoreErr: unknown) => {
                                pfNotify(
                                  this._pf() ?? this.app,
                                  formatHumanError(restoreErr),
                                  6000
                                );
                              });
                          }
                        : undefined,
                  });
                } else {
                  pfNotify(
                    this._pf() ?? this.app,
                    isZh ? "已删除批注" : "Annotation deleted"
                  );
                }
              })
              .catch((delErr: unknown) => {
                delBtn.disabled = false;
                pfNotify(
                  this._pf() ?? this.app,
                  formatHumanError(delErr),
                  6000
                );
              });
          });
        }

        item.addEventListener("click", () => {
          void pfPlugin?.openPaperPdf?.(key, { page, annId });
        });
      }
    };

    const cached = !opts?.forceRefresh
      ? this._companionAnnCache?.get(key)
      : undefined;
    if (
      cached &&
      (this._companionAnnLiveCount === null ||
        this._companionAnnLiveCount === undefined ||
        cached.count === this._companionAnnLiveCount)
    ) {
      this._companionAnnLiveCount = cached.count;
      renderList(cached.items, true);
      return;
    }

    if (!client || typeof client.listAnnotations !== "function") {
      this._companionAnnLiveCount = 0;
      renderList([], true);
      return;
    }
    void client
      .listAnnotations(key)
      .then((list) => {
        if (
          reqSeq !== this._companionAnnReqSeq ||
          (wasConnected && !panel.isConnected) ||
          (this._currentPaperKey && this._currentPaperKey !== key)
        ) {
          return;
        }
        const safe = Array.isArray(list) ? list : [];
        this._companionAnnLiveCount = safe.length;
        if (!this._companionAnnCache) {
          this._companionAnnCache = new Map();
        }
        this._setBoundedCache(
          this._companionAnnCache,
          key,
          { count: safe.length, items: safe },
          40
        );
        renderList(safe, true);
      })
      .catch(() => {
        if (
          reqSeq !== this._companionAnnReqSeq ||
          (wasConnected && !panel.isConnected)
        ) {
          return;
        }
        renderList([], false);
      });
  }

  private _showFigureZoomPeek(
    anchorEl: HTMLElement,
    opts: { imgSrc: string; caption: string; page: number; isTable: boolean }
  ): void {
    this._hideFigureZoomPeek();
    if (this.containerEl?.isConnected && !anchorEl.isConnected) return;
    const doc = anchorEl.ownerDocument || document;
    const win = doc.defaultView;
    const isZh = this._zh();
    const peek = doc.createElement("div");
    peek.className = "pf-companion-fig-zoom-peek";
    peek.setAttribute("data-pf-testid", "companion-figure-zoom-peek");

    if (opts.imgSrc) {
      const img = doc.createElement("img");
      img.src = opts.imgSrc;
      img.alt = opts.caption;
      peek.appendChild(img);
    }
    const cap = doc.createElement("div");
    cap.className = "pf-companion-fig-zoom-caption";
    cap.textContent = opts.caption;
    peek.appendChild(cap);

    const hint = doc.createElement("div");
    hint.className = "pf-companion-fig-zoom-hint pf-tnum";
    hint.textContent = isZh
      ? `${opts.isTable ? "表" : "图"} · P${opts.page} · 点击查看大图`
      : `${opts.isTable ? "Table" : "Fig"} · P${opts.page} · Click to inspect`;
    peek.appendChild(hint);

    const rect = anchorEl.getBoundingClientRect();
    const sidebarRect = this.containerEl?.getBoundingClientRect?.() ?? rect;
    const vw = win?.innerWidth || 1280;
    const vh = win?.innerHeight || 800;
    const peekW = Math.min(380, Math.round(vw * 0.44));
    const peekH = Math.min(320, Math.round(vh * 0.7));
    const hasLayout =
      sidebarRect.width > 0 || sidebarRect.left > 0 || sidebarRect.right > 0;
    const openLeft = !hasLayout || sidebarRect.left >= peekW + 20;
    const rawLeft = openLeft
      ? hasLayout
        ? sidebarRect.left - peekW - 10
        : vw - peekW - 12
      : sidebarRect.right + 10;
    const leftPx = Math.max(12, Math.min(vw - peekW - 12, rawLeft));
    const topPx = Math.max(12, Math.min(vh - peekH - 12, rect.top));
    peek.setAttribute("data-peek-side", openLeft ? "left" : "right");
    peek.style.left = `${Math.round(leftPx)}px`;
    peek.style.top = `${Math.round(topPx)}px`;

    doc.body.appendChild(peek);
    this._figureZoomPeekEl = peek;

    const wasConnected = anchorEl.isConnected;
    const dismiss = () => this._hideFigureZoomPeek();
    const guard = () => {
      if (wasConnected && !anchorEl.isConnected) this._hideFigureZoomPeek();
    };
    const evs: [string, boolean][] = [
      ["scroll", true],
      ["blur", false],
      ["resize", false],
    ];
    for (const [n, c] of evs) win?.addEventListener(n, dismiss, c);
    doc.addEventListener("pointermove", guard, true);
    this._figureZoomPeekCleanup = () => {
      for (const [n, c] of evs) win?.removeEventListener(n, dismiss, c);
      doc.removeEventListener("pointermove", guard, true);
    };
  }

  private _hideFigureZoomPeek(): void {
    this._figureZoomPeekCleanup?.();
    this._figureZoomPeekCleanup = null;
    if (this._figureZoomPeekEl) {
      this._figureZoomPeekEl.remove();
      this._figureZoomPeekEl = null;
    }
  }

  private _resolveFigureImageSrc(rawPath: string): string {
    const trimmed = String(rawPath || "").trim();
    if (!trimmed) return "";
    if (/^(https?:|data:|blob:|app:|file:)/i.test(trimmed)) {
      return trimmed;
    }
    const vault = this.app?.vault as unknown as {
      adapter?: {
        basePath?: string;
        getResourcePath?: (p: string) => string;
      };
    };
    const norm = trimmed.replace(/\\/g, "/");
    const rawBase = String(vault?.adapter?.basePath || "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    let vaultRel = norm;
    let isAbsolute = norm.startsWith("/") || /^[a-zA-Z]:\//.test(norm);
    if (isAbsolute && rawBase) {
      const basePrefix = `${rawBase}/`;
      if (norm.startsWith(basePrefix)) {
        vaultRel = norm.slice(basePrefix.length);
        isAbsolute = false;
      } else if (norm.toLowerCase().startsWith(basePrefix.toLowerCase())) {
        vaultRel = norm.slice(basePrefix.length);
        isAbsolute = false;
      }
    }
    if (!isAbsolute) {
      const cleanRel = vaultRel.replace(/^\/+/, "");
      if (typeof vault?.adapter?.getResourcePath === "function") {
        const resUrl = vault.adapter.getResourcePath(cleanRel);
        if (resUrl) return resUrl;
      }
      if (rawBase) {
        return encodeURI(
          `file:///${`${rawBase}/${cleanRel}`.replace(/^\/+/, "")}`
        );
      }
      return "";
    }
    return encodeURI(`file:///${norm.replace(/^\/+/, "")}`);
  }

  private _openFigureLightbox(opts: {
    imgSrc: string;
    caption: string;
    page: number;
    isTable: boolean;
    onJumpPdf?: () => void;
  }): void {
    const cleanSrc = String(opts.imgSrc || "").trim();
    if (!cleanSrc) return;
    this._closeFigureLightbox();
    const doc = this.containerEl?.ownerDocument || document;
    const isZh = this._zh();
    let zoom = 1;

    const backdrop = doc.createElement("div");
    backdrop.className = "pf-reconstruct-lightbox is-viewport";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("data-pf-testid", "companion-figure-lightbox");
    backdrop.setAttribute(
      "aria-label",
      opts.caption || (isZh ? "图表暗房预览" : "Figure Darkroom Lightbox")
    );

    const bar = doc.createElement("div");
    bar.className = "pf-reconstruct-lightbox-bar";
    const capEl = doc.createElement("span");
    capEl.className = "pf-reconstruct-lightbox-caption";
    capEl.textContent =
      opts.caption ||
      `${opts.isTable ? (isZh ? "表" : "Table") : isZh ? "图" : "Fig"} · P${opts.page}`;
    bar.appendChild(capEl);

    const ctrls = doc.createElement("div");
    ctrls.className = "pf-reconstruct-lightbox-controls";
    const zoomLabel = doc.createElement("span");
    zoomLabel.className = "pf-reconstruct-lightbox-zoom pf-tnum";
    zoomLabel.textContent = "100%";

    const imgWrap = doc.createElement("div");
    imgWrap.className = "pf-reconstruct-lightbox-stage";
    const img = doc.createElement("img");
    img.className = "pf-reconstruct-lightbox-img";
    img.src = cleanSrc;
    img.alt =
      opts.caption ||
      (opts.isTable ? (isZh ? "表格" : "Table") : isZh ? "图表" : "Figure");
    img.setAttribute("data-pf-testid", "companion-figure-lightbox-img");

    const applyZoom = (next: number) => {
      zoom = Math.max(0.5, Math.min(3.0, Math.round(next * 100) / 100));
      const zoomedIn = zoom > 1;
      imgWrap.classList.toggle("is-zoomed", zoomedIn);
      img.classList.toggle("is-zoomed", zoomedIn);
      if (zoomedIn) {
        if (img.naturalWidth > 0) {
          const baseW = Math.min(
            img.naturalWidth,
            Math.max(240, (imgWrap.clientWidth || 800) - 40)
          );
          img.style.setProperty("width", `${Math.round(baseW * zoom)}px`);
          img.style.removeProperty("transform");
        } else {
          img.style.removeProperty("width");
          img.style.setProperty("transform", `scale(${zoom})`);
        }
      } else {
        img.style.removeProperty("width");
        if (zoom === 1) {
          img.style.removeProperty("transform");
        } else {
          img.style.setProperty("transform", `scale(${zoom})`);
        }
      }
      zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    };

    const mkBtn = (
      icon: "minus" | "plus" | "x",
      label: string,
      testid: string,
      onClick: () => void
    ) => {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = "pf-reconstruct-lightbox-btn";
      b.setAttribute("aria-label", label);
      b.title = label;
      b.setAttribute("data-pf-testid", testid);
      setPfIcon(b, icon, 14);
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onClick();
      });
      return b;
    };

    if (opts.onJumpPdf) {
      const jumpBtn = doc.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "pf-companion-ann-action-btn";
      jumpBtn.setAttribute("data-pf-testid", "companion-lightbox-jump-pdf");
      jumpBtn.textContent = isZh ? `跳转 P${opts.page}` : `Jump P${opts.page}`;
      jumpBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._closeFigureLightbox();
        opts.onJumpPdf?.();
      });
      ctrls.appendChild(jumpBtn);
    }

    ctrls.appendChild(
      mkBtn(
        "minus",
        isZh ? "缩小" : "Zoom out",
        "companion-lightbox-zoom-out",
        () => applyZoom(zoom - 0.25)
      )
    );
    ctrls.appendChild(zoomLabel);
    ctrls.appendChild(
      mkBtn(
        "plus",
        isZh ? "放大" : "Zoom in",
        "companion-lightbox-zoom-in",
        () => applyZoom(zoom + 0.25)
      )
    );
    const closeBtn = mkBtn(
      "x",
      isZh ? "关闭 (Esc)" : "Close (Esc)",
      "companion-lightbox-close",
      () => this._closeFigureLightbox()
    );
    ctrls.appendChild(closeBtn);
    bar.appendChild(ctrls);

    img.addEventListener("click", (ev) => {
      ev.stopPropagation();
      applyZoom(zoom > 1.05 ? 1 : 2);
    });
    imgWrap.appendChild(img);

    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop || ev.target === imgWrap) {
        this._closeFigureLightbox();
      }
    });

    backdrop.appendChild(bar);
    backdrop.appendChild(imgWrap);

    // Synchronized reveal matching Reconstruct lightbox: keep backdrop hidden
    // with `is-preloading` until `img.decode()` settles (capped at 60ms) to
    // prevent solid-black flash.
    const alreadyReady = img.complete && img.naturalWidth > 0;
    if (!alreadyReady) {
      backdrop.classList.add("is-preloading");
    }
    let revealed = alreadyReady;
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      if (this._figureLightboxRevealTimer !== null) {
        clearTimeout(this._figureLightboxRevealTimer);
        this._figureLightboxRevealTimer = null;
      }
      if (this._figureLightboxEl === backdrop) {
        backdrop.classList.remove("is-preloading");
      }
    };
    const showBrokenPlaceholder = () => {
      if (imgWrap.querySelector(".pf-reconstruct-lightbox-error")) return;
      img.classList.add("pf-is-hidden");
      const errEl = doc.createElement("div");
      errEl.className = "pf-reconstruct-lightbox-error";
      errEl.setAttribute("role", "status");
      errEl.setAttribute("data-pf-testid", "companion-lightbox-img-error");
      errEl.textContent = isZh
        ? "图片加载失败或资源文件不存在"
        : "Failed to load image";
      imgWrap.appendChild(errEl);
      reveal();
    };
    img.addEventListener("error", showBrokenPlaceholder, { once: true });
    if (!alreadyReady) {
      img.addEventListener("load", reveal, { once: true });
      if (typeof img.decode === "function") {
        void img.decode().then(reveal, reveal);
      }
      this._figureLightboxRevealTimer = setTimeout(reveal, 60);
    }

    this._figureLightboxReturnFocusEl =
      (doc.activeElement as HTMLElement | null) ?? null;
    doc.body.appendChild(backdrop);
    this._figureLightboxEl = backdrop;
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    closeBtn.focus?.();

    const layerStack = this._pf()?.layerStack;
    const layerId = "companion:figure-lightbox";
    if (typeof layerStack?.register === "function") {
      // Unified Esc dismissal via LayerStack at lightbox (40) priority.
      layerStack.register(layerId, () => this._closeFigureLightbox(), {
        priority: LAYER_PRIORITY.lightbox,
        element: backdrop,
      });
      this._figureLightboxCleanup = () => {
        layerStack.unregister?.(layerId);
      };
    } else {
      // Fallback only in isolated environments without LayerStack.
      const onEsc = (ev: KeyboardEvent) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          this._closeFigureLightbox();
        }
      };
      doc.addEventListener("keydown", onEsc);
      this._figureLightboxCleanup = () => {
        doc.removeEventListener("keydown", onEsc);
      };
    }
  }

  private _closeFigureLightbox(): void {
    if (this._figureLightboxRevealTimer !== null) {
      clearTimeout(this._figureLightboxRevealTimer);
      this._figureLightboxRevealTimer = null;
    }
    this._figureLightboxCleanup?.();
    this._figureLightboxCleanup = null;
    this._figureLightboxEl?.remove();
    this._figureLightboxEl = null;
    const ret = this._figureLightboxReturnFocusEl;
    this._figureLightboxReturnFocusEl = null;
    if (ret && ret.isConnected && typeof ret.focus === "function") {
      try {
        ret.focus();
        return;
      } catch {}
    }
    const fallbackEl = this.containerEl ?? this._contentEl;
    if (fallbackEl && fallbackEl.isConnected) {
      if (!fallbackEl.hasAttribute("tabindex")) {
        fallbackEl.setAttribute("tabindex", "-1");
      }
      try {
        fallbackEl.focus?.();
      } catch {}
    }
  }

  private _renderRelatedPapersSection(
    parent: HTMLElement,
    paperKey: string
  ): void {
    const section = parent.createDiv({ cls: "paperforge-related-section" });
    const header = section.createEl("button", {
      cls: "pf-rel-header-btn",
      attr: { type: "button", "aria-expanded": "false" },
    });
    const chevEl = header.createSpan({ cls: "pf-rel-chevron" });
    setPfIcon(chevEl, "chevron-right", 14);
    const iconEl = header.createSpan({ cls: "pf-rel-header-icon" });
    setPfIcon(iconEl, "layers", 14);
    header.createSpan({
      cls: "pf-rel-header-title",
      text: t("rel_section_title"),
    });
    const hintEl = header.createSpan({
      cls: "pf-rel-header-hint",
      text: t("rel_section_toggle_hint"),
    });

    const body = section.createDiv({ cls: "pf-rel-body" });
    this._relatedBodyEl = body;

    let expanded = this._relatedExpanded;
    const syncDisclosure = (open: boolean) => {
      expanded = open;
      this._relatedExpanded = open;
      header.setAttr("aria-expanded", open ? "true" : "false");
      chevEl.empty();
      setPfIcon(chevEl, open ? "chevron-down" : "chevron-right", 14);
      body.classList.toggle("pf-is-hidden", !open);
      hintEl.classList.toggle("pf-is-hidden", open);
    };

    const loadAndRender = (forceReload = false) => {
      const cached = !forceReload
        ? this._relatedCache.get(paperKey)
        : undefined;
      if (cached) {
        this._renderRelatedPanelBound(body, paperKey, cached, false, null);
        return;
      }
      const client = this._getClient();
      if (!client) return;
      const reqSeq = ++this._relatedReqSeq;
      this._renderRelatedPanelBound(body, paperKey, null, true, null);
      void client
        .relatedPapers(paperKey, { limit: 10 })
        .then((res) => {
          this._setBoundedCache(this._relatedCache, paperKey, res);
          if (
            this._currentPaperKey !== paperKey ||
            reqSeq !== this._relatedReqSeq ||
            !body.isConnected
          ) {
            return;
          }
          if (res.related.length > 0 && !this._relatedSelectedKey) {
            this._relatedSelectedKey = res.related[0].zotero_key;
          }
          this._renderRelatedPanelBound(body, paperKey, res, false, null);
        })
        .catch((err: unknown) => {
          if (
            this._currentPaperKey !== paperKey ||
            reqSeq !== this._relatedReqSeq ||
            !body.isConnected
          ) {
            return;
          }
          this._renderRelatedPanelBound(
            body,
            paperKey,
            null,
            false,
            formatHumanError(err)
          );
        });
    };

    syncDisclosure(expanded);
    if (expanded) {
      loadAndRender(false);
    }

    header.addEventListener("click", () => {
      const next = !expanded;
      syncDisclosure(next);
      if (next) {
        loadAndRender(false);
      }
    });
  }

  private _renderRelatedPanelBound(
    body: HTMLElement,
    paperKey: string,
    data: RelatedPapersResponseDto | null,
    loading: boolean,
    error: string | null
  ): void {
    const resolveBridgeAnchor = (ev: {
      pdf_anchor?: {
        page?: number;
        rects?: number[][];
        quality?: unknown;
      } | null;
      page_span?: number[];
      status?: { localization_tier?: string } | string;
      localization_tier?: string;
      section_title?: string;
    }) => {
      const anchorPage = ev.pdf_anchor?.page;
      const spanPage =
        Array.isArray(ev.page_span) &&
        ev.page_span.length > 0 &&
        Number.isFinite(Number(ev.page_span[0])) &&
        Number(ev.page_span[0]) >= 1
          ? Math.floor(Number(ev.page_span[0]))
          : undefined;
      const page =
        typeof anchorPage === "number" && anchorPage >= 1
          ? Math.floor(anchorPage)
          : spanPage;
      const rects = ev.pdf_anchor?.rects;
      const anchorQuality = String(ev.pdf_anchor?.quality ?? "").toLowerCase();
      const rawTier =
        (ev.status && typeof ev.status === "object"
          ? ev.status.localization_tier
          : undefined) || ev.localization_tier;
      const isExactBridge =
        (rawTier === "L3_exact" ||
          (!rawTier &&
            page !== undefined &&
            Array.isArray(rects) &&
            rects.length > 0)) &&
        anchorQuality !== "candidate" &&
        anchorQuality !== "coarse" &&
        anchorQuality !== "page_only";
      const focusLabel =
        ev.section_title || (page !== undefined ? `p.${page}` : undefined);
      return {
        page,
        focusRects:
          isExactBridge && rects && rects.length > 0 ? rects : undefined,
        focusLabel,
      };
    };
    const pfPlugin = this._pf() as
      | {
          openPaperPdf?: (
            key: string,
            opts?: Record<string, unknown>
          ) => Promise<void>;
          openPaperSplitReading?: (
            key: string,
            notePath?: string,
            pdfOpts?: Record<string, unknown>
          ) => Promise<void>;
        }
      | undefined;
    renderRelatedPapersPanel(body, {
      data,
      loading,
      error,
      selectedKey: this._relatedSelectedKey,
      onSelectPaper: (zkey) => {
        this._relatedSelectedKey = zkey;
        if (data) {
          this._renderRelatedPanelBound(body, paperKey, data, false, null);
        }
      },
      onOpenRelatedNote: (paper) => {
        void this._openSearchResultByKey(null, paper.zotero_key, false);
      },
      onJumpToBridgeEvidence: (paper, ev) => {
        if (!pfPlugin?.openPaperPdf) return;
        const { page, focusRects, focusLabel } = resolveBridgeAnchor(
          ev as Parameters<typeof resolveBridgeAnchor>[0]
        );
        void pfPlugin.openPaperPdf(paper.zotero_key, {
          page,
          focusRects,
          focusLabel,
        });
      },
      onOpenBridgeSplit:
        typeof pfPlugin?.openPaperSplitReading === "function"
          ? (paper, ev) => {
              const { page, focusRects, focusLabel } = resolveBridgeAnchor(
                ev as Parameters<typeof resolveBridgeAnchor>[0]
              );
              void pfPlugin.openPaperSplitReading?.(
                paper.zotero_key,
                undefined,
                page !== undefined
                  ? {
                      page,
                      focusRects,
                      focusLabel,
                    }
                  : undefined
              );
            }
          : undefined,
      onRetry: () => {
        this._relatedCache.delete(paperKey);
        const client = this._getClient();
        if (!client) return;
        const reqSeq = ++this._relatedReqSeq;
        this._renderRelatedPanelBound(body, paperKey, null, true, null);
        void client
          .relatedPapers(paperKey, { limit: 10 })
          .then((res) => {
            this._setBoundedCache(this._relatedCache, paperKey, res);
            if (
              this._currentPaperKey !== paperKey ||
              reqSeq !== this._relatedReqSeq ||
              !body.isConnected
            ) {
              return;
            }
            this._renderRelatedPanelBound(body, paperKey, res, false, null);
          })
          .catch((err: unknown) => {
            if (
              this._currentPaperKey !== paperKey ||
              reqSeq !== this._relatedReqSeq ||
              !body.isConnected
            ) {
              return;
            }
            this._renderRelatedPanelBound(
              body,
              paperKey,
              null,
              false,
              formatHumanError(err)
            );
          });
      },
    });
  }

  private async _openRelatedPapersForKey(paperKey: string): Promise<void> {
    if (!paperKey) return;
    if (this._relatedBodyEl && this._currentPaperKey === paperKey) {
      const parentSection = this._relatedBodyEl.closest(
        ".paperforge-related-section"
      );
      const header = parentSection?.querySelector(
        ".pf-rel-header-btn"
      ) as HTMLElement | null;
      if (header && header.getAttribute("aria-expanded") !== "true") {
        header.click();
      }
      parentSection?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    await this._openSearchResultByKey(null, paperKey, false);
  }

  /* ── Living Paper Memory Card: evolving faceted insights ── */
  _renderLivingMemoryCard(container: HTMLElement, paperKey: string): void {
    const card = container.createEl("div", {
      cls: "pf-living-memory-card",
      attr: { "data-pf-testid": "living-memory-card" },
    });
    const header = card.createEl("div", { cls: "pf-living-memory-header" });
    const titleWrap = header.createEl("span", {
      cls: "pf-living-memory-title-wrap",
    });
    const memIcon = titleWrap.createEl("span", {
      cls: "pf-living-memory-icon",
    });
    setPfIcon(memIcon, "layers", 14);
    titleWrap.createEl("span", {
      cls: "pf-living-memory-title",
      text: t("living_memory_title") || "\u7814\u7A76\u8BB0\u5FC6",
    });
    const body = card.createEl("div", { cls: "pf-living-memory-body" });
    this._livingMemoryBodyEl = body;
    void this._loadLivingMemoryInto(body, paperKey);
  }

  private _renderLivingMemoryBody(
    body: HTMLElement,
    card: PaperMemoryCardDto | null | undefined,
    paperKeyArg?: string
  ): void {
    body.empty();
    const activeKey = (
      paperKeyArg ??
      card?.paper_id ??
      this._currentPaperKey ??
      ""
    ).trim();
    const client = this._getClient() as unknown as {
      refineMemoryCard?: (
        key: string,
        facet: string,
        content: string
      ) => Promise<PaperMemoryCardDto>;
      getMemoryCardHistory?: (
        key: string,
        facet?: string
      ) => Promise<MemoryHistoryEntryDto[]>;
      clearMemoryFacet?: (
        key: string,
        facet: string
      ) => Promise<{ removed?: number }>;
    } | null;
    const canEdit =
      Boolean(activeKey) && typeof client?.refineMemoryCard === "function";

    const openInlineEditor = (
      hostEl: HTMLElement,
      facet: string,
      facetLabel: string,
      initialContent: string
    ): void => {
      if (!canEdit || !client?.refineMemoryCard) return;
      hostEl.empty();
      const layerStack = this._pf()?.layerStack;
      const layerId = `companion:memory-editor:${facet}`;
      let composing = false;
      const editor = hostEl.createEl("textarea", {
        cls: "pf-living-memory-editor",
        attr: {
          "data-pf-testid": `memory-facet-editor-${facet}`,
          placeholder: t("dash_mem_placeholder").replace("{label}", facetLabel),
        },
      });
      editor.value = initialContent;
      const actionBar = hostEl.createEl("div", {
        cls: "pf-living-memory-editor-actions",
      });
      const cancelBtn = actionBar.createEl("button", {
        cls: "btn-secondary pf-living-memory-action-btn",
        attr: { type: "button", "data-pf-testid": "memory-facet-cancel" },
        text: t("maintenance_confirm_cancel"),
      });
      const saveBtn = actionBar.createEl("button", {
        cls: "btn-primary pf-living-memory-action-btn",
        attr: { type: "button", "data-pf-testid": "memory-facet-save" },
        text: t("config_save") || "Save",
      });
      const unregisterEditor = () => {
        layerStack?.unregister?.(layerId);
      };
      const triggerCancel = () => {
        unregisterEditor();
        const latest = this._memoryCardCache.get(activeKey) ?? card;
        this._renderLivingMemoryBody(body, latest, activeKey);
      };
      layerStack?.register?.(layerId, triggerCancel, {
        priority: LAYER_PRIORITY.inline,
      });
      cancelBtn.addEventListener("click", triggerCancel);
      saveBtn.addEventListener("click", () => {
        const nextVal = editor.value.trim();
        if (!nextVal) {
          editor.classList.remove("pf-nudge");
          void editor.offsetWidth;
          editor.classList.add("pf-nudge");
          pfNotify(this._pf() ?? this.app, t("dash_mem_empty_notice"));
          return;
        }
        saveBtn.disabled = true;
        cancelBtn.disabled = true;
        void client.refineMemoryCard!(activeKey, facet, nextVal)
          .then((updated) => {
            unregisterEditor();
            this._setBoundedCache(this._memoryCardCache, activeKey, updated);
            this._renderLivingMemoryBody(body, updated, activeKey);
          })
          .catch((err: unknown) => {
            saveBtn.disabled = false;
            cancelBtn.disabled = false;
            pfNotify(
              this._pf() ?? this.app,
              t("dash_mem_save_failed").replace(
                "{detail}",
                formatHumanError(err)
              ),
              5000
            );
          });
      });
      editor.addEventListener("compositionstart", () => {
        composing = true;
      });
      editor.addEventListener("compositionend", () => {
        composing = false;
      });
      editor.addEventListener("compositioncancel", () => {
        composing = false;
      });
      editor.addEventListener("keydown", (ev) => {
        if (composing || ev.isComposing || ev.keyCode === 229) return;
        if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
          ev.preventDefault();
          ev.stopPropagation();
          saveBtn.click();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          triggerCancel();
        }
      });
      try {
        editor.focus();
        const len = editor.value.length;
        editor.setSelectionRange?.(len, len);
      } catch {
        // Ignore in headless tests
      }
    };

    const facets = Array.isArray(card?.facets) ? card.facets : [];
    const populatedKeys = new Set(facets.map((f) => f.facet));
    const renderFacetItem = (
      f: {
        facet: string;
        label?: string;
        content: string;
        revision?: number;
        updated_at?: string;
      },
      extraCls = ""
    ) => {
      const item = body.createEl("div", {
        cls: extraCls
          ? `pf-living-memory-facet ${extraCls}`
          : "pf-living-memory-facet",
        attr: { "data-facet": f.facet },
      });
      const fHead = item.createEl("div", {
        cls: "pf-living-memory-facet-head",
      });
      fHead.createEl("span", {
        cls: "pf-living-memory-facet-label",
        text: f.label || f.facet,
      });
      const metaWrap = fHead.createEl("div", {
        cls: "pf-living-memory-facet-meta pf-hover-end-slot",
      });
      const dateLabel = f.updated_at ? f.updated_at.slice(5, 10) : "";
      if (dateLabel) {
        metaWrap.createEl("span", {
          cls: "pf-living-memory-facet-date pf-hover-end-rest pf-tnum",
          text: dateLabel,
          attr: { title: `r${f.revision || 1}` },
        });
      }
      const fBody = item.createEl("div", {
        cls: "pf-living-memory-facet-body",
      });
      this._renderLivingMemoryTextWithDeepLinks(fBody, f.content, activeKey);
      if (canEdit) {
        const actions = metaWrap.createEl("div", {
          cls: "pf-living-memory-actions pf-hover-end-actions",
        });
        const editBtn = actions.createEl("button", {
          cls: "pf-living-memory-action-btn is-icon",
          attr: {
            type: "button",
            "data-pf-testid": `memory-facet-edit-${f.facet}`,
            "aria-label": t("dash_btn_edit"),
            title: t("dash_btn_edit"),
          },
        });
        setPfIcon(editBtn, "pencil", 13);
        editBtn.addEventListener("click", () => {
          openInlineEditor(fBody, f.facet, f.label || f.facet, f.content);
        });
        if (typeof client?.getMemoryCardHistory === "function") {
          const histBtn = actions.createEl("button", {
            cls: "pf-living-memory-action-btn is-icon",
            attr: {
              type: "button",
              "data-pf-testid": `memory-facet-history-${f.facet}`,
              "aria-label": t("dash_btn_history"),
              title: t("dash_btn_history"),
            },
          });
          setPfIcon(histBtn, "list", 13);
          histBtn.addEventListener("click", () => {
            new MemoryFacetHistoryModal(
              this.app,
              activeKey,
              f.facet,
              f.label || f.facet,
              client,
              (updated) => {
                this._setBoundedCache(
                  this._memoryCardCache,
                  activeKey,
                  updated
                );
                this._renderLivingMemoryBody(body, updated, activeKey);
              }
            ).open();
          });
        }
        if (typeof client?.clearMemoryFacet === "function") {
          const clearBtn = actions.createEl("button", {
            cls: "pf-living-memory-action-btn is-icon pf-living-memory-action-btn--danger",
            attr: {
              type: "button",
              "data-pf-testid": `memory-facet-clear-${f.facet}`,
              "aria-label": t("dash_btn_clear"),
              title: t("dash_btn_clear"),
            },
          });
          setPfIcon(clearBtn, "trash-2", 13);
          clearBtn.addEventListener("click", () => {
            if (clearBtn.disabled) return;
            clearBtn.disabled = true;
            const previousContent = f.content;
            const facetId = f.facet;
            const facetName = f.label || f.facet;
            void client.clearMemoryFacet!(activeKey, facetId)
              .then(() => {
                this._memoryCardCache.delete(activeKey);
                this._showMemoryUndoNotice(
                  activeKey,
                  facetId,
                  facetName,
                  previousContent,
                  body
                );
                return this._loadLivingMemoryInto(body, activeKey);
              })
              .catch((err: unknown) => {
                clearBtn.disabled = false;
                pfNotify(
                  this._pf() ?? this.app,
                  t("dash_mem_clear_failed").replace(
                    "{detail}",
                    formatHumanError(err)
                  ),
                  5000
                );
              });
          });
        }
      }
    };

    const overviewFacet = facets.find((f) => f.facet === "overview");
    if (overviewFacet) {
      renderFacetItem(overviewFacet, "pf-living-memory-overview-slot");
    } else {
      const ovSlot = body.createEl("div", {
        cls: "pf-living-memory-facet pf-living-memory-overview-slot is-empty",
        attr: {
          "data-facet": "overview",
          "data-pf-testid": "memory-overview-slot",
        },
      });
      const ovHead = ovSlot.createEl("div", {
        cls: "pf-living-memory-facet-head",
      });
      ovHead.createEl("span", {
        cls: "pf-living-memory-facet-label",
        text: t("dash_facet_overview"),
      });
      const ovBody = ovSlot.createEl("div", {
        cls: "pf-living-memory-facet-body pf-living-memory-overview-empty",
      });
      if (canEdit) {
        const addOvBtn = ovHead.createEl("button", {
          cls: "pf-living-memory-chip pf-living-memory-overview-add",
          attr: {
            type: "button",
            "data-pf-testid": "memory-facet-add-overview",
          },
          text: t("dash_facet_overview_add"),
        });
        addOvBtn.addEventListener("click", () => {
          openInlineEditor(ovBody, "overview", t("dash_facet_overview"), "");
        });
      }
    }

    const otherFacets = facets.filter((f) => f.facet !== "overview");
    if (otherFacets.length > 0) {
      for (const f of otherFacets) {
        renderFacetItem(f);
      }
    }

    if (canEdit) {
      const missingDefs = LIVING_MEMORY_FACET_DEFS.filter(
        (d) => d.facet !== "overview" && !populatedKeys.has(d.facet)
      );
      if (missingDefs.length > 0) {
        if (facets.length === 0) {
          const isZhMem = this._zh();
          const memEmpty = body.createEl("div", {
            cls: "pf-empty-guided pf-empty-guided--compact",
            attr: { "data-pf-testid": "companion-memory-empty" },
          });
          memEmpty.createEl("div", {
            cls: "pf-empty-guided-title",
            text: isZhMem ? "暂无研究记忆" : "No reading memory yet",
          });
          memEmpty.createEl("div", {
            cls: "pf-empty-guided-desc",
            text: isZhMem
              ? "点下方提示词一键复制，发给 AI 助手即可沉淀精读结论："
              : "Copy a starter prompt below to begin AI-guided reading:",
          });
          const starterRow = memEmpty.createEl("div", {
            cls: "pf-memory-starter-chips",
          });
          const paperLabel = this._currentPaperEntry?.title || activeKey || "";
          const starters = isZhMem
            ? [
                {
                  label: "提炼核心方法",
                  prompt: `请结合原文提炼《${paperLabel}》的核心方法、实验设计与关键参数。`,
                },
                {
                  label: "梳理局限与边界",
                  prompt: `请梳理《${paperLabel}》的主要局限、假设前提与适用边界。`,
                },
                {
                  label: "对比同类研究",
                  prompt: `请将《${paperLabel}》与同领域代表性研究进行对比，总结差异与创新点。`,
                },
              ]
            : [
                {
                  label: "Core methods",
                  prompt: `Summarize the core methods, experimental design, and key parameters of "${paperLabel}".`,
                },
                {
                  label: "Limits & gaps",
                  prompt: `List the main limitations, assumptions, and boundary conditions of "${paperLabel}".`,
                },
                {
                  label: "Compare related",
                  prompt: `Compare "${paperLabel}" with closely related work, highlighting key differences and novelty.`,
                },
              ];
          for (const st of starters) {
            const sBtn = starterRow.createEl("button", {
              cls: "pf-living-memory-chip pf-memory-starter-chip",
              attr: { type: "button" },
              text: st.label,
            });
            sBtn.addEventListener("click", () => {
              void navigator.clipboard
                ?.writeText(st.prompt)
                .then(() => {
                  pfNotify(
                    this._pf() ?? this.app,
                    isZhMem
                      ? `已复制「${st.label}」提示词`
                      : `Copied "${st.label}" prompt`
                  );
                })
                .catch(() => undefined);
            });
          }
        }
        const addRow = body.createEl("div", {
          cls: "pf-living-memory-add-row pf-living-memory-facet-grid",
        });
        const draftSlot = body.createEl("div", {
          cls: "pf-living-memory-draft-slot",
        });
        for (const def of missingDefs) {
          const defLabel = t(def.labelKey);
          const chip = addRow.createEl("button", {
            cls: "pf-living-memory-chip",
            attr: {
              type: "button",
              "data-pf-testid": `memory-facet-add-${def.facet}`,
            },
            text: `+ ${defLabel}`,
          });
          chip.addEventListener("click", () => {
            openInlineEditor(draftSlot, def.facet, defLabel, "");
          });
        }
      }
    }

    if (
      activeKey &&
      typeof (client as { readingRecords?: unknown } | null)?.readingRecords ===
        "function"
    ) {
      const recSection = body.createEl("div", {
        cls: "pf-living-memory-records",
        attr: { "data-pf-testid": "living-memory-records" },
      });
      const recHeader = recSection.createEl("div", {
        cls: "pf-living-memory-records-head",
      });
      recHeader.createEl("span", {
        cls: "pf-living-memory-records-title",
        text: t("living_memory_records_title") || "\u9605\u8BFB\u8BB0\u5F55",
      });
      const recList = recSection.createEl("div", {
        cls: "pf-living-memory-records-list",
      });
      void this._loadPaperRecordsInto(recList, activeKey);
    }
  }

  private async _loadPaperRecordsInto(
    container: HTMLElement,
    paperKey: string
  ): Promise<void> {
    const client = this._getClient();
    if (typeof client?.readingRecords !== "function") return;
    try {
      const result = await client.readingRecords(paperKey, false);
      if (this._currentPaperKey !== paperKey) return;
      container.empty();
      const matches = (result?.matches || []).filter(
        (r) => !r.paper_id || r.paper_id === paperKey
      );
      if (matches.length === 0) {
        container.createEl("div", {
          cls: "pf-living-memory-records-empty",
          text:
            t("living_memory_records_empty") ||
            "\u6682\u672A\u6C89\u6DC0\u9605\u8BFB\u8BB0\u5F55\u3002",
        });
        return;
      }
      for (const record of matches.slice(0, 6)) {
        const row = container.createEl("div", {
          cls: "pf-living-memory-record-item",
          attr: { role: "button", tabindex: "0" },
        });
        row.createEl("div", {
          cls: "pf-living-memory-record-excerpt",
          text: record.excerpt || record.usage || record.id,
        });
        if (record.usage && record.excerpt) {
          row.createEl("div", {
            cls: "pf-living-memory-record-usage",
            text: record.usage,
          });
        }
        const openModal = () => {
          new ResearchRecordModal(
            this.app,
            client,
            record,
            (key) => {
              void this._openSearchResultByKey(null, key, false);
            },
            () => {
              void this._loadPaperRecordsInto(container, paperKey);
            }
          ).open();
        };
        row.addEventListener("click", openModal);
        row.addEventListener("keydown", (ev: KeyboardEvent) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            openModal();
          }
        });
      }
    } catch {
      // Non-fatal: reading records supplement the living memory card
    }
  }

  private async _loadLivingMemoryInto(
    body: HTMLElement,
    paperKey: string
  ): Promise<void> {
    const hasOpenEditor = () =>
      Boolean(body.querySelector(".pf-living-memory-editor"));
    const showExternalUpdateHint = (card: PaperMemoryCardDto) => {
      if (body.querySelector("[data-pf-testid='memory-external-update']")) {
        return;
      }
      const isZh = this._zh();
      const banner = body.ownerDocument.createElement("div");
      banner.className = "pf-living-memory-ext-update";
      banner.setAttribute("role", "status");
      banner.setAttribute("data-pf-testid", "memory-external-update");
      const msg = body.ownerDocument.createElement("span");
      msg.textContent = isZh
        ? "检测到外部记忆更新，保存或取消草稿后可加载最新内容"
        : "External memory update available — draft preserved";
      const btn = body.ownerDocument.createElement("button");
      btn.type = "button";
      btn.className = "pf-btn-link";
      btn.textContent = isZh ? "加载最新" : "Load latest";
      btn.addEventListener("click", () => {
        this._renderLivingMemoryBody(body, card, paperKey);
      });
      banner.appendChild(msg);
      banner.appendChild(btn);
      body.insertBefore(banner, body.firstChild);
    };

    const cached = this._memoryCardCache.get(paperKey);
    if (!hasOpenEditor()) {
      if (cached) {
        this._renderLivingMemoryBody(body, cached, paperKey);
      } else {
        body.empty();
      }
    }
    const client = this._getClient() as unknown as {
      getMemoryCard?: (key: string) => Promise<PaperMemoryCardDto>;
    } | null;
    if (typeof client?.getMemoryCard !== "function") {
      if (!cached && !hasOpenEditor()) {
        this._renderLivingMemoryBody(body, null, paperKey);
      }
      return;
    }
    try {
      const card = await client.getMemoryCard(paperKey);
      this._setBoundedCache(this._memoryCardCache, paperKey, card);
      if (this._currentPaperKey !== paperKey) return;
      if (hasOpenEditor()) {
        showExternalUpdateHint(card);
        return;
      }
      this._renderLivingMemoryBody(body, card, paperKey);
    } catch {
      if (!cached && !hasOpenEditor()) {
        this._renderLivingMemoryBody(body, null, paperKey);
      }
    }
  }

  /* ── Paper Overview Card: read from formal note body ── */
  _renderPaperOverviewCard(
    container: HTMLElement,
    entry: { main_note_path?: string; note_path?: string }
  ) {
    const card = container.createEl("div", {
      cls: "paperforge-paper-overview",
    });
    const header = card.createEl("div", {
      cls: "paperforge-paper-overview-header",
    });
    header.createEl("span", {
      cls: "paperforge-paper-overview-title",
      text: t("dash_overview_title"),
    });
    const body = card.createEl("div", {
      cls: "paperforge-paper-overview-body",
    });
    const notePath = entry.main_note_path || entry.note_path;
    const cachedExcerpt = notePath
      ? this._overviewTextCache.get(notePath)
      : undefined;
    const excerptEl = body.createEl("div", {
      cls: "paperforge-paper-overview-excerpt",
      text: cachedExcerpt ? "" : t("dash_checking"),
    });
    const renderExtracted = (extracted: string) => {
      const oldToggle = body.querySelector(".paperforge-expand-container");
      if (oldToggle) oldToggle.remove();
      const truncated =
        extracted.length > 200 ? extracted.slice(0, 200) + "..." : extracted;
      excerptEl.setText(truncated);
      if (extracted.length > 200) {
        const expandContainer = body.createEl("div", {
          cls: "paperforge-expand-container",
        });
        const expandBtn = expandContainer.createEl("button", {
          cls: "paperforge-expand-icon",
          title: t("dash_expand_collapse"),
        });
        setPfIcon(expandBtn, "chevron-down", 14);
        let expanded = false;
        expandContainer.addEventListener("click", () => {
          excerptEl.setText(expanded ? truncated : extracted);
          expandBtn.classList.toggle("is-expanded", !expanded);
          expanded = !expanded;
        });
      }
    };
    if (cachedExcerpt) {
      renderExtracted(cachedExcerpt);
    }
    if (notePath) {
      const activeKey = this._currentPaperKey;
      const readNote = async (): Promise<string | null> => {
        if (!(await this.app.vault.adapter.exists(notePath))) return null;
        const noteFile = this.app.vault.getAbstractFileByPath(notePath);
        return noteFile instanceof TFile
          ? this.app.vault.read(noteFile)
          : this.app.vault.adapter.read(notePath);
      };
      void readNote()
        .then((content: string | null) => {
          if (this._currentPaperKey && this._currentPaperKey !== activeKey)
            return;
          if (content === null) {
            excerptEl.setText(t("paper_note_missing"));
            return;
          }
          const extracted = this._extractOverviewFromNote(content);
          if (extracted) {
            this._setBoundedCache(this._overviewTextCache, notePath, extracted);
            if (extracted !== cachedExcerpt) {
              renderExtracted(extracted);
            }
          } else {
            this._overviewTextCache.delete(notePath);
            excerptEl.setText(t("dash_overview_empty_cta"));
          }
        })
        .catch(() => {
          if (!cachedExcerpt) {
            excerptEl.setText(t("dash_overview_read_error"));
          }
        });
    } else {
      excerptEl.setText(t("dash_overview_empty"));
    }
  }

  private _showMemoryUndoNotice(
    paperKey: string,
    facet: string,
    facetLabel: string,
    previousContent: string,
    bodyHost: HTMLElement
  ): void {
    const isZh = this._zh();
    const msg = isZh ? `已清除「${facetLabel}」` : `Cleared "${facetLabel}"`;
    const client = this._getClient() as {
      refineMemoryCard?: (
        k: string,
        f: string,
        c: string
      ) => Promise<PaperMemoryCardDto>;
    } | null;
    if (!previousContent || typeof client?.refineMemoryCard !== "function") {
      pfNotify(this._pf() ?? this.app, msg);
      return;
    }
    const pfPlugin = (
      this.app as unknown as {
        plugins?: {
          plugins?: Record<
            string,
            {
              toastQueue?: {
                push?: (input: {
                  id?: string;
                  tone?: "info" | "success" | "warning" | "danger";
                  message: string;
                  undoLabel?: string;
                  onUndo?: () => void;
                  persistent?: boolean;
                }) => string;
              };
            }
          >;
        };
      }
    )?.plugins?.plugins?.paperforge;
    const restoreFacet = () =>
      client.refineMemoryCard!(paperKey, facet, previousContent)
        .then((restored) => {
          this._setBoundedCache(this._memoryCardCache, paperKey, restored);
          if (bodyHost.isConnected) {
            this._renderLivingMemoryBody(bodyHost, restored, paperKey);
          }
        })
        .catch((err: unknown) => {
          pfNotify(
            this._pf() ?? this.app,
            t("dash_mem_save_failed").replace(
              "{detail}",
              formatHumanError(err)
            ),
            5000
          );
        });
    pfNotify(pfPlugin ?? this.app, {
      id: `memory-facet-undo-${paperKey}-${facet}`,
      tone: "info",
      message: msg,
      undoLabel: isZh ? "撤销" : "Undo",
      persistent: true,
      onUndo: () => {
        void restoreFacet();
      },
    });
  }

  /* ── Companion Paper Mode: Visual OCR Figures & Tables Inspector ── */
  private _renderPaperFiguresSection(
    container: HTMLElement,
    key: string
  ): void {
    const client = this._getClient() as {
      paperBoard?: (k: string) => Promise<{
        tier1_inventory?: {
          objects?: Array<{
            id?: string;
            kind?: string;
            page?: number;
            caption?: string;
            bbox_norm?: number[];
            image_path?: string;
            asset_path?: string;
            crop_path?: string;
            embed_wikilink?: string;
          }>;
        };
      } | null>;
    } | null;
    if (!client || typeof client.paperBoard !== "function") return;

    const section = container.createEl("div", {
      cls: "pf-companion-figures-section pf-is-hidden",
      attr: { "data-pf-testid": "companion-figures-section" },
    });
    const isZh = this._zh();

    const renderObjects = (
      objs: Array<{
        id: string;
        kind: string;
        page: number;
        caption: string;
        bbox?: number[];
        imagePath?: string;
        embedWikilink?: string;
      }>
    ) => {
      if (!section.isConnected) return;
      section.empty();
      if (objs.length === 0) {
        this._updateCompanionLensCount("figures", 0);
        section.classList.remove("pf-is-hidden");
        const empty = section.createEl("div", {
          cls: "pf-empty-guided",
          attr: { "data-pf-testid": "companion-figures-empty" },
        });
        const ico = empty.createEl("span", { cls: "pf-empty-guided-ico" });
        setPfIcon(ico, "layers", 16);
        empty.createEl("div", {
          cls: "pf-empty-guided-title",
          text: isZh ? "暂无已提取图表" : "No extracted figures yet",
        });
        empty.createEl("div", {
          cls: "pf-empty-guided-desc",
          text: isZh
            ? "完成全文解析（OCR）后，论文图表与表格会自动出现在这里。"
            : "Run fulltext parsing (OCR) to extract figures and tables here.",
        });
        return;
      }
      this._updateCompanionLensCount("figures", objs.length);
      section.classList.remove("pf-is-hidden");
      const head = section.createEl("div", {
        cls: "pf-companion-figures-head",
      });
      head.createEl("span", {
        cls: "pf-companion-figures-title",
        text: isZh
          ? `图表与表格 (${objs.length})`
          : `Figures & Tables (${objs.length})`,
      });
      const grid = section.createEl("div", {
        cls: "pf-companion-figures-grid",
        attr: { "data-pf-testid": "companion-figures-grid" },
      });
      const vault = this.app?.vault as unknown as {
        getFiles?: () => Array<{ path: string; name: string }>;
        adapter?: { getResourcePath?: (p: string) => string };
      };
      const pfPlugin = this._pf();

      for (const obj of objs) {
        const isTable = obj.kind === "table";
        const label = obj.caption || obj.id;
        let matchedPath = obj.imagePath || "";
        if (!matchedPath && obj.embedWikilink) {
          const m = obj.embedWikilink.match(/!?\[\[([^|\]]+)/);
          if (m?.[1]) matchedPath = m[1].trim();
        }
        if (!matchedPath && typeof vault?.getFiles === "function") {
          const keyLow = key.toLowerCase();
          const idLow = obj.id.toLowerCase();
          const hit = (vault.getFiles() || []).find((f) => {
            const lp = f.path.toLowerCase();
            return (
              /\.(png|jpe?g|webp)$/i.test(lp) &&
              lp.includes(keyLow) &&
              (!idLow || lp.includes(idLow))
            );
          });
          if (hit) matchedPath = hit.path;
        }
        const imgSrc = this._resolveFigureImageSrc(matchedPath);
        const embedLink =
          obj.embedWikilink ||
          (matchedPath
            ? `![[${matchedPath}]]`
            : `![[${key}_${obj.id || `${obj.kind}_p${obj.page}`}.jpg]]`);

        const card = grid.createEl("div", {
          cls: "pf-companion-fig-card",
          attr: {
            "data-pf-testid": "companion-figure-card",
            "data-obj-id": obj.id,
          },
        });
        const thumb = card.createEl("div", { cls: "pf-companion-fig-thumb" });
        if (imgSrc) {
          const img = thumb.createEl("img", {
            cls: "pf-companion-fig-img",
            attr: { src: imgSrc, alt: label, loading: "lazy" },
          });
          img.addEventListener("error", () => {
            img.remove();
            thumb.classList.add("is-placeholder");
            thumb.createEl("span", {
              cls: "pf-companion-fig-tag",
              text: `${isTable ? "Table" : "Fig"} · P${obj.page}`,
            });
          });
        } else {
          thumb.classList.add("is-placeholder");
          thumb.createEl("span", {
            cls: "pf-companion-fig-tag",
            text: `${isTable ? "Table" : "Fig"} · P${obj.page}`,
          });
        }

        const meta = card.createEl("div", { cls: "pf-companion-fig-meta" });
        const top = meta.createEl("div", { cls: "pf-companion-fig-top" });
        top.createEl("span", {
          cls: `pf-pdf-toc-obj-kind is-${isTable ? "table" : "figure"}`,
          text: isTable ? "Table" : "Fig",
        });
        top.createEl("span", {
          cls: "pf-companion-fig-page pf-tnum",
          text: `P${obj.page}`,
        });
        const copyBtn = createPfIconBtn(top, {
          icon: "copy",
          label: isZh ? "复制 ![[...]] 嵌入" : "Copy ![[...]] embed",
          size: 12,
          cls: "pf-companion-fig-copy",
          testid: "companion-fig-copy-embed",
        });
        copyBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void navigator.clipboard?.writeText?.(embedLink).catch(() => {});
          pfNotify(
            this._pf() ?? this.app,
            isZh ? `已复制 ${embedLink}` : `Copied ${embedLink}`
          );
        });
        meta.createEl("div", {
          cls: "pf-companion-fig-caption",
          text: label,
          attr: { title: label },
        });
        card.addEventListener("mouseenter", () => {
          this._showFigureZoomPeek(card, {
            imgSrc,
            caption: label,
            page: obj.page,
            isTable,
          });
        });
        card.addEventListener("mouseleave", () => {
          this._hideFigureZoomPeek();
        });
        const jumpToPdf = () => {
          void pfPlugin?.openPaperPdf?.(key, {
            page: obj.page,
            focusRects: obj.bbox ? [obj.bbox] : undefined,
            focusLabel: label.slice(0, 48),
            targetId: obj.id,
          });
        };
        card.addEventListener("click", () => {
          this._hideFigureZoomPeek();
          jumpToPdf();
          if (imgSrc) {
            this._openFigureLightbox({
              imgSrc,
              caption: label,
              page: obj.page,
              isTable,
              onJumpPdf: jumpToPdf,
            });
          }
        });
      }
    };

    const cached = this._paperBoardObjectsCache.get(key);
    if (cached) {
      renderObjects(cached);
      return;
    }

    void (
      this._fetchPaperBoardDedup(client, key) as Promise<{
        tier1_inventory?: {
          objects?: Array<{
            id?: string;
            kind?: string;
            page?: number;
            caption?: string;
            bbox_norm?: number[];
            image_path?: string;
            asset_path?: string;
            crop_path?: string;
            embed_wikilink?: string;
          }>;
        };
      } | null>
    )
      .then((board) => {
        const rawObjs = board?.tier1_inventory?.objects;
        const parsed = Array.isArray(rawObjs)
          ? rawObjs
              .filter((o) => o && (o.id || o.caption) && Number(o.page) >= 1)
              .map((o) => ({
                id: String(o.id || ""),
                kind: String(o.kind || "figure"),
                page: Math.max(1, Math.trunc(Number(o.page) || 1)),
                caption: String(o.caption || ""),
                bbox:
                  Array.isArray(o.bbox_norm) && o.bbox_norm.length >= 4
                    ? o.bbox_norm.slice(0, 4).map(Number)
                    : undefined,
                imagePath:
                  String(
                    o.image_path || o.asset_path || o.crop_path || ""
                  ).trim() || undefined,
                embedWikilink:
                  String(o.embed_wikilink || "").trim() || undefined,
              }))
          : [];
        this._setBoundedCache(this._paperBoardObjectsCache, key, parsed, 40);
        if (
          (this._currentPaperKey && this._currentPaperKey !== key) ||
          !section.isConnected
        )
          return;
        renderObjects(parsed);
      })
      .catch(() => {
        // Non-fatal: Figures section remains hidden
      });
  }

  /* ── Render Living Memory prose with Markdown formatting + PDF page & Fig/Table DeepLinks ── */
  private _renderLivingMemoryTextWithDeepLinks(
    container: HTMLElement,
    text: string,
    paperKey: string
  ): void {
    container.empty();
    const raw = String(text || "");
    if (!raw) return;

    const doc = container.ownerDocument || document;
    const pfPlugin = this._pf();

    const resolveObjectTarget = (
      kind: "figure" | "table",
      numStr: string
    ): { page: number; bbox?: number[]; caption?: string } | null => {
      const objs = this._paperBoardObjectsCache.get(paperKey) ?? [];
      const wantedNum = numStr.replace(/^S\.?/i, "").trim().toLowerCase();
      for (const o of objs) {
        const isTab = o.kind === "table";
        if ((kind === "table") !== isTab) continue;
        const m =
          o.caption.match(
            /(?:figure|fig\.?|table|tab\.?|图|表)\s*(?:S\.?\s*)?(\d+|[IVXLCDM]+)\b/i
          ) || o.id.match(/(?:figure|fig|table|tab)_?0*(\d+)/i);
        if (m && m[1].toLowerCase() === wantedNum) {
          return { page: o.page, bbox: o.bbox, caption: o.caption };
        }
      }
      return null;
    };

    const appendInlineWithLinks = (targetEl: HTMLElement, seg: string) => {
      // Inline Markdown (**bold**, `code`), Obsidian [[Key]]/[[Key|Alias]] wikilinks, and PDF DeepLinks (p.N, Fig. N, Table N)
      const tokenRe =
        /(\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]|\*\*[^*\n]+?\*\*|`[^`\n]+?`|\[[^\]]*?\bp\.\s*(\d+)[^\]]*\]|\bp\.\s*(\d+)\b|第\s*(\d+)\s*页|\b(?:Fig(?:ure)?\.?|图)\s*(S?\d+)\b|\b(?:Tab(?:le)?\.?|表)\s*(S?\d+)\b)/gi;
      let cursor = 0;
      let match: RegExpExecArray | null;
      while ((match = tokenRe.exec(seg)) !== null) {
        if (match.index > cursor) {
          targetEl.appendChild(
            doc.createTextNode(seg.slice(cursor, match.index))
          );
        }
        const full = match[1];
        if (match[2]) {
          const linkTarget = match[2].trim();
          const linkLabel = (match[3] || match[2]).trim();
          const pill = targetEl.createEl("button", {
            cls: "pf-wikilink-pill",
            type: "button",
            text: linkLabel,
            attr: {
              "data-pf-testid": "wikilink-pill",
              "data-wikilink-target": linkTarget,
              title: linkTarget,
            },
          });
          pill.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const ws = this.app?.workspace as unknown as {
              openLinkText?: (
                linktext: string,
                sourcePath: string,
                newLeaf?: boolean
              ) => Promise<void> | void;
            };
            const snapRows = (
              this._pf() as {
                _baseSnapshotCache?: {
                  rows?: Record<
                    string,
                    { main_note_path?: string; citation_key?: string }
                  >;
                };
              }
            )?._baseSnapshotCache?.rows;
            const matchedRow =
              snapRows?.[linkTarget] ??
              Object.values(snapRows ?? {}).find(
                (r) =>
                  r?.citation_key?.toLowerCase() === linkTarget.toLowerCase()
              );
            if (matchedRow?.main_note_path) {
              void openVaultFileSafely(this.app, {
                filePath: matchedRow.main_note_path,
                zoteroKey: linkTarget,
                preferRootLeaf: true,
              });
            } else if (typeof ws?.openLinkText === "function") {
              void ws.openLinkText(linkTarget, "", false);
            } else {
              void openVaultFileSafely(this.app, {
                filePath: linkTarget,
                zoteroKey: linkTarget,
                preferRootLeaf: true,
              });
            }
          });
        } else if (
          full.startsWith("**") &&
          full.endsWith("**") &&
          full.length > 4
        ) {
          const strong = targetEl.createEl("strong");
          appendInlineWithLinks(strong, full.slice(2, -2));
        } else if (
          full.startsWith("`") &&
          full.endsWith("`") &&
          full.length > 2
        ) {
          targetEl.createEl("code", {
            cls: "pf-memory-inline-code",
            text: full.slice(1, -1),
          });
        } else if (match[4] || match[5] || match[6]) {
          const pageNum = Number(match[4] || match[5] || match[6] || 0);
          if (pageNum > 0 && paperKey) {
            const chip = targetEl.createEl("button", {
              cls: "pf-memory-deeplink pf-tnum",
              type: "button",
              text: full,
              attr: {
                "data-pf-testid": `memory-deeplink-p${pageNum}`,
                "data-page": String(pageNum),
                title: t("dash_jump_pdf_page").replace(
                  "{page}",
                  String(pageNum)
                ),
              },
            });
            chip.addEventListener("click", () => {
              void pfPlugin?.openPaperPdf?.(paperKey, { page: pageNum });
            });
          } else {
            targetEl.appendChild(doc.createTextNode(full));
          }
        } else if (match[7] || match[8]) {
          const isTable = Boolean(match[8]);
          const numTok = (match[7] || match[8] || "").trim();
          const objKind: "figure" | "table" = isTable ? "table" : "figure";
          const chip = targetEl.createEl("button", {
            cls: "pf-memory-deeplink pf-memory-deeplink--object pf-tnum",
            type: "button",
            text: full,
            attr: {
              "data-pf-testid": `memory-deeplink-${isTable ? "table" : "fig"}${numTok}`,
              "data-object-ref": `${objKind}:${numTok}`,
              title: isTable
                ? `Jump to Table ${numTok}`
                : `Jump to Fig. ${numTok}`,
            },
          });
          chip.addEventListener("click", () => {
            const resolved = resolveObjectTarget(objKind, numTok);
            if (resolved) {
              void pfPlugin?.openPaperPdf?.(paperKey, {
                page: resolved.page,
                focusRects: resolved.bbox ? [resolved.bbox] : undefined,
                focusLabel: full,
              });
            } else {
              void pfPlugin?.openPaperPdf?.(paperKey, {});
            }
          });
        } else {
          targetEl.appendChild(doc.createTextNode(full));
        }
        cursor = match.index + match[0].length;
      }
      if (cursor < seg.length) {
        targetEl.appendChild(doc.createTextNode(seg.slice(cursor)));
      }
    };

    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    let currentList: HTMLElement | null = null;
    const isMultiLineStructured = lines.length > 1 || /^\s*[-*•]\s+/.test(raw);
    if (!isMultiLineStructured) {
      appendInlineWithLinks(container, raw);
      return;
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        currentList = null;
        continue;
      }
      const bulletMatch = trimmed.match(/^[-*•]\s+(.*)$/);
      if (bulletMatch) {
        if (!currentList) {
          currentList = container.createEl("ul", {
            cls: "pf-memory-md-list",
          });
        }
        const li = currentList.createEl("li");
        appendInlineWithLinks(li, bulletMatch[1]);
      } else {
        currentList = null;
        const p = container.createEl("p", { cls: "pf-memory-md-para" });
        appendInlineWithLinks(p, trimmed);
      }
    }
  }

  /* ── Extract overview from formal note body ── */
  _extractOverviewFromNote(content: string): string | null {
    if (!content) return null;
    let deepIdx = content.indexOf("## \uD83D\uDD0D \u7CBE\u8BFB");
    if (deepIdx === -1) deepIdx = content.indexOf("## \u7CBE\u8BFB");
    if (deepIdx === -1) return null;
    const section = content.slice(deepIdx);
    const markers = [
      "**\u4E00\u53E5\u8BDD\u603B\u89C8:**",
      "**\u4E00\u53E5\u8BDD\u603B\u89C8**",
      "**\u6587\u7AE0\u6458\u8981:**",
      "**\u6587\u7AE0\u6458\u8981**",
    ];
    for (const marker of markers) {
      const idx = section.indexOf(marker);
      if (idx !== -1) {
        const after = section.slice(idx + marker.length);
        const cutMarkers = [
          "**5 Cs",
          "**Figure",
          "**\u8BC1\u636E",
          "### Pass 2",
          "## ",
        ];
        let nextCut = after.length;
        for (const cm of cutMarkers) {
          const ci = after.indexOf(cm);
          if (ci !== -1 && ci < nextCut) nextCut = ci;
        }
        const nnIdx = after.indexOf("\n\n");
        if (nnIdx !== -1 && nnIdx < nextCut) nextCut = nnIdx;
        let text = after.slice(0, nextCut).trim();
        if (text.startsWith("**")) text = text.slice(2);
        if (text.endsWith("**")) text = text.slice(0, -2);
        return text || null;
      }
    }
    const firstNewline = section.indexOf("\n");
    if (firstNewline === -1) return null;
    const para = section
      .slice(firstNewline + 1)
      .split("\n\n")[0]
      .trim();
    if (!para || para.startsWith("###") || para.startsWith("##")) return null;
    return para.length > 300 ? para.slice(0, 300) + "..." : para;
  }

  /* ── Recent Discussion Card: read ai/discussion.md ── */
  _renderRecentDiscussionCard(container: HTMLElement, entry: any) {
    const card = container.createEl("div", {
      cls: "paperforge-discussion-card pf-is-hidden",
    });
    if (!entry.note_path) return;
    const lastSlash = entry.note_path.lastIndexOf("/");
    const wsDir =
      lastSlash !== -1 ? entry.note_path.substring(0, lastSlash) : ".";
    const mdPath = wsDir + "/ai/discussion.md";
    (this.app.vault.adapter as any)
      .exists(mdPath)
      .then((exists: boolean) => {
        if (!exists) return;
        return (this.app.vault.adapter as any).read(mdPath);
      })
      .then(async (raw: string) => {
        if (!raw) return;
        const pairs = this._parseDiscussionMD(raw);
        if (!pairs || pairs.length === 0) return;
        card.classList.remove("pf-is-hidden");
        const header = card.createEl("div", {
          cls: "paperforge-discussion-header",
        });
        header.createEl("span", {
          cls: "paperforge-discussion-title",
          text: t("dash_discussions_title"),
        });
        for (const qa of pairs) {
          const item = card.createEl("div", {
            cls: "paperforge-discussion-item",
          });
          const qEl = item.createEl("div", { cls: "paperforge-discussion-q" });
          qEl.createEl("span", {
            cls: "paperforge-discussion-q-label",
            text: "Q: ",
          });
          qEl.createEl("span", {
            cls: "paperforge-discussion-q-text",
            text: qa.question,
          });
          const aEl = item.createEl("div", { cls: "paperforge-discussion-a" });
          let longAnswer = false;
          if (qa.answer && qa.answer.length > 500) {
            longAnswer = true;
            aEl.classList.add("paperforge-discussion-a-collapsed");
          }
          await MarkdownRenderer.render(
            this.app,
            qa.answer || "",
            aEl,
            mdPath,
            this
          );
          if (longAnswer) {
            let expanded = false;
            item.classList.add("pf-cursor-pointer");
            item.addEventListener("click", () => {
              expanded = !expanded;
              aEl.classList.toggle(
                "paperforge-discussion-a-collapsed",
                !expanded
              );
              aEl.classList.toggle(
                "paperforge-discussion-a-expanded",
                expanded
              );
            });
          }
        }
        const viewAll = card.createEl("a", {
          cls: "paperforge-discussion-viewall",
          text: t("dash_discussions_view_all"),
        });
        viewAll.addEventListener("click", (e: MouseEvent) => {
          e.preventDefault();
          const discFile = this.app.vault.getAbstractFileByPath(mdPath);
          if (discFile) {
            void openVaultFileSafely(this.app, {
              filePath: mdPath,
              preferRootLeaf: true,
              missingNotice: t("dash_discussions_missing"),
            });
          } else {
            pfNotify(this._pf() ?? this.app, t("dash_discussions_missing"));
          }
        });
      })
      .catch(() => {
        // Ownership: local vault read with no client terminal — one fixed
        // diagnostic, never the path or the Error payload.
        traceConsoleError({
          op: "discussion.read",
          stage: "local",
          code: "backend_error",
          exitCode: null,
        });
      });
  }

  _parseDiscussionMD(
    content: string
  ): { question: string; answer: string }[] | null {
    const sessions = content.split(/\n## /).slice(1);
    if (sessions.length === 0) return null;
    const lastSession = sessions[sessions.length - 1];
    const pairs: { question: string; answer: string }[] = [];
    const qaBlocks = lastSession.split(/\*\*\u95EE\u9898:\*\*/).slice(1);
    for (const block of qaBlocks) {
      const answerMatch = block.match(/\*\*\u89E3\u7B54:\*\*/);
      if (!answerMatch) continue;
      const question = block.substring(0, answerMatch.index).trim();
      const answer = block
        .substring(answerMatch.index! + "\u89E3\u7B54:".length + 4)
        .trim();
      pairs.push({ question, answer });
    }
    return pairs.slice(-3);
  }

  /* ── Paper Technical Details (disclosure with workflow toggles) ── */
  _renderPaperTechnicalDetails(container: HTMLElement, entry: any) {
    const key = this._currentPaperKey;
    const section = container.createEl("div", {
      cls: "paperforge-technical-details",
    });
    const toggle = section.createEl("button", {
      cls: "paperforge-technical-details-toggle",
    });
    const body = section.createEl("div", {
      cls: "paperforge-technical-details-body pf-is-hidden",
    });
    if (this._techDetailsExpanded) {
      body.classList.remove("pf-is-hidden");
      toggle.setText(`${t("dash_advanced_flags_label")} \u25BE`);
    } else {
      toggle.setText(`${t("dash_advanced_flags_label")} \u25B8`);
    }
    toggle.addEventListener("click", () => {
      const visible = !body.classList.contains("pf-is-hidden");
      body.classList.toggle("pf-is-hidden", visible);
      toggle.setText(
        visible
          ? `${t("dash_advanced_flags_label")} \u25B8`
          : `${t("dash_advanced_flags_label")} \u25BE`
      );
      this._techDetailsExpanded = !visible;
    });
    const togglesRow = body.createEl("div", {
      cls: "paperforge-workflow-toggles",
    });
    const toggleFields = [
      { key: "do_ocr", label: "OCR", hint: t("dash_flag_ocr_hint") },
      {
        key: "analyze",
        label: t("dash_pill_deep"),
        hint: t("dash_flag_deep_hint"),
      },
    ];
    for (const tf of toggleFields) {
      const label = togglesRow.createEl("label", {
        cls: "paperforge-workflow-toggle",
      });
      const cb = label.createEl("input", {
        type: "checkbox",
        cls: "paperforge-workflow-checkbox pf-switch",
        // Stable hook for the acceptance harness: label text is localized, so
        // a test that finds the checkbox by text breaks with the language.
        attr: { "data-pf-testid": `flag-${tf.key}` },
      });
      cb.checked = entry[tf.key] === true;
      label.createEl("span", {
        cls: "paperforge-workflow-toggle-label",
        text: tf.label,
      });
      label.createEl("span", {
        cls: "paperforge-workflow-toggle-hint",
        text: tf.hint,
      });
      cb.addEventListener("change", () => {
        void (async () => {
          const newVal = cb.checked;
          const client = this._getClient();
          if (!client) {
            this._setRecoveryError(
              t("dash_backend_unavailable") || "后端不可用",
              t("backend_missing_body") || "",
              [
                {
                  label: t("backend_missing_btn") || "打开设置",
                  primary: true,
                  run: () => {
                    const pf = this._pf();
                    pf?.openSetupJourney?.();
                  },
                },
              ]
            );
            cb.checked = !newVal;
            return;
          }
          try {
            // Python authority: the note frontmatter is Python's own
            // literature note — the client passes key/field/value only
            // (final-leaf census: processFrontMatter retired).
            await client.setNoteFlag(
              key!,
              tf.key as "do_ocr" | "analyze",
              newVal
            );
            this._clearRecoveryError();
            this._patchCachedEntry(key!, { [tf.key]: newVal });
            this._currentPaperEntry = patchEntryWorkflowState(
              this._currentPaperEntry,
              { [tf.key]: newVal }
            );
          } catch (err: any) {
            // fail closed: revert the checkbox, never leave a lying UI state
            cb.checked = !newVal;
            this._setRecoveryError(
              t("dash_status_update_failed"),
              formatHumanError(err),
              [
                {
                  label: t("dash_recovery_retry"),
                  primary: true,
                  run: () => {
                    cb.checked = newVal;
                    cb.dispatchEvent(new Event("change"));
                  },
                },
              ]
            );
          }
        })();
      });
    }
    const health = entry.health || {};
    const statusMap: Record<string, string> = {
      done: t("ocr_ws_status_done"),
      processing: t("ocr_ws_status_processing"),
      queued: t("ocr_ws_status_queued"),
      failed: t("ocr_ws_status_failed"),
      done_incomplete: t("ocr_ws_status_incomplete"),
      done_degraded: t("ocr_ws_status_degraded"),
      nopdf: t("ocr_ws_status_nopdf"),
      pending: t("ocr_ws_status_pending"),
    };
    const localizedOcrStatus =
      (entry.ocr_status && statusMap[String(entry.ocr_status)]) ||
      entry.ocr_status ||
      "\u2014";
    const isZhTech = this._zh();
    const notePathLabel = t("dash_tech_note_path") || "笔记路径";
    const rows = [
      [
        t("dash_tech_pdf_status") || "PDF 状态",
        formatTechnicalHealthLabel(health.pdf_health, isZhTech),
      ],
      [t("dash_tech_ocr_status") || "解析状态", localizedOcrStatus],
      [
        t("dash_tech_asset_status") || "附件状态",
        formatTechnicalHealthLabel(health.asset_health, isZhTech),
      ],
      [notePathLabel, entry.note_path || "\u2014"],
    ];
    const copyableLabels = new Set([notePathLabel, "Note Path", "Key"]);
    for (const [l, v] of rows) {
      const row = body.createEl("div", { cls: "paperforge-technical-row" });
      row.createEl("span", { cls: "paperforge-technical-label", text: l });
      const valEl = row.createEl("span", {
        cls: "paperforge-technical-value",
        text: String(v),
      });
      if (copyableLabels.has(l) && v && v !== "\u2014") {
        valEl.addClass("pf-copy");
        valEl.addEventListener("click", () => {
          navigator.clipboard.writeText(v);
          pfNotify(
            this._pf() ?? this.app,
            `${l} ${t("dash_copied") || "copied"}`
          );
        });
      }
    }
    if (!key) return;
    this._renderQualitySection(body, key);
  }

  /* ── Render Quality (Ticket 06: typed-client projection only — the
     reconcile/render core, CAS/journal/plan-hash semantics stay frozen
     backend contracts) ── */
  private _qualityStagingCache: {
    key: string;
    data: Record<string, unknown>;
  } | null = null;

  private _renderQualitySection(body: HTMLElement, key: string) {
    const section = body.createEl("div", {
      cls: "paperforge-quality-section",
    });
    const toggle = section.createEl("button", {
      cls: "paperforge-technical-details-toggle",
    });
    const qualityBody = section.createEl("div", {
      cls: "paperforge-quality-body pf-is-hidden",
    });
    const qualityTitle = t("dash_tech_render_audit") || "渲染核查";
    toggle.setText(`${qualityTitle} \u25B8`);
    toggle.addEventListener("click", () => {
      const visible = !qualityBody.classList.contains("pf-is-hidden");
      qualityBody.classList.toggle("pf-is-hidden", visible);
      toggle.setText(
        visible ? `${qualityTitle} \u25B8` : `${qualityTitle} \u25BE`
      );
      if (!visible && !qualityBody.dataset.loaded) {
        void this._loadQualitySection(qualityBody, key);
      }
    });
  }

  private async _loadQualitySection(container: HTMLElement, key: string) {
    const client = this._getClient();
    if (!client) {
      container.empty();
      container.dataset.loaded = "1";
      container.createEl("p", {
        cls: "pf-status-warn",
        text: t("dash_backend_unavailable"),
      });
      return;
    }
    container.dataset.loaded = "1";
    container.empty();
    const status = container.createEl("p", {
      cls: "pf-status-checking",
      text: t("dash_checking_render"),
    });
    try {
      const audit = await client.renderAudit(key);
      const papers = (audit?.papers ?? []) as Array<Record<string, unknown>>;
      const paper = papers.find((p) => p["paper_key"] === key);
      const state = String(audit?.state ?? "UNKNOWN");
      status.setText(
        `${t("dash_render_consistency") || "Render consistency"}: ${state}`
      );
      status.setAttr(
        "class",
        state === "CLEAN" ? "pf-status-ok" : "pf-status-warn"
      );
      const issues = (paper?.issues ?? []) as Array<Record<string, unknown>>;
      if (issues.length > 0) {
        const list = container.createEl("ul", {
          cls: "paperforge-quality-issues",
        });
        for (const issue of issues.slice(0, 5)) {
          list.createEl("li", {
            text: String(
              issue["message"] ?? issue["code"] ?? JSON.stringify(issue)
            ),
          });
        }
        if (issues.length > 5) {
          list.createEl("li", { text: `…and ${issues.length - 5} more` });
        }
      }
      const stagingBlock = container.createDiv({
        cls: "paperforge-quality-staging",
      });
      this._renderQualityStaging(stagingBlock, key, container);
    } catch (err: unknown) {
      status.setText(
        `Render audit failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private _renderQualityStaging(
    container: HTMLElement,
    key: string,
    root: HTMLElement
  ) {
    container.empty();
    const cached =
      this._qualityStagingCache?.key === key
        ? this._qualityStagingCache.data
        : null;
    if (!cached) {
      const stageBtn = container.createEl("button", {
        cls: "pf-action-btn",
        text: t("dash_stage_rp"),
      });
      stageBtn.addEventListener("click", () => {
        void this._loadQualityStaging(container, key, root);
      });
      return;
    }
    this._renderQualityStagingData(container, key, cached, root);
  }

  private async _loadQualityStaging(
    container: HTMLElement,
    key: string,
    root: HTMLElement
  ): Promise<void> {
    const client = this._getClient();
    if (!client) {
      container.empty();
      container.createEl("p", {
        cls: "pf-status-warn",
        text: t("dash_backend_unavailable"),
      });
      return;
    }
    container.empty();
    container.createEl("p", {
      cls: "pf-status-checking",
      text: t("dash_staging_rp"),
    });
    try {
      const data = await client.renderReconcileStaging(key);
      this._qualityStagingCache = { key, data };
      this._renderQualityStagingData(container, key, data, root);
    } catch (err: unknown) {
      container.empty();
      container.createEl("p", {
        cls: "pf-status-warn",
        text: `Staging failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private _renderQualityStagingData(
    container: HTMLElement,
    key: string,
    data: Record<string, unknown>,
    root: HTMLElement
  ): void {
    container.empty();
    // ── R exact repairs: per-object promote through the client ──
    const rDetails = (data["r_details"] ?? []) as Array<
      Record<string, unknown>
    >;
    const rRows = rDetails.filter(
      (r) => typeof r["object_id"] === "string" && r["object_id"]
    );
    if (rRows.length > 0) {
      container.createEl("h4", { text: t("dash_r_exact") });
      for (const r of rRows) {
        const objectId = String(r["object_id"]);
        const row = container.createDiv({ cls: "paperforge-quality-r-row" });
        const staged = r["staged"] === true;
        row.createEl("span", {
          text: `${objectId} ${staged ? "(staged)" : "(unstaged)"}`,
        });
        // Corrective E: show the EXACT staged preview the plan promotes —
        // a Python-returned UI artifact, not a bare path string.
        if (r["image"]) {
          this._renderPreviewArtifact(row, String(r["image"]));
        }
        const promote = row.createEl("button", {
          cls: "pf-action-btn",
          text: t("dash_promote"),
        });
        if (!staged) promote.disabled = true;
        promote.addEventListener("click", () => {
          void this._promoteRObject(root, key, objectId);
        });
      }
    }
    // ── P proposals: human-review evidence cards (#06 corrective E).
    // The card shows exactly what the user is authorizing — caption,
    // member blocks, page/bbox, preview, and the reviewed plan hash —
    // all projected by the Python staging DTO, never parsed client-side. ──
    const pDetails = (data["p_details"] ?? []) as Array<
      Record<string, unknown>
    >;
    const pRows = pDetails.filter(
      (p) => typeof p["final_plan_hash"] === "string" && p["final_plan_hash"]
    );
    if (pRows.length > 0) {
      container.createEl("h4", {
        text: t("dash_p_review"),
      });
      for (const p of pRows) {
        const label = String(p["label"] ?? "");
        const planHash = String(p["final_plan_hash"]);
        const card = container.createDiv({
          cls: "paperforge-quality-p-card",
        });
        card.createEl("div", {
          text: `Figure ${label} — page ${String(p["page"] ?? "?")}, decision: ${String(p["decision"] ?? "?")}, staged: ${p["staged"] === true}`,
        });
        const caption = p["caption_text"];
        if (typeof caption === "string" && caption.trim()) {
          card.createEl("div", {
            cls: "paperforge-quality-caption",
            text: caption,
          });
        }
        const memberRefs = (p["member_refs"] ?? []) as Array<
          Record<string, unknown>
        >;
        if (memberRefs.length > 0) {
          const list = card.createEl("ul", {
            cls: "paperforge-quality-members",
          });
          for (const m of memberRefs) {
            list.createEl("li", {
              text: `p${String(m["page"] ?? "?")} · block ${String(m["block_id"] ?? "?")} · bbox ${JSON.stringify(m["bbox"] ?? null)}`,
            });
          }
        }
        if (p["preview"]) {
          this._renderPreviewArtifact(card, String(p["preview"]));
        }
        card.createEl("div", {
          cls: "paperforge-quality-plan-hash",
          text: `plan ${planHash.slice(0, 12)}…`,
        });
        const accept = card.createEl("button", {
          cls: "pf-action-btn",
          text: t("dash_accept"),
        });
        if (p["staged"] !== true) accept.disabled = true;
        accept.addEventListener("click", () => {
          void this._acceptProposalCard(root, key, label, planHash);
        });
      }
    }
    if (rRows.length === 0 && pRows.length === 0) {
      container.createEl("p", {
        text: t("dash_no_candidates"),
      });
    }
  }

  /** Committed R/P mutation → the whole quality read model must refresh
   * (#06 corrective D): clear the staging snapshot, re-run renderAudit, and
   * show the current authoritative state. A structured authority rejection
   * (e.g. STALE_PROPOSAL) also clears staging so the user must re-stage and
   * re-review instead of acting on an invalidated evidence card. */
  /** Corrective (final P1-E): the human must SEE the candidate they are
   * authorizing. The staging DTO's preview path is a Python-returned UI
   * artifact: render the crop inline and offer an explicit open action
   * (Electron shell) for full-size review. Never a bare path string. */
  private _renderPreviewArtifact(container: HTMLElement, previewPath: string) {
    const wrap = container.createDiv({
      cls: "paperforge-quality-preview",
    });
    const img = wrap.createEl("img", {
      cls: "paperforge-quality-preview-img",
      attr: {
        src: "file:///" + previewPath.replace(/\\/g, "/").replace(/^\//, ""),
        alt: "Staged preview",
      },
    });
    img.onerror = () => img.classList.add("pf-is-hidden");
    const openBtn = wrap.createEl("button", {
      cls: "pf-action-btn paperforge-quality-preview-open",
      text: t("dash_open_preview"),
    });
    openBtn.addEventListener("click", () => {
      this._openExternalPath(previewPath);
    });
  }

  private _openExternalPath(path: string): void {
    try {
      const { shell } = require("electron") as {
        shell: { openPath: (p: string) => Promise<string> };
      };
      void shell.openPath(path);
    } catch {
      window.open(path, "_blank");
    }
  }
  private _afterQualityMutation(
    root: HTMLElement,
    key: string,
    rejected: boolean
  ): void {
    this._qualityStagingCache = null;
    void this._loadQualitySection(root, key);
    if (rejected) {
      pfNotify(this._pf() ?? this.app, t("dash_proposal_rejected_stale"), 8000);
    }
  }

  private async _promoteRObject(
    root: HTMLElement,
    key: string,
    objectId: string
  ): Promise<void> {
    const client = this._getClient();
    if (!client) return;
    try {
      const result = await client.promoteR(key, [objectId]);
      const ok = result?.ok === true;
      pfNotify(
        this._pf() ?? this.app,
        ok
          ? t("dash_promoted_ok").replace("{id}", objectId)
          : t("dash_promoted_rejected").replace(
              "{reason}",
              String(result?.error?.code ?? result?.reason ?? "unknown")
            ),
        8000
      );
      this._afterQualityMutation(root, key, !ok);
    } catch (err: unknown) {
      pfNotify(
        this._pf() ?? this.app,
        t("dash_promoted_failed").replace("{detail}", formatHumanError(err)),
        8000
      );
    }
  }

  private async _acceptProposalCard(
    root: HTMLElement,
    key: string,
    label: string,
    planHash: string
  ): Promise<void> {
    const client = this._getClient();
    if (!client) return;
    // The exact SHA-256 the human reviewed is forwarded verbatim; Python
    // rejects any hash that no longer matches the staged final-plan.json.
    try {
      const result = await client.acceptProposal(key, label, planHash);
      const ok = result?.ok === true;
      pfNotify(
        this._pf() ?? this.app,
        ok
          ? t("dash_proposal_accepted").replace("{label}", label)
          : t("dash_proposal_rejected").replace(
              "{reason}",
              String(result?.error?.code ?? result?.reason ?? "unknown")
            ),
        8000
      );
      this._afterQualityMutation(root, key, !ok);
    } catch (err: unknown) {
      pfNotify(
        this._pf() ?? this.app,
        t("dash_proposal_failed").replace("{detail}", formatHumanError(err)),
        8000
      );
    }
  }

  /* ── Next-Step Recommendation Card (D-08, D-09) ── */
  _renderNextStepCard(container: HTMLElement, entry: any, key: string) {
    const isZh = this._zh();
    const isMissingPdf =
      !entry.pdf_path &&
      (entry.has_pdf === false || entry.index_status === "no_pdf");
    if (isMissingPdf) {
      const card = container.createEl("div", {
        cls: "paperforge-next-step-card is-missing-pdf",
        attr: { "data-pf-testid": "companion-missing-pdf-card" },
      });
      card.createEl("div", {
        cls: "paperforge-next-step-label",
        text: isZh ? "无 PDF" : "No PDF",
      });
      card.createEl("div", {
        cls: "paperforge-next-step-text",
        text: isZh
          ? "当前文献暂无本地 PDF 附件，可直接联网抓取并自动同步。"
          : "No local PDF attached yet. Fetch full text online and sync automatically.",
      });
      const trigger = card.createEl("button", {
        cls: "paperforge-next-step-trigger is-primary",
        attr: { type: "button", "data-pf-testid": "companion-fetch-pdf" },
      });
      const iconSpan = trigger.createEl("span", {
        cls: "paperforge-contextual-btn-icon",
      });
      setPfIcon(iconSpan, "external-link", 14);
      const labelEl = trigger.createEl("span", {
        text: isZh ? "抓取 PDF" : "Fetch PDF",
      });
      trigger.addEventListener("click", () => {
        const client = this._getClient();
        const query = String(entry.doi || entry.title || key || "").trim();
        if (!client || typeof client.nativeFetchRun !== "function" || !query) {
          pfNotify(
            this._pf() ?? this.app,
            isZh
              ? "抓取服务暂不可用，请前往「设置 → 抓取」检查抓取组件状态"
              : "Fetch service unavailable — check Settings → Fetch"
          );
          return;
        }
        trigger.disabled = true;
        labelEl.setText(isZh ? "抓取中…" : "Fetching…");
        const pfHost = this._pf() as unknown as
          | {
              setLocalFetchTask?: (
                task: {
                  current: number;
                  total: number;
                  phase?: string;
                  key?: string;
                } | null
              ) => void;
            }
          | undefined;
        const shortTitle = String(entry.title || query).slice(0, 28);
        pfHost?.setLocalFetchTask?.({
          current: 1,
          total: 1,
          key,
          phase: isZh
            ? `补抓 PDF · ${shortTitle}`
            : `Fetching PDF · ${shortTitle}`,
        });
        void client
          .nativeFetchRun(query, { autoSync: true, targetZoteroKey: key })
          .then(async (res) => {
            const ok = isCanonicalFetchSuccess(
              res as unknown as Record<string, unknown> | null
            );
            if (ok) {
              labelEl.setText(isZh ? "已获取 PDF" : "PDF fetched");
              pfNotify(
                this._pf() ?? this.app,
                res?.local_pdf_archived
                  ? isZh
                    ? "PDF 已本地归档（Zotero 离线）并已触发同步"
                    : "PDF archived locally (Zotero offline) and queued for sync"
                  : isZh
                    ? "PDF 抓取成功并已触发同步"
                    : "PDF fetched and queued for sync"
              );
              const pfPlugin = this._pf();
              if (typeof pfPlugin?.refreshBaseSnapshot === "function") {
                await pfPlugin
                  .refreshBaseSnapshot([key])
                  .catch(() => undefined);
              }
              await this._loadDashboardData(true).catch(() => undefined);
              if (
                this._currentMode === "paper" &&
                this._currentPaperKey === key
              ) {
                await this._refreshCurrentMode();
              }
            } else {
              trigger.disabled = false;
              labelEl.setText(isZh ? "抓取 PDF" : "Fetch PDF");
              const isLoginWall = isCanonicalFetchLoginWall(
                res as unknown as Record<string, unknown> | null
              );
              const rawErr =
                typeof res?.fetch?.error === "string"
                  ? res.fetch.error.trim()
                  : typeof res?.error_message === "string"
                    ? res.error_message.trim()
                    : "";
              const errMsg = isLoginWall
                ? isZh
                  ? "需要浏览器验证或校园网 WebVPN 登录，请打开悬浮球抓取抽屉使用 Chrome 解锁"
                  : "Browser verification or WebVPN sign-in required — open Fetch drawer to unlock in Chrome"
                : rawErr && (!isZh || /[\u4e00-\u9fff]/.test(rawErr))
                  ? rawErr
                  : isZh
                    ? "未能自动获取 PDF，可尝试通过机构/WebVPN 登录或手动下载"
                    : "Could not auto-fetch PDF — try campus/WebVPN login or manual download";
              pfNotify(this._pf() ?? this.app, errMsg, 6000);
            }
          })
          .catch((err) => {
            trigger.disabled = false;
            labelEl.setText(isZh ? "抓取 PDF" : "Fetch PDF");
            pfNotify(this._pf() ?? this.app, formatHumanError(err), 6000);
          })
          .finally(() => {
            pfHost?.setLocalFetchTask?.(null);
          });
      });
      return;
    }

    const nextStep = entry.next_step || "ready";
    const hasValidVectors =
      entry.has_vectors === true &&
      entry.vectors_stale !== true &&
      entry.vector_index_ready !== false;
    const isVectorsPending =
      entry.index_status === "indexed_text_only" ||
      ((entry.ocr_status === "done" || entry.ocr_status === "done_degraded") &&
        entry.has_vectors === false &&
        !hasValidVectors);
    if (isVectorsPending && (nextStep === "/pf-deep" || nextStep === "ready")) {
      return;
    }
    const stepInfo: Record<
      string,
      { label: string; text: string; actionId: string | null; icon: PfIconName }
    > = {
      sync: {
        label: t("dash_action_sync") || "同步文献库",
        text: t("dash_next_sync"),
        actionId: "paperforge-sync",
        icon: "refresh-cw",
      },
      ocr: {
        label: t("dash_action_ocr") || "解析全文",
        text: t("dash_next_ocr"),
        actionId: "paperforge-ocr",
        icon: "file-text",
      },
      repair: {
        label: t("dash_action_repair") || "修复问题",
        text: t("dash_next_repair"),
        actionId: "paperforge-repair",
        icon: "wrench",
      },
      "rebuild index": {
        label: t("dash_action_resync") || "重建索引",
        text: t("dash_next_resync"),
        actionId: "paperforge-sync",
        icon: "refresh-cw",
      },
      "/pf-deep": {
        label: t("dash_action_deep") || "可开始精读",
        text: t("dash_next_deep"),
        actionId: null,
        icon: "book-open",
      },
      ready: {
        label: t("dash_action_done") || "已就绪",
        text: t("dash_next_done"),
        actionId: "ready",
        icon: "check",
      },
    };
    const info = stepInfo[nextStep] || stepInfo["ready"];
    const card = container.createEl("div", {
      cls: "paperforge-next-step-card",
    });
    if (nextStep === "ready") card.addClass("ready");
    card.createEl("div", {
      cls: "paperforge-next-step-label",
      text: t("dash_recommended"),
    });
    card.createEl("div", { cls: "paperforge-next-step-text", text: info.text });
    if (info.actionId && info.actionId !== "ready") {
      const trigger = card.createEl("button", {
        cls: entry.pdf_path
          ? "paperforge-next-step-trigger"
          : "paperforge-next-step-trigger is-primary",
      });
      const iconSpan = trigger.createEl("span", {
        cls: "paperforge-contextual-btn-icon",
      });
      setPfIcon(iconSpan, info.icon, 14);
      trigger.createEl("span", { text: info.label });
      trigger.addEventListener("click", () => {
        if (info.actionId === "paperforge-sync") {
          void this._runLibrarySync();
          return;
        }
        const action = ACTIONS.find((a) => a.id === info.actionId);
        if (action) this._runAction(action, trigger);
      });
    } else if (nextStep === "/pf-deep") {
      const isZh = this._zh();
      const trigger = card.createEl("button", {
        cls: "paperforge-next-step-trigger",
        attr: { "data-pf-testid": "copy-mcp-deep-read" },
      });
      const iconSpan = trigger.createEl("span", {
        cls: "paperforge-contextual-btn-icon",
      });
      setPfIcon(iconSpan, "sparkles", 14);
      const labelSpan = trigger.createEl("span", {
        text: isZh ? "复制 AI 精读指令" : "Copy AI Deep-Read Prompt",
      });
      trigger.addEventListener("click", () => {
        const fullPrompt = buildMcpDeepReadPrompt(key, entry.title);
        navigator.clipboard
          .writeText(fullPrompt)
          .then(() => {
            setPfIcon(iconSpan, "check", 14);
            labelSpan.setText(t("copied"));
            pfNotify(
              this._pf() ?? this.app,
              isZh
                ? "已复制 AI 精读指令，直接粘贴到你的 AI 助手"
                : "Copied AI deep-read prompt — paste into your AI assistant"
            );
          })
          .catch(() => {
            this._setRecoveryError(
              t("dash_clipboard_failed"),
              t("dash_clipboard_manual").replace("{cmd}", fullPrompt),
              []
            );
          });
      });
      const platformKey = String(
        (((this.app as any).plugins.plugins as any)["paperforge"] as any)
          ?.settings?.agent_platform || ""
      ).trim();
      const AGENTS: Record<string, string> = {
        claude: "Claude Code",
        cursor: "Cursor",
        github_copilot: "GitHub Copilot",
        windsurf: "Windsurf",
        codex: "Codex",
        gemini: "Gemini CLI",
        cline: "Cline",
      };
      const defaultAssistant = isZh ? "AI 助手" : "AI assistant";
      const platformName =
        platformKey && platformKey !== "opencode"
          ? AGENTS[platformKey] || platformKey
          : defaultAssistant;
      const labelEl = card.createEl("div", {
        cls: "paperforge-agent-platform-label",
      });
      labelEl.setText(
        isZh && platformName === defaultAssistant
          ? "粘贴到 Claude / Cursor / Codex 等 AI 助手即可开始"
          : t("run_in_agent").replace("{0}", platformName)
      );
    } else if (nextStep === "ready") {
      const completeRow = card.createEl("div", {
        cls: "paperforge-complete-row",
      });
      const iconSpan = completeRow.createEl("span", {
        cls: "pf-complete-icon",
      });
      setPfIcon(iconSpan, "check", 14);
      completeRow.createEl("span", { text: info.label });
    }
  }

  private async _registerExternalNote(notePath: string): Promise<TFile | null> {
    if (!(await this.app.vault.adapter.exists(notePath))) return null;
    // Desktop watcher reconciliation registers external files without the
    // destructive read/remove/create cycle. Older hosts fall back to waiting.
    const adapter = this.app.vault.adapter as typeof this.app.vault.adapter & {
      reconcileInternalFile?: (path: string) => Promise<void>;
    };
    if (typeof adapter.reconcileInternalFile === "function") {
      try {
        await adapter.reconcileInternalFile(notePath);
      } catch {
        // Ownership: local vault refresh with no client terminal — one
        // fixed diagnostic, never the path or the Error payload.
        traceConsoleError({
          op: "note.refresh",
          stage: "local",
          code: "backend_error",
          exitCode: null,
        });
      }
    }
    const file = this.app.vault.getAbstractFileByPath(notePath);
    return file instanceof TFile ? file : null;
  }

  async _openSearchResult(
    notePath: string,
    newLeaf: boolean,
    zoteroKey?: string
  ) {
    if (this._searchOpen && !this._searchPinned) {
      this._setSearchOpen(false);
    }
    let file = this.app.vault.getAbstractFileByPath(notePath);
    const isHealthy =
      file instanceof TFile &&
      ((file as { stat?: { size?: number } })?.stat?.size ?? 1) > 0;
    if (
      !isHealthy &&
      zoteroKey &&
      typeof this.app.vault.getMarkdownFiles === "function"
    ) {
      const matches = this.app.vault
        .getMarkdownFiles()
        .filter(
          (f) =>
            f.basename === zoteroKey ||
            (typeof f.basename === "string" &&
              f.basename.startsWith(`${zoteroKey} - `))
        );
      const healthy = matches.find((f) => (f.stat?.size ?? 1) > 0);
      if (healthy) file = healthy;
    }
    if (!(file instanceof TFile)) {
      file = await this._registerExternalNote(notePath);
    }
    if (!(file instanceof TFile)) {
      if (!(await this.app.vault.adapter.exists(notePath))) {
        pfNotify(
          this._pf() ?? this.app,
          t("paper_note_missing") + ": " + notePath,
          6000
        );
        return;
      }
      const deadline = Date.now() + 5000;
      while (!(file instanceof TFile) && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        file = this.app.vault.getAbstractFileByPath(notePath);
      }
    }
    if (file instanceof TFile) {
      // The dashboard lives in a sidebar. getLeaf(false) can therefore reuse
      // that sidebar leaf when it is active; search results must open in the
      // root workspace instead.
      const leaf = newLeaf
        ? this.app.workspace.getLeaf("tab")
        : (this.app.workspace.getMostRecentLeaf() ??
          this.app.workspace.getLeaf(false));
      try {
        await leaf.openFile(file);
        await this.app.workspace.revealLeaf(leaf);
        this.app.workspace.setActiveLeaf(leaf, { focus: true });
        this._clearRecoveryError();
      } catch {
        this._setRecoveryError(
          t("paper_note_missing") || "无法打开文献笔记",
          notePath,
          [
            {
              label: t("dash_recovery_retry") || "重试",
              primary: true,
              run: () => void this._openSearchResult(notePath, newLeaf),
            },
          ]
        );
      }
      return;
    }
    try {
      if (await this.app.vault.adapter.exists(notePath)) {
        this._setRecoveryError(t("dash_note_not_indexed"), notePath, [
          {
            label: t("dash_recovery_retry"),
            primary: true,
            run: () => void this._openSearchResult(notePath, newLeaf),
          },
        ]);
        return;
      }
      this._setRecoveryError(
        t("paper_note_missing") || "笔记文件不存在",
        notePath,
        [
          {
            label: t("dash_sync_library"),
            primary: true,
            run: () => void this._runLibrarySync(),
          },
        ]
      );
    } catch {
      this._setRecoveryError(
        t("paper_note_missing") || "无法打开文献笔记",
        notePath,
        [
          {
            label: t("dash_recovery_retry") || "重试",
            primary: true,
            run: () => void this._openSearchResult(notePath, newLeaf),
          },
        ]
      );
    }
  }

  async _openSearchResultByKey(
    notePath: string | null,
    zoteroKey: string,
    newLeaf: boolean
  ) {
    let resolvedPath = notePath;
    if (!resolvedPath && zoteroKey) {
      await this._loadDashboardData(true);
      const entry = this._getCachedIndex().find(
        (item: unknown) =>
          item !== null &&
          typeof item === "object" &&
          "zotero_key" in item &&
          (item as Record<string, unknown>).zotero_key === zoteroKey
      );
      if (entry && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        resolvedPath =
          typeof record["main_note_path"] === "string" &&
          record["main_note_path"]
            ? record["main_note_path"]
            : typeof record["note_path"] === "string" && record["note_path"]
              ? record["note_path"]
              : null;
      }
    }
    if (resolvedPath) {
      await this._openSearchResult(resolvedPath, newLeaf, zoteroKey);
      return;
    }
    this._setRecoveryError(
      t("paper_note_missing") || "未找到文献笔记",
      zoteroKey || "unknown",
      [
        {
          label: t("dash_sync_library"),
          primary: true,
          run: () => void this._runLibrarySync(),
        },
      ]
    );
  }

  /* ── Collection Mode Render: Batch Workflow Workspace ── */
  _renderCollectionMode() {
    const domain = this._currentDomain || "Unknown";
    const domainItems = this._filterByDomain(domain);
    if (domainItems.length === 0) {
      this._renderGlobalMode();
      return;
    }
    if (!this._contentEl) return;
    const view = this._contentEl.createEl("div", {
      cls: "paperforge-collection-view",
    });
    const totalPapers = domainItems.length;
    let hasPdf = 0,
      ocrDone = 0,
      analyzeReady = 0,
      deepRead = 0;
    let ocrPending = 0,
      ocrProcessing = 0,
      ocrFailed = 0;
    for (const item of domainItems) {
      if (item.has_pdf) hasPdf++;
      if (item.ocr_status === "done") ocrDone++;
      if (item.ocr_status === "done" && item.analyze === true) analyzeReady++;
      if (item.deep_reading_status === "done") deepRead++;
      const ocs = item.ocr_status || "";
      if (ocs === "pending" || ocs === "queued") ocrPending++;
      else if (ocs === "processing") ocrProcessing++;
      else if (
        ocs === "failed" ||
        ocs === "blocked" ||
        ocs === "done_incomplete"
      )
        ocrFailed++;
    }
    const header = view.createEl("div", {
      cls: "paperforge-collection-header",
    });
    header.createEl("div", {
      cls: "paperforge-collection-title",
      text: domain,
    });
    header.createEl("span", {
      cls: "pf-badge-outline is-muted paperforge-collection-count-badge",
      text: `${totalPapers} ${t("dash_papers")}`,
    });

    const wfSection = view.createEl("div", {
      cls: "paperforge-workflow-overview",
    });
    wfSection.createEl("div", {
      cls: "paperforge-section-label",
      text: t("dash_workflow_overview"),
    });
    const kpiGrid = wfSection.createEl("div", {
      cls: "paperforge-collection-kpi-grid",
    });
    const stages = [
      { value: totalPapers, label: t("dash_papers") },
      { value: hasPdf, label: t("dash_pdfs_ready") },
      { value: ocrDone, label: t("dash_ocr_done") },
      { value: deepRead, label: t("dash_deep_read_done") },
    ];
    for (const st of stages) {
      const card = kpiGrid.createEl("div", {
        cls: "paperforge-collection-kpi",
      });
      card.createEl("div", {
        cls: "paperforge-collection-kpi-value pf-tnum",
        text: String(st.value),
      });
      card.createEl("div", {
        cls: "paperforge-collection-kpi-label",
        text: st.label,
      });
    }

    if (ocrPending + ocrProcessing + ocrDone + ocrFailed > 0) {
      const ocrSection = view.createEl("div", {
        cls: "paperforge-ocr-section",
      });
      const ocrHeader = ocrSection.createEl("div", {
        cls: "paperforge-collection-ocr-header",
      });
      ocrHeader.createEl("div", {
        cls: "paperforge-section-label",
        text: t("dash_ocr_pipeline"),
      });
      const badgeCls =
        ocrProcessing > 0
          ? "is-running"
          : ocrPending > 0
            ? "is-pending"
            : "is-done";
      const badgeText =
        ocrProcessing > 0
          ? t("dash_ocr_status_processing") || "处理中"
          : ocrPending > 0
            ? t("dash_ocr_status_pending") || "待解析"
            : t("dash_ocr_status_idle") || "已就绪";
      ocrHeader.createEl("span", {
        cls: `pf-badge-outline ${badgeCls}`,
        text: badgeText,
      });

      const bar = ocrSection.createEl("div", { cls: "pf-sb-index-bar" });
      const totalOcr = ocrPending + ocrProcessing + ocrDone + ocrFailed;
      const barSegs = [
        { cls: "is-indexed", count: ocrDone },
        { cls: "is-indexing", count: ocrProcessing },
        { cls: "is-pdf", count: ocrPending },
        { cls: "is-repair", count: ocrFailed },
      ];
      for (const s of barSegs) {
        if (s.count > 0) {
          const segEl = bar.createEl("span", { cls: s.cls });
          segEl.style.width = `${((s.count / totalOcr) * 100).toFixed(1)}%`;
        }
      }

      const ocrCounts = ocrSection.createEl("div", {
        cls: "paperforge-collection-ocr-stats",
      });
      const ocrLabels = [
        {
          cls: "pending",
          value: ocrPending,
          label: t("ocr_ws_status_pending"),
        },
        {
          cls: "active",
          value: ocrProcessing,
          label: t("ocr_ws_status_processing"),
        },
        { cls: "done", value: ocrDone, label: t("ocr_ws_status_done") },
        {
          cls: "failed",
          value: ocrFailed,
          label: t("dash_status_attention"),
        },
      ];
      for (const l of ocrLabels) {
        const cnt = ocrCounts.createEl("div", {
          cls: `paperforge-collection-ocr-stat is-${l.cls}`,
        });
        cnt.createEl("div", {
          cls: "paperforge-collection-ocr-stat-value pf-tnum",
          text: l.value.toString(),
        });
        cnt.createEl("div", {
          cls: "paperforge-collection-ocr-stat-label",
          text: l.label,
        });
      }
    }
    const actionsRow = view.createEl("div", {
      cls: "paperforge-collection-actions",
    });
    const ocrActionBtn = actionsRow.createEl("button", {
      cls: "paperforge-contextual-btn primary",
    });
    const ocrIcon = ocrActionBtn.createEl("span", {
      cls: "paperforge-contextual-btn-icon",
    });
    setPfIcon(ocrIcon, "play", 13);
    ocrActionBtn.createEl("span", { text: t("dash_run_ocr") });
    ocrActionBtn.addEventListener("click", () => {
      const action = ACTIONS.find((a) => a.id === "paperforge-ocr");
      if (action) this._runAction(action, ocrActionBtn);
    });
    const syncBtn = actionsRow.createEl("button", {
      cls: "paperforge-contextual-btn",
    });
    const syncIcon = syncBtn.createEl("span", {
      cls: "paperforge-contextual-btn-icon",
    });
    setPfIcon(syncIcon, "refresh-cw", 13);
    syncBtn.createEl("span", { text: t("dash_sync_library") });
    syncBtn.addEventListener("click", () => {
      void this._runLibrarySync();
    });
  }

  /* ── Refresh current mode (called on index change, D-09, REFR-01) ── */
  async _refreshCurrentMode() {
    if (!this._currentMode || !this._contentEl) return;
    this._contentEl.empty();
    this._contentEl.addClass("switching");
    // Render-only: acquisition lives in _invalidateIndex/_loadDashboardData,
    // so each caller fetches exactly once and renders the fresh payload.
    this._currentPaperEntry = this._currentPaperKey
      ? this._findEntry(this._currentPaperKey)
      : null;
    this._renderModeHeader(this._currentMode);
    this._renderBackendBanner();
    try {
      switch (this._currentMode) {
        case "global":
          this._renderGlobalMode();
          break;
        case "paper":
          this._renderPaperMode();
          break;
        case "collection":
          this._renderCollectionMode();
          break;
        case "versions":
          this._renderVersionMode();
          break;
      }
    } finally {
      setTimeout(() => {
        if (this._contentEl) this._contentEl.removeClass("switching");
      }, 50);
    }
  }

  /* ── Switch to Version Mode ── */
  async _switchToVersionMode(paperKey: string) {
    // Version discovery/manifest interpretation is Python authority.
    const client = this._getClient();
    if (!client) {
      pfNotify(
        this._pf() ?? this.app,
        t("runtime_not_available") || "Environment unavailable"
      );
      return;
    }
    try {
      this._versionPapers = await client.versionsList();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this._setRecoveryError(
        t("version_error_read") || "无法读取版本列表",
        msg,
        [
          {
            label: t("dash_recovery_retry") || "重试",
            primary: true,
            run: () => void this._switchToVersionMode(paperKey),
          },
        ]
      );
      this._versionPapers = [];
      // F-7 deferred: version-list failures don't flip _backendUnavailable.
      // That's a false long-lived-error class #244 targeted.
    }
    this._versionFilter = "";
    this._currentMode = "versions";
    this._currentFilePath = null;
    this._techDetailsExpanded = false;
    if (!this._contentEl) return;
    this._contentEl.empty();
    this._contentEl.removeClass("switching");
    this._renderModeHeader("versions");
    this._renderBackendBanner();
    this._renderVersionMode();
  }

  /* ── Version Mode Render: File Recovery-style Panel ── */
  _renderVersionMode() {
    if (!this._contentEl) return;
    // Clear any previously rendered version panel so async callbacks never duplicate DOM.
    this._contentEl
      .querySelectorAll(".paperforge-version-panel")
      .forEach((existing) => existing.remove());
    const view = this._contentEl.createEl("div", {
      cls: "paperforge-version-panel paperforge-version-panel--narrow-stack",
    });
    const isZh = this._zh();

    const triggerLoadVersions = () => {
      if (this._versionsLoading) return;
      const client = this._getClient();
      if (!client) {
        this._versionsLoadError =
          t("error_versions_load_failed") || "Failed to load version history.";
        return;
      }
      this._versionsLoading = true;
      void client
        .versionsList()
        .then((papers) => {
          this._versionsLoading = false;
          this._versionPapers = papers;
          this._versionSearchIndex.clear();
          if (Array.isArray(papers)) {
            for (const p of papers) {
              this._versionSearchIndex.set(
                p,
                `${p.key} ${p.title}`.toLowerCase()
              );
            }
          }
          this._versionsLoadError = null;
          if (this._currentMode === "versions") this._renderVersionMode();
        })
        .catch((err: unknown) => {
          this._versionsLoading = false;
          this._versionsLoadError = formatHumanError(err);
          if (this._currentMode === "versions") this._renderVersionMode();
        });
    };

    // Re-scan if null (async — renders loading/error state and re-renders cleanly once resolved).
    if (!this._versionPapers && this._versionsLoadError === null) {
      triggerLoadVersions();
    }

    // F-7: load-failure strip (distinct from "no backups"). Shows error +
    // Retry. The global Setup banner stays away on a versions-only failure.
    if (this._versionsLoadError !== null && this._versionPapers === null) {
      const errorStrip = view.createEl("div", {
        cls: "paperforge-error-strip",
        attr: { role: "alert", "data-pf-testid": "versions-load-error" },
      });
      errorStrip.createEl("div", {
        cls: "paperforge-meta",
        text:
          this._versionsLoadError ||
          t("error_versions_load_failed") ||
          "Failed to load version history.",
      });
      const retryBtn = errorStrip.createEl("button", {
        cls: "pf-btn pf-btn-ghost",
        attr: { type: "button", "data-pf-testid": "versions-load-retry" },
        text: t("retry") || (isZh ? "重试" : "Retry"),
      });
      retryBtn.addEventListener("click", () => {
        this._versionsLoadError = null;
        triggerLoadVersions();
        if (this._currentMode === "versions") this._renderVersionMode();
      });
      return;
    }

    // ── Left Panel: Filter + Paper List ──
    const left = view.createEl("div", { cls: "paperforge-version-left" });
    const right = view.createEl("div", { cls: "paperforge-version-right" });

    // Filter input
    const filterInput = left.createEl("input", {
      cls: "paperforge-version-filter",
      attr: {
        type: "text",
        placeholder: t("version_filter_placeholder"),
        "aria-label": t("version_filter_placeholder"),
      },
    }) as HTMLInputElement;
    filterInput.value = this._versionFilter;

    // Paper list container
    const paperList = left.createEl("div", {
      cls: "paperforge-version-paper-list",
    });

    let pendingRestoreLabel: string | null = null;
    let restoringLabel: string | null = null;
    let selectedVersionRow: HTMLElement | null = null;
    let selectedVersionKey: string | null = null;
    let versionRenderedCount = 0;
    const VERSION_WINDOW_SIZE = 60;

    const getVersionSearchKey = (p: PaperVersionInfoDTO): string => {
      let cached = this._versionSearchIndex.get(p);
      if (cached === undefined) {
        cached = `${p.key} ${p.title}`.toLowerCase();
        this._versionSearchIndex.set(p, cached);
      }
      return cached;
    };

    const appendVersionSlice = (
      filtered: PaperVersionInfoDTO[],
      targetEl: HTMLElement
    ) => {
      const prevBtn = targetEl.querySelector(".pf-version-load-more");
      if (prevBtn) prevBtn.remove();
      const doc = targetEl.ownerDocument || document;
      const frag = doc.createDocumentFragment();
      const end = Math.min(
        filtered.length,
        versionRenderedCount + VERSION_WINDOW_SIZE
      );
      for (let i = versionRenderedCount; i < end; i += 1) {
        const paper = filtered[i];
        const row = doc.createElement("div");
        row.className =
          selectedVersionKey === paper.key
            ? "paperforge-version-paper-item selected"
            : "paperforge-version-paper-item";
        row.setAttribute("role", "button");
        row.setAttribute("tabindex", "0");
        row.setAttribute("data-version-key", paper.key);
        if (selectedVersionKey === paper.key) {
          selectedVersionRow = row;
        }
        const titleEl = doc.createElement("span");
        titleEl.className = "paperforge-version-paper-title";
        titleEl.textContent = paper.title;
        row.appendChild(titleEl);
        const versEl = doc.createElement("span");
        versEl.className = "paperforge-version-paper-versions pf-tnum";
        versEl.textContent = paper.versions.map((v) => v.label).join(" ");
        row.appendChild(versEl);
        const selectPaper = () => {
          if (selectedVersionRow && selectedVersionRow !== row) {
            selectedVersionRow.classList.remove("selected");
          }
          row.classList.add("selected");
          selectedVersionRow = row;
          selectedVersionKey = paper.key;
          pendingRestoreLabel = null;
          restoringLabel = null;
          renderTimeline(paper);
        };
        row.addEventListener("click", selectPaper);
        row.addEventListener("keydown", (ev: KeyboardEvent) => {
          if (ev.isComposing || ev.keyCode === 229) return;
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            selectPaper();
          }
        });
        frag.appendChild(row);
      }
      versionRenderedCount = end;
      if (versionRenderedCount < filtered.length) {
        const remaining = filtered.length - versionRenderedCount;
        const moreBtn = doc.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "pf-btn pf-btn-ghost pf-version-load-more";
        moreBtn.textContent = isZh
          ? `加载更多 (${remaining})`
          : `Load more (${remaining})`;
        moreBtn.addEventListener("click", () => {
          appendVersionSlice(filtered, targetEl);
        });
        frag.appendChild(moreBtn);
      }
      targetEl.appendChild(frag);
    };

    const renderPaperList = () => {
      paperList.empty();
      selectedVersionRow = null;
      versionRenderedCount = 0;
      const filter = this._versionFilter.trim().toLowerCase();
      const papers = this._versionPapers;
      const filtered: PaperVersionInfoDTO[] = [];
      if (papers) {
        if (!filter) {
          for (let i = 0; i < papers.length; i += 1) filtered.push(papers[i]);
        } else {
          for (let i = 0; i < papers.length; i += 1) {
            const p = papers[i];
            if (getVersionSearchKey(p).includes(filter)) filtered.push(p);
          }
        }
      }

      if (filtered.length === 0) {
        if (this._versionsLoading) {
          paperList.createEl("div", {
            cls: "paperforge-meta",
            text: isZh ? "正在加载版本历史…" : "Loading version history…",
          });
          return;
        }
        if (filter && (this._versionPapers?.length ?? 0) > 0) {
          const emptyWrap = paperList.createDiv({
            cls: "paperforge-meta pf-version-filter-empty",
            attr: { "data-pf-testid": "version-filter-empty" },
          });
          emptyWrap.createEl("div", {
            text: isZh
              ? "没有匹配当前筛选条件的文献"
              : "No papers match the current filter",
          });
          const resetBtn = emptyWrap.createEl("button", {
            cls: "pf-btn-link",
            text: isZh ? "重置筛选" : "Reset filter",
            attr: { type: "button", "data-pf-testid": "version-filter-reset" },
          });
          resetBtn.addEventListener("click", () => {
            this._versionFilter = "";
            filterInput.value = "";
            renderPaperList();
          });
          return;
        }
        paperList.createEl("div", {
          cls: "paperforge-meta",
          text: t("version_no_backups"),
        });
        return;
      }

      paperList.createEl("div", {
        cls: "paperforge-meta pf-tnum",
        text: t("version_papers_count").replace("{n}", String(filtered.length)),
      });

      appendVersionSlice(filtered, paperList);
    };

    // Filter on input
    filterInput.addEventListener("input", () => {
      this._versionFilter = filterInput.value;
      renderPaperList();
    });

    // ── Right Panel: Timeline ──
    const timelineArea = right.createEl("div", {
      cls: "paperforge-version-timeline-area",
    });

    const renderTimeline = (paper: PaperVersionInfoDTO) => {
      timelineArea.empty();
      const header = timelineArea.createEl("div", {
        cls: "paperforge-version-timeline-header",
      });
      header.createEl("span", { cls: "pf-title", text: paper.title });
      const restoreFeedback = this._versionRestoreFeedback.get(paper.key);
      if (restoreFeedback) {
        timelineArea.createEl("p", {
          cls: "pf-version-restore-status",
          text: restoreFeedback,
          attr: { role: "alert" },
        });
      }

      if (paper.versions.length === 0) {
        timelineArea.createEl("div", {
          cls: "paperforge-meta",
          text: t("version_no_backups"),
        });
        return;
      }

      // Version list as timeline
      const timeline = timelineArea.createEl("div", {
        cls: "paperforge-version-timeline",
      });

      for (const ver of paper.versions) {
        const isCurrent = ver.label === paper.current_label;
        const entry = timeline.createEl("div", {
          cls:
            "paperforge-version-entry" +
            (isCurrent ? " paperforge-version-current" : ""),
          attr: { "data-version-label": ver.label },
        });
        entry.createEl("div", { cls: "paperforge-version-dot" });
        const content = entry.createEl("div", {
          cls: "paperforge-version-content",
        });
        const labelRow = content.createEl("div", {
          cls: "paperforge-version-label-row",
        });
        labelRow.createEl("span", {
          cls: "paperforge-version-label",
          text: ver.label,
        });
        if (isCurrent) {
          labelRow.createEl("span", {
            cls: "paperforge-version-current-tag",
            attr: { "data-pf-testid": "version-current-badge" },
            text: t("version_current"),
          });
        }
        const dateStr = ver.created_at ? ver.created_at.slice(0, 10) : "";
        const sourceLabel = formatVersionSourceLabel(ver.source, isZh);
        content.createEl("div", {
          cls: "paperforge-meta pf-tnum",
          text: dateStr ? `${dateStr} \u2014 ${sourceLabel}` : sourceLabel,
        });
        const sizeStr = ver.fulltext_size
          ? ver.fulltext_size > 1024
            ? (ver.fulltext_size / 1024).toFixed(0) + "KB"
            : ver.fulltext_size + "B"
          : "";
        if (sizeStr) {
          content.createEl("div", {
            cls: "paperforge-meta pf-tnum",
            text: sizeStr,
          });
        }

        // Action buttons (isCurrent row hides Restore button — shows Current badge only)
        if (!isCurrent) {
          const actions = content.createEl("div", {
            cls: "paperforge-version-actions",
          });
          const restoreBtn = actions.createEl("button", {
            cls: "pf-btn-primary",
            attr: {
              type: "button",
              "data-pf-testid": "companion-version-restore-btn",
            },
            text: t("version_restore_btn"),
          }) as HTMLButtonElement;
          restoreBtn.disabled = restoringLabel !== null;
          restoreBtn.addEventListener("click", () => {
            if (restoringLabel !== null) return;
            pendingRestoreLabel = ver.label;
            renderTimeline(paper);
          });

          if (paper.versions.length > 1) {
            const compareBtn = actions.createEl("button", {
              cls: "pf-btn-secondary",
              attr: { type: "button" },
              text: t("version_compare_btn"),
            }) as HTMLButtonElement;
            compareBtn.disabled = restoringLabel !== null;
            compareBtn.addEventListener("click", () => {
              void renderComparison(paper, ver.label, paper.current_label);
            });
          }

          // Inline two-step confirmation bar (never overwrite on a single click)
          if (pendingRestoreLabel === ver.label) {
            const confirmBar = content.createEl("div", {
              cls: "pf-inline-confirm-bar",
              attr: {
                role: "alert",
                "data-pf-testid": "companion-version-restore-confirm-bar",
              },
            });
            confirmBar.createEl("span", {
              cls: "pf-inline-confirm-msg",
              text: isZh
                ? `确认将展示全文切换为 ${ver.label}？（仅影响展示层，不会修改原始解析结果；可随时重置为最新解析版本）`
                : `Switch displayed fulltext to ${ver.label}? (Display layer only — raw parsed data is untouched and you can reset to latest anytime.)`,
            });
            const cActions = confirmBar.createEl("div", {
              cls: "pf-inline-confirm-actions",
            });
            const cancelBtn = cActions.createEl("button", {
              cls: "pf-btn-secondary",
              attr: {
                type: "button",
                "data-pf-testid": "companion-version-restore-cancel",
              },
              text: isZh ? "取消" : "Cancel",
            }) as HTMLButtonElement;
            cancelBtn.disabled = restoringLabel !== null;
            cancelBtn.addEventListener("click", () => {
              if (restoringLabel !== null) return;
              pendingRestoreLabel = null;
              renderTimeline(paper);
            });
            const confirmBtn = cActions.createEl("button", {
              cls: "pf-btn-danger mod-warning",
              attr: {
                type: "button",
                "data-pf-testid": "companion-version-restore-confirm",
              },
              text:
                restoringLabel === ver.label
                  ? isZh
                    ? "恢复中…"
                    : "Restoring…"
                  : isZh
                    ? "确认恢复"
                    : "Confirm Restore",
            }) as HTMLButtonElement;
            confirmBtn.disabled = restoringLabel !== null;
            confirmBtn.addEventListener("click", () => {
              if (restoringLabel !== null) return;
              const client = this._getClient();
              if (!client) {
                pfNotify(
                  this._pf() ?? this.app,
                  t("runtime_not_available") || "Environment unavailable"
                );
                return;
              }
              restoringLabel = ver.label;
              renderTimeline(paper);
              void (async () => {
                try {
                  const result = await client.versionsRestore(
                    paper.key,
                    ver.label
                  );
                  paper.current_label = result.label;
                  pendingRestoreLabel = null;
                  restoringLabel = null;
                  if (result.provenance_persisted) {
                    this._versionRestoreFeedback.delete(paper.key);
                    if (timelineArea.isConnected) renderTimeline(paper);
                    pfNotify(
                      this._pf() ?? this.app,
                      t("version_restore_done").replace("{label}", ver.label)
                    );
                  } else {
                    const message = t("version_restore_partial").replace(
                      "{label}",
                      ver.label
                    );
                    this._versionRestoreFeedback.set(paper.key, message);
                    if (timelineArea.isConnected) {
                      renderTimeline(paper);
                    } else {
                      pfNotify(this._pf() ?? this.app, message, 6000);
                    }
                  }
                } catch (err: any) {
                  pendingRestoreLabel = null;
                  restoringLabel = null;
                  if (timelineArea.isConnected) renderTimeline(paper);
                  this._setRecoveryError(
                    t("dash_version_restore_failed"),
                    formatHumanError(err),
                    []
                  );
                }
              })();
            });
          }
        }
      }
    };

    // ── Comparison Area ──
    const compareArea = right.createEl("div", {
      cls: "paperforge-version-compare pf-is-hidden",
    });

    const renderComparison = async (
      paper: PaperVersionInfoDTO,
      vA: string,
      vB: string
    ) => {
      const client = this._getClient();
      if (!client) {
        pfNotify(
          this._pf() ?? this.app,
          t("runtime_not_available") || "Environment unavailable"
        );
        return;
      }
      let diffs: ReturnType<typeof diffFulltext> = [];
      try {
        // Python constructs the canonical artifact paths; the host only
        // reads them for presentation and diffs the two texts (pure).
        const pathsA = await client.versionsPaths(paper.key, vA);
        const pathsB = await client.versionsPaths(paper.key, vB);
        const [textA, textB] = await Promise.all([
          fs.promises.readFile(pathsA.source_path, "utf-8").catch(() => ""),
          fs.promises.readFile(pathsB.source_path, "utf-8").catch(() => ""),
        ]);
        diffs = diffFulltext(textA, textB);
      } catch (err: any) {
        this._setRecoveryError(
          t("dash_version_diff_failed"),
          formatHumanError(err),
          []
        );
        return;
      }
      compareArea.classList.remove("pf-is-hidden");
      compareArea.empty();
      const header = compareArea.createEl("div", {
        cls: "paperforge-version-compare-header",
      });
      header.createEl("span", {
        cls: "pf-title",
        text: t("version_compare_title")
          .replace("{vA}", vA)
          .replace("{vB}", vB),
      });
      header.createEl("span", {
        cls: "paperforge-meta",
        text: t("version_compare_paragraphs").replace(
          "{n}",
          String(diffs.length)
        ),
      });

      if (diffs.length === 0) {
        compareArea.createEl("div", {
          cls: "paperforge-meta",
          text: t("dash_no_changes"),
        });
        return;
      }

      const diffList = compareArea.createEl("div", {
        cls: "paperforge-version-diff-list",
      });
      for (const d of diffs) {
        const diffRow = diffList.createEl("div", {
          cls: "paperforge-version-diff-row",
        });
        const typeLabel =
          d.type === "added" ? "[+]" : d.type === "removed" ? "[-]" : "[~]";
        const headingLabel = d.heading || "paragraph " + (d.paragraphIndex + 1);
        diffRow.createEl("span", {
          cls: "paperforge-version-diff-label",
          text: typeLabel + " " + headingLabel,
        });
        if (d.oldText) {
          diffRow.createEl("pre", {
            cls: "paperforge-version-diff-old",
            text: d.oldText.slice(0, 200),
          });
        }
        if (d.newText) {
          diffRow.createEl("pre", {
            cls: "paperforge-version-diff-new",
            text: d.newText.slice(0, 200),
          });
        }
      }
    };

    // Per-version Restore actions live inline on each version entry above.
    // Initial render
    renderPaperList();
  }

  /* ── Search Section ── */

  private _getSession(): DeepSearchSessionStore {
    const pfPlugin = (
      this.app as unknown as
        | {
            plugins?: {
              plugins?: Record<
                string,
                { deepSearchSession?: DeepSearchSessionStore }
              >;
            };
          }
        | undefined
    )?.plugins?.plugins?.["paperforge"];
    if (pfPlugin?.deepSearchSession instanceof DeepSearchSessionStore) {
      return pfPlugin.deepSearchSession;
    }
    return this._localDeepSearchSession;
  }

  private _syncToSession(): void {
    const s = this._getSession();
    s.state.query = this._searchQuery;
    s.state.requestInput = this._searchRequestInput;
    s.state.mode = this._searchMode === "@" ? "evidence" : "papers";
    s.state.pinnedDeep = this._searchModePinnedDeep;
    s.state.filter = this._searchEvidenceFilter;
    s.state.scopePaperOnly = this._searchScopePaperOnly;
    s.state.scopePaperKey = this._searchScopedPaperKey;
    s.state.results = this._searchResults;
    s.state.hasMore = this._searchHasMore;
    if (this._searchResultsEl) {
      s.state.scrollTop = this._searchResultsEl.scrollTop;
    }
  }

  private _restoreFromSession(): void {
    const s = this._getSession().state;
    if (!this._searchQuery && s.query) this._searchQuery = s.query;
    if (!this._searchRequestInput && s.requestInput) {
      this._searchRequestInput = s.requestInput;
    }
    if (this._searchResults === null && s.results !== null) {
      this._searchMode = s.mode === "evidence" ? "@" : "M";
      this._searchModePinnedDeep = s.pinnedDeep;
      this._searchDeep = s.mode === "evidence" || s.pinnedDeep;
      this._searchEvidenceFilter = s.filter;
      this._searchScopePaperOnly = s.scopePaperOnly;
      this._searchScopedPaperKey = s.scopePaperKey;
      this._searchResults = s.results;
      this._searchHasMore = s.hasMore;
      this._searchState = s.results.length > 0 ? "results" : "empty";
    }
  }

  renderSearchSection(view: HTMLElement) {
    this._restoreFromSession();
    this._searchContainer = view.createEl("div", {
      cls: "paperforge-search-section",
    });
    const header = this._searchContainer.createEl("div", {
      cls: "paperforge-search-header",
    });
    header.createEl("span", {
      cls: "pf-label",
      text: t("dash_search"),
    });

    const initDeep =
      this._searchModePinnedDeep ||
      this._searchQuery.trim().startsWith("@") ||
      this._searchMode === "@";

    const segGroup = this._searchContainer.createDiv({
      cls: "pf-search-mode-segmented",
      attr: { role: "tablist" },
    });
    const papersBtn = segGroup.createEl("button", {
      cls: `pf-search-seg-btn${!initDeep ? " is-active" : ""}`,
      text: t("search_tab_papers"),
      attr: {
        type: "button",
        role: "tab",
        "data-pf-testid": "dash-search-mode-papers",
        "aria-selected": !initDeep ? "true" : "false",
      },
    }) as HTMLButtonElement;
    const modeBadge = segGroup.createEl("button", {
      cls: `pf-search-seg-btn${initDeep ? " is-active deep" : ""}`,
      text: t("search_tab_evidence"),
      attr: {
        type: "button",
        role: "tab",
        "data-pf-testid": "dash-search-mode-toggle",
        "aria-selected": initDeep ? "true" : "false",
      },
    }) as HTMLButtonElement;
    this._searchModePapersEl = papersBtn;
    this._searchModeBadgeEl = modeBadge;

    const inputRow = this._searchContainer.createEl("div", {
      cls: "paperforge-search-input-row",
    });
    const modeIndicator = inputRow.createSpan({
      cls: initDeep ? "paperforge-search-mode deep" : "paperforge-search-mode",
      text: initDeep ? "@" : "M",
      attr: { "aria-hidden": "true" },
    });
    this._searchModeIndicatorEl = modeIndicator;
    const applyModeUi = (nextDeep: boolean, focusInput = false) => {
      this._searchModePinnedDeep = nextDeep;
      this._searchMode = nextDeep ? "@" : "M";
      this._searchDeep = nextDeep;
      modeIndicator.setText(nextDeep ? "@" : "M");
      modeIndicator.toggleClass("deep", nextDeep);
      papersBtn.toggleClass("is-active", !nextDeep);
      papersBtn.setAttribute("aria-selected", !nextDeep ? "true" : "false");
      modeBadge.toggleClass("is-active", nextDeep);
      modeBadge.toggleClass("deep", nextDeep);
      modeBadge.setAttribute("aria-selected", nextDeep ? "true" : "false");
      if (this._searchInput) {
        if (!nextDeep && this._searchInput.value.trim().startsWith("@")) {
          const stripped = this._searchInput.value.replace(/^\s*@\s*/, "");
          this._searchInput.value = stripped;
          this._searchQuery = stripped;
        }
        this._searchInput.placeholder = nextDeep
          ? t("search_placeholder_evidence")
          : t("search_placeholder_papers");
        if (focusInput) this._searchInput.focus();
      }
      this._syncToSession();
      this._syncSearchEnterHint();
      if (nextDeep) this._maybeWarmupLocalEmbed();
      if (focusInput && (this._searchInput?.value || "").trim()) {
        void this.executeSearch(nextDeep);
      }
    };
    papersBtn.addEventListener("click", () => applyModeUi(false, true));
    modeBadge.addEventListener("click", () => applyModeUi(true, true));

    this._searchInput = inputRow.createEl("input", {
      cls: "paperforge-search-input",
      attr: {
        type: "text",
        placeholder: initDeep
          ? t("search_placeholder_evidence")
          : t("search_placeholder_papers"),
      },
    }) as HTMLInputElement;
    this._searchInput.value = this._searchQuery;
    this._searchEnterHintEl = this._searchContainer.createEl("div", {
      cls: "paperforge-search-enter-hint pf-is-hidden",
      text: t("retrieval_deep_enter_hint"),
      attr: { "data-pf-testid": "dash-search-enter-hint" },
    });
    this._searchResultsHeadingEl = this._searchContainer.createEl("h3", {
      cls: "paperforge-search-results-heading is-empty",
      text: t("record_papers"),
    });
    this._searchResultsEl = this._searchContainer.createEl("div", {
      cls: "paperforge-search-results",
    });
    this._searchResultsEl.addEventListener(
      "scroll",
      () => {
        if (this._searchResultsEl) {
          this._getSession().state.scrollTop = this._searchResultsEl.scrollTop;
        }
      },
      { passive: true }
    );
    const records = this._searchContainer.createEl("section", {
      cls: "paperforge-record-search is-idle",
    });
    this._recordSearchEl = records;
    records.createEl("h3", { text: t("record_records") });
    const historyLabel = records.createEl("label");
    const history = historyLabel.createEl("input", {
      attr: { type: "checkbox", "aria-label": t("record_history") },
    });
    historyLabel.createEl("span", { text: t("record_history") });
    history.checked = this._recordHistory;
    history.onchange = () => {
      this._recordHistory = history.checked;
      void this.executeSearch();
    };
    this._recordResultsEl = records.createEl("div", {
      cls: "paperforge-record-results",
      attr: { "aria-live": "polite" },
    });

    // Update placeholder from i18n on init
    this._searchInput.placeholder = initDeep
      ? t("search_placeholder_evidence")
      : t("search_placeholder_papers");

    // #356: focus-scoped Ctrl+Enter. The input node is re-created on every
    // re-render, so first detach the PREVIOUS binding (listeners + any push
    // tied to the stale node — its blur cannot be relied on), then bind
    // the new input. Exactly one push per focus lifetime; never stacked.
    this._bindCtrlEnterInput(this._searchInput);
    this._searchInput.addEventListener("focus", () => {
      const val = (this._searchInput?.value || "").trim();
      if (
        this._searchMode === "@" ||
        this._searchModePinnedDeep ||
        val.startsWith("@")
      ) {
        this._maybeWarmupLocalEmbed();
      }
    });
    const handleSearchInput = (isComposing = false) => {
      if (this._searchComposing || isComposing) {
        clearTimeout(this._searchTimer);
        return;
      }
      this._searchQuery = this._searchInput?.value ?? "";
      const val = (this._searchInput?.value || "").trim();
      const isDeep = this._searchModePinnedDeep || val.startsWith("@");
      if (isDeep) {
        this._searchMode = "@";
        modeIndicator.setText("@");
        modeIndicator.addClass("deep");
        papersBtn.removeClass("is-active");
        papersBtn.setAttribute("aria-selected", "false");
        modeBadge.addClass("is-active");
        modeBadge.addClass("deep");
        modeBadge.setAttribute("aria-selected", "true");
        if (this._searchInput)
          this._searchInput.placeholder = t("search_placeholder_evidence");
      } else {
        this._searchMode = "M";
        modeIndicator.setText("M");
        modeIndicator.removeClass("deep");
        papersBtn.addClass("is-active");
        papersBtn.setAttribute("aria-selected", "true");
        modeBadge.removeClass("is-active");
        modeBadge.removeClass("deep");
        modeBadge.setAttribute("aria-selected", "false");
        if (this._searchInput)
          this._searchInput.placeholder = t("search_placeholder_papers");
      }
      this._syncToSession();
      // Cancel pending debounce
      clearTimeout(this._searchTimer);
      // Reset results & show idle when input cleared
      if (!val) {
        this._abortInFlightSearch();
        this._searchGeneration++;
        this._recordResultsEl?.empty();
        this._searchState = "idle";
        this._searchResults = null;
        this._searchActiveIndex = -1;
        this._syncToSession();
        this._renderSearchState();
        return;
      }
      // Debounced metadata search only when not in Deep Search mode
      if (!isDeep) {
        this._searchTimer = setTimeout(() => {
          this.executeSearch();
        }, 220);
      }
      this._syncSearchEnterHint();
    };
    this._searchInput.addEventListener("compositionstart", () => {
      this._searchComposing = true;
      clearTimeout(this._searchTimer);
    });
    this._searchInput.addEventListener("compositionend", () => {
      this._searchComposing = false;
      handleSearchInput(false);
    });
    this._searchInput.addEventListener("input", (ev: Event) => {
      const ie = ev as InputEvent;
      handleSearchInput(Boolean(ie?.isComposing));
    });

    // Keyboard: Enter triggers search, Escape clears, arrows navigate, Ctrl+Enter forces CLI
    this._searchInput.addEventListener("keydown", (e: KeyboardEvent) => {
      if (this._searchComposing || e.isComposing || e.keyCode === 229) {
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        const hadQuery = Boolean((this._searchInput?.value || "").trim());
        if (!hadQuery && this._searchOpen && !this._searchPinned) {
          this._setSearchOpen(false);
          return;
        }
        if (this._searchInput) {
          this._searchInput.value = "";
          this._searchQuery = "";
          this._searchInput.blur();
        }
        this._abortInFlightSearch();
        this._searchGeneration++;
        this._recordResultsEl?.empty();
        this._searchState = "idle";
        this._searchResults = null;
        this._searchActiveIndex = -1;
        this._searchRequestInput = "";
        this._syncToSession();
        this._renderSearchState();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const cards = this._searchResultsEl?.querySelectorAll(
          ".paperforge-search-result-card"
        );
        const max = cards?.length ?? 0;
        if (this._searchState !== "results" || max === 0) return;
        e.preventDefault();
        if (e.key === "ArrowDown") {
          this._searchActiveIndex = Math.min(
            this._searchActiveIndex + 1,
            max - 1
          );
        } else {
          this._searchActiveIndex = Math.max(this._searchActiveIndex - 1, -1);
        }
        // Update aria-selected on visible result cards
        if (cards) {
          cards.forEach((c, i) => {
            if (i === this._searchActiveIndex) {
              c.setAttribute("aria-selected", "true");
              c.classList.add("active");
            } else {
              c.setAttribute("aria-selected", "false");
              c.classList.remove("active");
            }
          });
        }
        return;
      }
      if (e.key === "Enter" && e.ctrlKey) {
        // #356 cutover: the focus-scoped Scope is the ONLY Ctrl+Enter
        // owner. The keymap routes the chord to the scope callback while
        // the input is focused (the input listener never fires there);
        // with no push active the chord is not ours — ignore it here so a
        // single keypress can never execute twice. Plain Enter below
        // explicitly excludes Ctrl.
        return;
      }
      if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (this._searchState === "results" && this._searchActiveIndex >= 0) {
          const cards = this._searchResultsEl?.querySelectorAll(
            ".paperforge-search-result-card"
          );
          const selectedCard = cards?.[this._searchActiveIndex] as
            | HTMLElement
            | undefined;
          if (selectedCard) {
            selectedCard.click();
            return;
          }
        }
        if (this._searchTimer) {
          clearTimeout(this._searchTimer);
          this._searchTimer = undefined;
        }
        this.executeSearch();
      }
    });
    const searchInput = this._searchInput;
    if (
      searchInput &&
      this._searchResults !== null &&
      this._searchState !== "idle"
    ) {
      searchInput.value = this._searchQuery;
      this._renderSearchState();
      if (this._searchResultsEl) {
        this._searchResultsEl.scrollTop = this._getSession().state.scrollTop;
      }
    } else if (searchInput && this._searchQuery.trim()) {
      searchInput.value = this._searchQuery;
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      if (this._searchTimer) {
        clearTimeout(this._searchTimer);
        this._searchTimer = undefined;
      }
      const replayForceDeep =
        this._searchDeep &&
        this._searchRequestInput === this._searchQuery.trim() &&
        !this._searchQuery.trim().startsWith("@");
      void this.executeSearch(replayForceDeep);
    }
  }

  /**
   * #356: one focus-scoped Ctrl+Enter chord. The Scope is created once per
   * view with the default parent scope (so every unrelated Obsidian
   * shortcut keeps passing through) and registers ONLY ["Ctrl"]+Enter —
   * the documented contract is ctrlKey. The callback owns the chord: it
   * clears the debounce timer and runs one one-shot forced-deep request.
   * No sticky mode, no token, no dedupe table — one owner, one request.
   */
  _onCtrlEnterScope(): void {
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = undefined;
    }
    void this.executeSearch(true);
  }

  _pushCtrlEnterScope(): void {
    const keymap = this.app.keymap;
    if (!keymap) return;
    if (!this._ctrlEnterScope) {
      this._ctrlEnterScope = new Scope(this.app.scope);
      this._ctrlEnterScope.register(["Ctrl"], "Enter", () => {
        // Claim the chord so the global editor binding does not ALSO
        // open a link for the same keypress.
        this._onCtrlEnterScope();
        return false;
      });
    }
    if (this._ctrlEnterActive) return;
    keymap.pushScope(this._ctrlEnterScope);
    this._ctrlEnterActive = true;
  }

  _releaseCtrlEnterScope(): void {
    if (!this._ctrlEnterActive || !this._ctrlEnterScope) {
      this._ctrlEnterActive = false;
      return;
    }
    this.app.keymap?.popScope(this._ctrlEnterScope);
    this._ctrlEnterActive = false;
  }

  /**
   * Bind a search input node: detach the previous node's focus/blur
   * listeners and release any push tied to it FIRST, then bind and record
   * the new node. Handlers are stable per-view fields so
   * removeEventListener always matches.
   */
  _bindCtrlEnterInput(input: HTMLInputElement): void {
    if (this._ctrlEnterBoundInput) {
      this._ctrlEnterBoundInput.removeEventListener(
        "focus",
        this._onCtrlEnterFocus
      );
      this._ctrlEnterBoundInput.removeEventListener(
        "blur",
        this._onCtrlEnterBlur
      );
    }
    this._releaseCtrlEnterScope();
    this._ctrlEnterBoundInput = input;
    input.addEventListener("focus", this._onCtrlEnterFocus);
    input.addEventListener("blur", this._onCtrlEnterBlur);
  }

  _unbindCtrlEnterInput(): void {
    if (this._ctrlEnterBoundInput) {
      this._ctrlEnterBoundInput.removeEventListener(
        "focus",
        this._onCtrlEnterFocus
      );
      this._ctrlEnterBoundInput.removeEventListener(
        "blur",
        this._onCtrlEnterBlur
      );
      this._ctrlEnterBoundInput = null;
    }
    this._releaseCtrlEnterScope();
  }

  _onCtrlEnterFocus = (): void => {
    this._pushCtrlEnterScope();
  };

  _onCtrlEnterBlur = (): void => {
    this._releaseCtrlEnterScope();
  };

  _syncSearchEnterHint(): void {
    if (!this._searchEnterHintEl) return;
    const rawVal = (this._searchInput?.value || this._searchQuery || "").trim();
    const isDeepMode = this._searchMode === "@" || rawVal.startsWith("@");
    const show =
      isDeepMode && rawVal.length > 0 && this._searchState === "idle";
    this._searchEnterHintEl.classList.toggle("pf-is-hidden", !show);
  }

  _renderSearchState() {
    if (!this._searchResultsEl) return;
    this._searchResultsEl.empty();
    this._searchResultsEl.removeAttribute("role");
    this._searchResultsEl.removeAttribute("aria-live");
    // Re-enable input on any state change and keep M / @ mode indicator consistent
    if (this._searchInput) this._searchInput.disabled = false;
    const rawVal = (this._searchInput?.value || this._searchQuery || "").trim();
    const syncDeep =
      this._searchDeep || this._searchMode === "@" || rawVal.startsWith("@");
    if (this._searchModeIndicatorEl) {
      this._searchModeIndicatorEl.setText(syncDeep ? "@" : "M");
      this._searchModeIndicatorEl.toggleClass("deep", syncDeep);
    }
    if (this._searchModePapersEl) {
      this._searchModePapersEl.toggleClass("is-active", !syncDeep);
      this._searchModePapersEl.setAttribute(
        "aria-selected",
        !syncDeep ? "true" : "false"
      );
    }
    if (this._searchModeBadgeEl) {
      this._searchModeBadgeEl.toggleClass("is-active", syncDeep);
      this._searchModeBadgeEl.toggleClass("deep", syncDeep);
      this._searchModeBadgeEl.setAttribute(
        "aria-selected",
        syncDeep ? "true" : "false"
      );
    }
    this._syncSearchEnterHint();
    this._syncSearchOrbBadge();
    const state = this._searchState;
    if (this._searchResultsHeadingEl) {
      this._searchResultsHeadingEl.toggleClass("is-empty", state === "idle");
    }

    switch (state) {
      case "idle": {
        // Show placeholder hint in the input's placeholder — already set by input handler
        // Keep results area empty
        break;
      }
      case "searching": {
        const isDeep = this._searchDeep;
        const loadingEl = this._searchResultsEl.createEl("div", {
          cls: `paperforge-search-loading${this._searchSlowCold ? " is-slow" : ""}`,
          attr: { "data-pf-testid": "dash-search-loading" },
        });
        if (isDeep) {
          const head = loadingEl.createDiv({ cls: "pf-search-loading-header" });
          head.createSpan({
            cls: "pf-search-spinner",
            attr: { "aria-hidden": "true" },
          });
          head.createEl("div", {
            cls: "pf-search-loading-title",
            text: this._searchSlowCold
              ? t("retrieval_searching_deep_cold")
              : t("retrieval_searching_deep"),
            attr: { "data-pf-testid": "dash-search-loading-title" },
          });
          loadingEl.createEl("div", {
            cls: "pf-search-loading-hint",
            text: t("retrieval_searching_deep_hint"),
          });
          for (let i = 0; i < 2; i++) {
            const sk = loadingEl.createEl("div", {
              cls: "pf-search-skeleton-card",
            });
            sk.createEl("div", { cls: "pf-search-skeleton-line is-short" });
            sk.createEl("div", { cls: "pf-search-skeleton-line" });
          }
        } else {
          loadingEl.setText(t("retrieval_searching_metadata"));
        }
        this._searchResultsEl.setAttr("aria-live", "polite");
        break;
      }
      case "results": {
        this._searchResultsEl.setAttr("role", "listbox");
        this._searchResultsEl.setAttr("aria-live", "polite");
        if (this._searchResults) {
          this._renderSearchResultsList(this._searchResults, this._searchDeep);
        }
        break;
      }
      case "empty": {
        if (this._searchDeep && this._currentPaperKey) {
          const header = this._searchResultsEl.createEl("div", {
            cls: "paperforge-search-results-header",
          });
          header.createEl("span", {
            text: t("retrieval_results_count")
              .replace("{n}", "0")
              .replace("{s}", "s"),
          });
          const headerRight = header.createDiv({ cls: "pf-ev-header-right" });
          const scopeGroup = headerRight.createDiv({
            cls: "pf-ev-scope-toggle",
          });
          const allBtn = scopeGroup.createEl("button", {
            cls: `pf-ev-scope-btn${!this._searchScopePaperOnly ? " is-active" : ""}`,
            text: t("ev_scope_library"),
            attr: { type: "button", "data-pf-testid": "ev-scope-all" },
          });
          const paperBtn = scopeGroup.createEl("button", {
            cls: `pf-ev-scope-btn${this._searchScopePaperOnly ? " is-active" : ""}`,
            text: t("ev_scope_paper"),
            attr: { type: "button", "data-pf-testid": "ev-scope-paper" },
          });
          allBtn.addEventListener("click", () => {
            this._searchScopePaperOnly = false;
            void this.executeSearch(true);
          });
          paperBtn.addEventListener("click", () => {
            this._searchScopePaperOnly = true;
            void this.executeSearch(true);
          });
        }
        const emptyEl = this._searchResultsEl.createEl("div", {
          cls: "paperforge-search-empty",
        });
        emptyEl.setAttr("role", "alert");
        emptyEl.createEl("div", {
          text: t(
            this._searchDeep ? "retrieval_empty_deep" : "retrieval_empty"
          ),
        });
        emptyEl.createEl("div", {
          cls: "paperforge-search-empty-tips",
          text: t(
            this._searchDeep
              ? "retrieval_empty_tips_deep"
              : "retrieval_empty_tips"
          ),
        });
        if (this._searchDeep) {
          this._renderCoverageNotice(this._searchResultsEl);
        }
        break;
      }
      case "runtime-unsupported": {
        const warn = this._searchResultsEl.createEl("div", {
          cls: "paperforge-search-state-card",
          attr: {
            role: "alert",
            "data-pf-testid": "dash-search-runtime-unsupported",
          },
        });
        warn.addClass("error-soft");
        warn.createEl("div", {
          cls: "paperforge-search-state-title",
          text: t("retrieval_runtime_unsupported"),
        });
        warn.createEl("div", {
          cls: "paperforge-search-state-desc",
          text: t("retrieval_runtime_unsupported_desc").replace(
            "{version}",
            this._searchRetrievalMeta?.runtimeVersion || "?"
          ),
        });
        const actions = warn.createEl("div", {
          cls: "paperforge-search-state-actions",
        });
        const settingsBtn = actions.createEl("button", {
          cls: "pf-btn-primary",
          text: t("retrieval_open_runtime_settings"),
        });
        settingsBtn.addEventListener("click", () => {
          this._openModuleDetail("installation");
        });
        const retryBtn = actions.createEl("button", {
          cls: "pf-btn-secondary",
          text: t("retrieval_retry"),
        });
        retryBtn.addEventListener("click", () => {
          void this.executeSearch(true);
        });
        break;
      }
      case "degraded-empty": {
        const warn = this._searchResultsEl.createEl("div", {
          cls: "paperforge-search-state-card",
          attr: {
            role: "alert",
            "data-pf-testid": "dash-search-degraded-empty",
          },
        });
        warn.addClass("warning-soft");
        warn.createEl("div", {
          cls: "paperforge-search-state-title",
          text: t("retrieval_degraded_empty"),
        });
        warn.createEl("div", {
          cls: "paperforge-search-state-desc",
          text: t("retrieval_degraded_empty_desc").replace(
            "{reason}",
            this._searchRetrievalMeta?.degradedReason || "unknown"
          ),
        });
        const actions = warn.createEl("div", {
          cls: "paperforge-search-state-actions",
        });
        const retryBtn = actions.createEl("button", {
          cls: "pf-btn-primary",
          text: t("retrieval_retry"),
        });
        retryBtn.addEventListener("click", () => {
          void this.executeSearch(true);
        });
        const settingsBtn = actions.createEl("button", {
          cls: "pf-btn-secondary",
          text: t("retrieval_open_vector_settings"),
        });
        settingsBtn.addEventListener("click", () => {
          this._openMemoryDetail();
        });
        break;
      }
      case "vectors-not-built": {
        const warn = this._searchResultsEl.createEl("div", {
          cls: "paperforge-search-state-card",
          attr: { role: "alert" },
        });
        warn.addClass("warning-soft");
        warn.createEl("div", {
          cls: "paperforge-search-state-title",
          text: t("retrieval_vectors_not_built"),
        });
        warn.createEl("div", {
          cls: "paperforge-search-state-desc",
          text: t("retrieval_vectors_not_built_desc"),
        });
        const btn = warn.createEl("button", {
          cls: "pf-btn-link",
          text: t("retrieval_open_vector_settings"),
        });
        btn.addEventListener("click", () => {
          this._openMemoryDetail();
        });
        // Focus management: focus the action button
        setTimeout(() => {
          if (
            !this._searchInput ||
            this._searchInput.ownerDocument?.activeElement !== this._searchInput
          ) {
            btn.focus();
          }
        }, 100);
        break;
      }
      case "missing-memory-index": {
        const warn = this._searchResultsEl.createEl("div", {
          cls: "paperforge-search-state-card",
          attr: { role: "alert" },
        });
        warn.addClass("warning-soft");
        warn.createEl("div", {
          cls: "paperforge-search-state-title",
          text: t("retrieval_memory_index_missing"),
        });
        warn.createEl("div", {
          cls: "paperforge-search-state-desc",
          text: t("retrieval_memory_index_missing_desc"),
        });
        const btn = warn.createEl("button", {
          cls: "pf-btn-link",
          text: t("retrieval_open_memory_settings"),
        });
        btn.addEventListener("click", () => {
          this._openMemoryDetail();
        });
        setTimeout(() => {
          if (
            !this._searchInput ||
            this._searchInput.ownerDocument?.activeElement !== this._searchInput
          ) {
            btn.focus();
          }
        }, 100);
        break;
      }
      case "backend-unavailable": {
        const err = this._searchResultsEl.createEl("div", {
          cls: "paperforge-search-state-card",
          attr: { role: "alert" },
        });
        err.addClass("error-soft");
        err.createEl("div", {
          cls: "paperforge-search-state-title",
          text: t("retrieval_backend_unavailable"),
        });
        err.createEl("div", {
          cls: "paperforge-search-state-desc",
          text: t("retrieval_backend_unavailable_desc"),
        });
        const actions = err.createEl("div", {
          cls: "paperforge-search-state-actions",
        });
        const doctorBtn = actions.createEl("button", {
          cls: "pf-btn-primary",
          text: t("retrieval_run_doctor"),
        });
        doctorBtn.addEventListener("click", () => {
          void this._getClient()
            ?.doctor()
            .then((r) => {
              const ok = (r as { ok?: boolean })?.ok !== false;
              pfNotify(
                this._pf() ?? this.app,
                ok
                  ? t("dash_doctor_ok") || "Doctor complete"
                  : t("dash_doctor_issues") || "Doctor reported issues",
                6000
              );
            })
            .catch((err: Error) => {
              this._setRecoveryError(
                t("dash_doctor_issues") || "环境检查失败",
                err.message,
                [
                  {
                    label: t("dash_recovery_retry") || "重试",
                    primary: true,
                    run: () => doctorBtn.click(),
                  },
                ]
              );
            });
        });
        const retryBtn = actions.createEl("button", {
          cls: "pf-btn-secondary",
          text: t("retrieval_retry"),
        });
        retryBtn.addEventListener("click", () => {
          // Replay the failed request's captured mode (e.g. a one-shot
          // Ctrl+Enter deep retry), never the mutable input mode.
          this.executeSearch(this._searchDeep);
        });
        // Focus: primary action
        setTimeout(() => {
          if (
            !this._searchInput ||
            this._searchInput.ownerDocument?.activeElement !== this._searchInput
          ) {
            doctorBtn.focus();
          }
        }, 100);
        break;
      }
      case "timeout": {
        const err = this._searchResultsEl.createEl("div", {
          cls: "paperforge-search-state-card",
          attr: { role: "alert" },
        });
        err.addClass("warning-soft");
        err.createEl("div", {
          cls: "paperforge-search-state-title",
          text: t("retrieval_timeout_title"),
        });
        err.createEl("div", {
          cls: "paperforge-search-state-desc",
          text: t("retrieval_timeout_desc"),
        });
        const retryBtn = err.createEl("button", {
          cls: "pf-btn-primary",
          text: t("retrieval_retry"),
        });
        retryBtn.addEventListener("click", () => {
          this.executeSearch(this._searchDeep);
        });
        // Focus: retry button
        setTimeout(() => {
          if (
            !this._searchInput ||
            this._searchInput.ownerDocument?.activeElement !== this._searchInput
          ) {
            retryBtn.focus();
          }
        }, 100);
        break;
      }
      case "model-changed": {
        const warn = this._searchResultsEl.createEl("div", {
          cls: "paperforge-search-state-card",
          attr: { role: "alert" },
        });
        warn.addClass("warning-soft");
        warn.createEl("div", {
          cls: "paperforge-search-state-title",
          text: t("retrieval_model_changed"),
        });
        warn.createEl("div", {
          cls: "paperforge-search-state-desc",
          text: t("retrieval_model_changed_desc"),
        });
        const rebuildBtn = warn.createEl("button", {
          cls: "pf-btn-primary",
          text: t("retrieval_rebuild_vectors"),
        });
        rebuildBtn.addEventListener("click", () => {
          this._openMemoryDetail();
        });
        // Focus: rebuild button
        setTimeout(() => {
          if (
            !this._searchInput ||
            this._searchInput.ownerDocument?.activeElement !== this._searchInput
          ) {
            rebuildBtn.focus();
          }
        }, 100);
        break;
      }
      default: {
        // Fallback: show internal error for unknown states
        const err = this._searchResultsEl.createEl("div", {
          cls: "paperforge-search-state-card",
          text: t("retrieval_internal_error"),
          attr: { role: "alert" },
        });
        err.addClass("error-soft");
        setTimeout(() => {
          if (this._searchInput) this._searchInput.focus();
        }, 100);
        break;
      }
    }
  }
  /**
   * Recovery navigation for search cards (#356): reach the real Memory
   * module detail through the Plugin-owned entrypoint. Never dispatches an
   * action, never starts a build/embedding — navigation only.
   */
  _openModuleDetail(module: string): void {
    const plugin = this._pf();
    const open =
      plugin !== null &&
      typeof plugin === "object" &&
      "openModuleSettings" in plugin
        ? plugin.openModuleSettings
        : undefined;
    if (typeof open === "function") {
      open.call(plugin, module);
      return;
    }
    pfNotify(
      this._pf() ?? this.app,
      t("retrieval_navigation_unavailable"),
      6000
    );
  }

  _openMemoryDetail(): void {
    this._openModuleDetail("memory");
  }

  async executeSearch(forceDeep = false) {
    if (!this._searchInput || !this._searchResultsEl) return;
    this._searchQuery = this._searchInput.value;
    const raw = this._searchQuery.trim();
    if (!raw) return;
    const prevReq = this._searchRequestInput;
    this._searchRequestInput = raw;
    if (prevReq !== raw) {
      this._searchEvidenceFilter = "all";
    }

    // Request mode is captured once: forced deep (Ctrl+Enter, one-shot, never
    // sticky), the normalized `@` input-mode prefix, or the raw `@` prefix.
    // _searchMode is mutable badge state and is never re-read at render time.
    const isDeep = forceDeep || this._searchMode === "@" || raw.startsWith("@");
    const query = isDeep ? raw.replace(/^@\s*/, "").trim() : raw;
    if (!query) return;
    this._abortInFlightSearch();
    const generation = ++this._searchGeneration;
    const abortCtrl = new AbortController();
    this._searchAbortController = abortCtrl;
    this._searchDeep = isDeep;
    this._searchHasMore = false;
    this._searchLoadingMore = false;
    this._searchLoadMoreError = null;

    // Set searching state immediately; escalate to animated cold-start hint after 250ms
    this._searchState = "searching";
    this._searchResults = null;
    this._searchRetrievalMeta = null;
    this._searchActiveIndex = -1;
    this._renderSearchState();
    if (isDeep) {
      this._searchSlowTimer = setTimeout(() => {
        if (generation !== this._searchGeneration || abortCtrl.signal.aborted)
          return;
        this._searchSlowCold = true;
        if (this._searchState === "searching") {
          this._renderSearchState();
        }
      }, 250);
    }

    const client = this._getClient();
    if (!client) {
      this._searchState = "backend-unavailable";
      this._recordResultsEl?.setText(t("record_failed"));
      this._renderSearchState();
      return;
    }
    const records = this._recordResultsEl;
    const recordSearch = records
      ? (async () => {
          records.setText(t("record_searching"));
          try {
            const result = await client.readingRecords(
              query,
              this._recordHistory
            );
            if (
              generation !== this._searchGeneration ||
              abortCtrl.signal.aborted
            ) {
              return;
            }
            records.empty();
            if (!result.matches.length)
              records.createEl("p", { text: t("record_no_matches") });
            for (const record of result.matches) {
              const card = records.createEl("article", {
                cls: "paperforge-record-result",
                attr: { "data-paper-id": record.paper_id },
              });
              const paper = this._cachedItems?.find(
                (item) => item.zotero_key === record.paper_id
              );
              const paperLabel =
                (paper &&
                  typeof paper.title === "string" &&
                  paper.title.trim()) ||
                t("ev_untitled");
              card.createEl("p", {
                text: `${paperLabel} — ${t("record_" + record.record_status)}`,
              });
              card.createEl("blockquote", { text: record.excerpt });
              card.createEl("p", { text: record.usage });
              card.createEl("p", {
                text: t("record_" + record.provenance.status),
              });
              const open = card.createEl("button", {
                text: t("record_view"),
                attr: { type: "button" },
              });
              open.onclick = () =>
                new ResearchRecordModal(
                  this.app,
                  client,
                  record,
                  (key) => {
                    const matched = this._cachedItems?.find(
                      (item) => item.zotero_key === key
                    );
                    const target =
                      matched?.main_note_path || matched?.note_path;
                    if (target) void this._openSearchResult(target, false);
                    else pfNotify(this._pf() ?? this.app, t("record_failed"));
                  },
                  () => {
                    void this.executeSearch();
                  }
                ).open();
            }
          } catch (error) {
            if (
              generation !== this._searchGeneration ||
              abortCtrl.signal.aborted
            ) {
              return;
            }
            records.setText(
              `${t("record_failed")}: ${formatHumanError(error)}`
            );
            records.setAttribute("role", "alert");
          }
        })()
      : Promise.resolve();

    try {
      const scopedPaper =
        isDeep && this._searchScopePaperOnly && this._currentPaperKey
          ? this._currentPaperKey
          : undefined;
      this._searchScopedPaperKey = scopedPaper ?? null;
      const results = isDeep
        ? await client.retrieve(query, {
            deep: false,
            signal: abortCtrl.signal,
            ...(scopedPaper ? { paper: scopedPaper } : {}),
            ...(this._searchEvidenceFilter !== "all"
              ? { evidenceType: this._searchEvidenceFilter }
              : {}),
          })
        : await client.search(query);
      if (generation !== this._searchGeneration || abortCtrl.signal.aborted)
        return;
      if (this._searchSlowTimer) {
        clearTimeout(this._searchSlowTimer);
        this._searchSlowTimer = null;
      }
      this._searchSlowCold = false;
      const metaSource = client as unknown as {
        getLastRetrievalMeta?: () => RetrievalMetaDto | null;
      };
      const retrievalMeta =
        typeof metaSource.getLastRetrievalMeta === "function"
          ? metaSource.getLastRetrievalMeta()
          : null;
      this._searchRetrievalMeta = retrievalMeta;
      this._searchResults = results;
      this._searchHasMore = isDeep && results.length >= 5;
      const rtVer = String(retrievalMeta?.runtimeVersion ?? "").trim();
      const isExplicitLegacyUnsupported =
        Boolean(rtVer) &&
        rtVer !== "rust-native" &&
        rtVer !== "native-embed" &&
        retrievalMeta?.crosslingualRetrieval === false &&
        !retrievalMeta?.degraded;
      if (isDeep && results.length === 0 && isExplicitLegacyUnsupported) {
        this._searchState = "runtime-unsupported";
      } else if (
        isDeep &&
        results.length === 0 &&
        retrievalMeta?.degraded &&
        retrievalMeta.degradedReason
      ) {
        this._searchState = "degraded-empty";
      } else {
        this._searchState = results.length > 0 ? "results" : "empty";
      }
      this._syncToSession();
      this._renderSearchState();
    } catch (err: unknown) {
      if (
        generation !== this._searchGeneration ||
        abortCtrl.signal.aborted ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        return;
      }
      if (this._searchSlowTimer) {
        clearTimeout(this._searchSlowTimer);
        this._searchSlowTimer = null;
      }
      this._searchSlowCold = false;
      // Machine-code-first mapping: the structured rejection carries
      // `code` + PFResult `data` (narrowed, never message/stdout text).
      // Missing Memory DB (PATH_NOT_FOUND) is not missing vectors, and a
      // deep-retrieve PATH_NOT_FOUND is a different authority state than a
      // metadata-search one: only the metadata path gets the missing-memory
      // recovery card.
      const code = rejectionCode(err);
      const rawData: unknown = rejectionData(err);
      const vectorState: unknown =
        rawData !== null &&
        typeof rawData === "object" &&
        "vector_state" in rawData
          ? rawData.vector_state
          : undefined;
      if (
        code === "PRECONDITION_FAILED" &&
        (vectorState === "not_built" || vectorState === "stale")
      ) {
        this._searchState = "vectors-not-built";
      } else if (code === "PATH_NOT_FOUND" && !isDeep) {
        // Expected unbuilt Memory index for metadata search: the rejection
        // already reached the trace ring with its machine code; the new
        // card explains recovery, no extra Console error here.
        this._searchState = "missing-memory-index";
      } else if (code === "PATH_NOT_FOUND") {
        this._searchState = "backend-unavailable";
      } else {
        const msg: unknown = err instanceof Error ? err.message : err;
        const classification = classifyError(
          String(code ?? (typeof msg === "string" ? msg : "unknown"))
        );
        this._searchState = this._mapErrorToSearchState(classification.type);
      }
      this._renderSearchState();
    } finally {
      await recordSearch;
    }
  }

  /** Map classifyError types to _searchState values */
  _mapErrorToSearchState(errorType: string): string {
    switch (errorType) {
      case "vectors_not_built":
        return "vectors-not-built";
      case "vectors_corrupted":
        return "vectors-not-built";
      case "backend_unavailable":
        return "backend-unavailable";
      case "model_changed":
        return "model-changed";
      case "timeout":
        return "timeout";
      case "no_python":
      case "python_missing":
      case "import_failed":
      case "version_mismatch":
        return "backend-unavailable";
      default:
        return "backend-unavailable";
    }
  }

  async loadMoreSearchResults(): Promise<void> {
    if (!this._searchDeep || this._searchLoadingMore || !this._searchResults) {
      return;
    }
    const client = this._getClient();
    if (!client) return;
    const raw = (
      this._searchRequestInput ||
      this._searchQuery ||
      this._searchInput?.value ||
      ""
    ).trim();
    const query = raw.replace(/^@\s*/, "").trim();
    if (!query) return;

    this._searchLoadMoreAbortController?.abort();
    const loadAbort = new AbortController();
    this._searchLoadMoreAbortController = loadAbort;

    const generation = this._searchGeneration;
    this._searchLoadingMore = true;
    this._searchLoadMoreError = null;
    this._renderSearchState();

    try {
      const scopedPaper = this._searchScopePaperOnly
        ? this._searchScopedPaperKey || this._currentPaperKey || undefined
        : undefined;
      const nextBatch = await client.retrieve(query, {
        deep: false,
        limit: 10,
        offset: this._searchResults.length,
        signal: loadAbort.signal,
        ...(scopedPaper ? { paper: scopedPaper } : {}),
        ...(this._searchEvidenceFilter !== "all"
          ? { evidenceType: this._searchEvidenceFilter }
          : {}),
      });
      if (generation !== this._searchGeneration || loadAbort.signal.aborted) {
        return;
      }
      const seen = new Set(
        this._searchResults.map((item) => {
          if (!item || typeof item !== "object") return "";
          const rec = item as Record<string, unknown>;
          return String(
            rec["unit_id"] ||
              rec["id"] ||
              `${rec["zotero_key"] || rec["paper_id"] || rec["doc_id"] || ""}:${rec["text"] || ""}`
          );
        })
      );
      for (const hit of nextBatch) {
        if (!hit || typeof hit !== "object") continue;
        const rec = hit as Record<string, unknown>;
        const dedupKey = String(
          rec["unit_id"] ||
            rec["id"] ||
            `${rec["zotero_key"] || rec["paper_id"] || rec["doc_id"] || ""}:${rec["text"] || ""}`
        );
        if (dedupKey && seen.has(dedupKey)) continue;
        if (dedupKey) seen.add(dedupKey);
        this._searchResults.push(hit);
      }
      this._searchHasMore = nextBatch.length >= 10;
      this._searchLoadMoreError = null;
    } catch (err: unknown) {
      if (
        generation !== this._searchGeneration ||
        loadAbort.signal.aborted ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        return;
      }
      // Keep already-loaded hits intact and expose an honest Retry button
      this._searchHasMore = true;
      this._searchLoadMoreError = formatHumanError(err);
    } finally {
      if (this._searchLoadMoreAbortController === loadAbort) {
        this._searchLoadMoreAbortController = null;
      }
      if (generation === this._searchGeneration) {
        this._searchLoadingMore = false;
        this._renderSearchState();
      }
    }
  }

  private _resolveEvidenceNotePath(hit: NormalizedEvidenceHit): string | null {
    let resolvedPath = hit.mainNotePath || hit.notePath;
    if (!resolvedPath && hit.paperKey) {
      const cachedIndex = this._getCachedIndex();
      const entry = cachedIndex.find(
        (item: unknown) =>
          item !== null &&
          typeof item === "object" &&
          "zotero_key" in item &&
          (item as Record<string, unknown>).zotero_key === hit.paperKey
      );
      if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        resolvedPath =
          typeof e["main_note_path"] === "string" && e["main_note_path"]
            ? e["main_note_path"]
            : typeof e["note_path"] === "string" && e["note_path"]
              ? e["note_path"]
              : null;
      }
    }
    return resolvedPath;
  }

  _renderCoverageNotice(host: HTMLElement) {
    if (this._searchScopePaperOnly) return;
    const cov = this._searchRetrievalMeta?.coverage;
    if (!cov || cov.complete || cov.unindexedPapers <= 0) return;
    const notice = host.createDiv({
      cls: "paperforge-search-state-card pf-ev-coverage-notice",
      attr: {
        role: "status",
        "data-pf-testid": "dash-search-coverage-notice",
      },
    });
    notice.createSpan({
      text: t("retrieval_coverage_partial")
        .replace("{indexed}", String(cov.ocrIndexedPapers))
        .replace("{total}", String(cov.totalPapers))
        .replace("{unindexed}", String(cov.unindexedPapers)),
    });
  }

  _renderSearchResultsList(results: unknown[], isDeep: boolean) {
    if (!this._searchResultsEl) return;
    if (this._searchResultsHeadingEl) {
      this._searchResultsHeadingEl.removeClass("is-empty");
    }

    if (isDeep) {
      const pfPlugin = this._pf();
      const activeQuery = (
        this._searchRequestInput ||
        this._searchQuery ||
        this._searchInput?.value ||
        ""
      ).trim();

      this._renderCoverageNotice(this._searchResultsEl);
      if (this._searchRetrievalMeta?.degraded && results.length > 0) {
        const isZh = this._zh();
        const notice = this._searchResultsEl.createDiv({
          cls: "paperforge-search-state-card warning-soft pf-ev-fallback-notice",
          attr: {
            role: "status",
            "data-pf-testid": "dash-search-fts-fallback",
          },
        });
        notice.createSpan({
          text: isZh
            ? "关键词检索（未启用语义）— 结果来自全文关键词匹配"
            : "Keyword search (semantic off) — results from full-text keyword matching",
        });
        const settingsLink = notice.createEl("button", {
          cls: "pf-btn-link",
          text: t("retrieval_open_vector_settings"),
          attr: { type: "button" },
        });
        settingsLink.addEventListener("click", () => {
          this._openMemoryDetail();
        });
      }

      const session = this._getSession();
      if (session.collected.size > 0) {
        const basketBar = this._searchResultsEl.createDiv({
          cls: "pf-ev-basket-bar",
          attr: { "data-pf-testid": "ev-basket-bar" },
        });
        basketBar.createSpan({
          cls: "pf-ev-basket-summary",
          text: t("ev_basket_summary").replace(
            "{n}",
            String(session.collected.size)
          ),
        });
        const basketActions = basketBar.createDiv({
          cls: "pf-ev-basket-actions",
        });
        const compareBtn = basketActions.createEl("button", {
          cls: `pf-ev-action-btn${session.state.compareExpanded ? " is-active" : ""}`,
          text: session.state.compareExpanded
            ? t("ev_basket_hide_compare")
            : t("ev_basket_compare"),
          attr: { type: "button", "data-pf-testid": "ev-basket-compare" },
        });
        compareBtn.addEventListener("click", () => {
          session.state.compareExpanded = !session.state.compareExpanded;
          this._renderSearchState();
        });
        const copyMdBtn = basketActions.createEl("button", {
          cls: "pf-ev-action-btn",
          text: t("ev_basket_copy_md"),
          attr: { type: "button", "data-pf-testid": "ev-basket-copy-md" },
        });
        copyMdBtn.addEventListener("click", () => {
          const md = formatCollectedComparisonMarkdown(
            session.getCollectedList(),
            (hit) => this._resolveEvidenceNotePath(hit),
            this._zh() ? "zh" : "en"
          );
          void copyEvidenceClipboard(md).then((ok) => {
            if (ok) {
              pfNotify(this._pf() ?? this.app, t("ev_basket_copied"), 2500);
            } else {
              pfNotify(
                this._pf() ?? this.app,
                t("dash_clipboard_failed") ||
                  (this._zh()
                    ? "无法复制到剪贴板"
                    : "Could not copy to clipboard"),
                4000
              );
            }
          });
        });
        const clearBtn = basketActions.createEl("button", {
          cls: "pf-ev-action-btn",
          text: t("ev_basket_clear"),
          attr: { type: "button", "data-pf-testid": "ev-basket-clear" },
        });
        clearBtn.addEventListener("click", () => {
          session.clearCollected();
          this._renderSearchState();
        });

        if (session.state.compareExpanded) {
          const drawer = this._searchResultsEl.createDiv({
            cls: "pf-ev-compare-drawer",
            attr: { "data-pf-testid": "ev-compare-drawer" },
          });
          const grid = drawer.createDiv({ cls: "pf-ev-compare-grid" });
          for (const hit of session.getCollectedList()) {
            const card = grid.createDiv({
              cls: "pf-ev-compare-card",
              attr: { "data-pf-testid": "ev-compare-card" },
            });
            const head = card.createDiv({ cls: "pf-ev-compare-head" });
            const loc = [
              hit.firstAuthor,
              hit.year,
              hit.objectLabel || hit.sectionBreadcrumb,
              hit.page !== null ? `p.${hit.page}` : "",
            ]
              .filter(Boolean)
              .join(" · ");
            head.createSpan({
              cls: "pf-ev-compare-paper",
              text: loc || hit.paperKey,
            });
            const rmLabel = this._zh() ? "移除" : "Remove";
            const rmBtn = head.createEl("button", {
              cls: "pf-ev-compare-rm",
              text: "×",
              attr: { type: "button", title: rmLabel, "aria-label": rmLabel },
            });
            rmBtn.addEventListener("click", () => {
              session.removeCollected(evidenceCollectKey(hit));
              this._renderSearchState();
            });
            card.createDiv({
              cls: "pf-ev-compare-title",
              text: hit.title,
            });
            card.createDiv({
              cls: "pf-ev-compare-excerpt",
              text:
                hit.matchedSnippet ||
                (hit.excerpt.length > 220
                  ? `${hit.excerpt.slice(0, 217)}...`
                  : hit.excerpt),
            });
            const cardActs = card.createDiv({ cls: "pf-ev-compare-actions" });
            const jumpBtn = cardActs.createEl("button", {
              cls: "pf-ev-action-btn",
              text:
                hit.page !== null
                  ? t("ev_action_jump_pdf")
                  : t("ev_action_note"),
              attr: { type: "button" },
            });
            jumpBtn.addEventListener("click", () => {
              const resolvedPath = this._resolveEvidenceNotePath(hit);
              if (
                hit.page !== null &&
                hit.paperKey &&
                typeof pfPlugin?.openPaperPdf === "function"
              ) {
                void pfPlugin.openPaperPdf(hit.paperKey, {
                  page: hit.page,
                  focusRects: getExactFocusRects(hit),
                  focusLabel:
                    hit.objectLabel || hit.sectionBreadcrumb || `p.${hit.page}`,
                });
              } else {
                void this._openSearchResultByKey(
                  resolvedPath,
                  hit.paperKey,
                  false
                );
              }
            });
          }
        }
      }

      renderEvidenceList(this._searchResultsEl, {
        results,
        query: activeQuery,
        activeIndex: this._searchActiveIndex,
        filter: this._searchEvidenceFilter,
        alwaysShowFilter: true,
        scopePaperKey: this._currentPaperKey || null,
        scopePaperOnly: this._searchScopePaperOnly,
        hasMore: this._searchHasMore,
        loadingMore: this._searchLoadingMore,
        loadMoreError: this._searchLoadMoreError,
        collectedUnitIds: session.getCollectedIds(),
        resolveNotePath: (hit) => this._resolveEvidenceNotePath(hit),
        onJumpToPdf: (hit, resolvedPath) => {
          if (hit.paperKey && typeof pfPlugin?.openPaperPdf === "function") {
            const focusLabel =
              hit.objectLabel ||
              hit.sectionBreadcrumb ||
              (hit.page !== null ? `p.${hit.page}` : undefined);
            void pfPlugin.openPaperPdf(hit.paperKey, {
              page: hit.page ?? undefined,
              focusRects: getExactFocusRects(hit),
              focusLabel,
            });
            return;
          }
          void this._openSearchResultByKey(resolvedPath, hit.paperKey, false);
        },
        onOpenNote: (hit, resolvedPath, mod) => {
          void this._openSearchResultByKey(resolvedPath, hit.paperKey, mod);
        },
        onOpenSplit:
          typeof pfPlugin?.openPaperSplitReading === "function"
            ? (hit, resolvedPath) => {
                const focusLabel =
                  hit.objectLabel ||
                  hit.sectionBreadcrumb ||
                  (hit.page !== null ? `p.${hit.page}` : undefined);
                void pfPlugin.openPaperSplitReading(
                  hit.paperKey,
                  resolvedPath || undefined,
                  hit.page !== null
                    ? {
                        page: hit.page,
                        focusRects: getExactFocusRects(hit),
                        focusLabel,
                      }
                    : undefined
                );
              }
            : undefined,
        onExploreRelated: (hit) => {
          void this._openRelatedPapersForKey(hit.paperKey);
        },
        onCopyCitation: (hit, resolvedPath) => {
          const cite = formatEvidenceCitation(hit, resolvedPath);
          void copyEvidenceClipboard(cite).then((ok) => {
            if (ok) {
              pfNotify(this._pf() ?? this.app, t("ev_citation_copied"), 2500);
            } else {
              pfNotify(
                this._pf() ?? this.app,
                t("dash_clipboard_failed") ||
                  (this._zh()
                    ? "无法复制到剪贴板"
                    : "Could not copy to clipboard"),
                4000
              );
            }
          });
        },
        onToggleCollect: (hit) => {
          session.toggleCollect(hit, activeQuery);
          this._renderSearchState();
        },
        onFilterChange: (nextFilter) => {
          if (this._searchEvidenceFilter === nextFilter) return;
          this._searchEvidenceFilter = nextFilter;
          this._searchActiveIndex = -1;
          this._syncToSession();
          if ((this._searchInput?.value || this._searchQuery || "").trim()) {
            void this.executeSearch(true);
          } else {
            this._renderSearchState();
          }
        },
        onScopeChange: (paperOnly) => {
          if (this._searchScopePaperOnly === paperOnly) return;
          this._searchScopePaperOnly = paperOnly;
          if ((this._searchInput?.value || "").trim()) {
            void this.executeSearch(true);
          } else {
            this._renderSearchState();
          }
        },
        onLoadMore: () => {
          void this.loadMoreSearchResults();
        },
        onHoverBind: (card, resolvedPath) => {
          bindObsidianHoverPreview(this.app, card, "paperforge", resolvedPath);
        },
        onContextMenu: (ev, hit, resolvedPath) => {
          if (!hit.paperKey) return;
          openUnifiedPaperContextMenu(ev, {
            key: hit.paperKey,
            title: hit.title,
            notePath: resolvedPath,
            hasPdf: hit.hasPdf,
            onOpenNote: () =>
              void this._openSearchResultByKey(
                resolvedPath,
                hit.paperKey,
                false
              ),
            onOpenPdf: () =>
              void pfPlugin?.openPaperPdf?.(
                hit.paperKey,
                hit.page !== null
                  ? {
                      page: hit.page,
                      focusRects: getExactFocusRects(hit),
                    }
                  : undefined
              ),
            onOpenSplit:
              typeof pfPlugin?.openPaperSplitReading === "function"
                ? () =>
                    void pfPlugin.openPaperSplitReading(
                      hit.paperKey,
                      resolvedPath || undefined
                    )
                : undefined,
            onRunOcr:
              typeof pfPlugin?.requestOcrRun === "function"
                ? () =>
                    void pfPlugin.requestOcrRun({
                      kind: "papers",
                      keys: [hit.paperKey],
                    })
                : undefined,
          });
        },
      });
      return;
    }

    // Container already has role="listbox" set by _renderSearchState
    // Add aria-live polite for live updates
    this._searchResultsEl.setAttr("aria-live", "polite");

    if (results.length === 0) {
      this._searchResultsEl.createEl("div", {
        cls: "paperforge-search-empty",
        text: t("dash_no_results"),
      });
      return;
    }

    const header = this._searchResultsEl.createEl("div", {
      cls: "paperforge-search-results-header",
    });
    const countSpan = header.createEl("span", {
      text: t("retrieval_results_count")
        .replace("{n}", String(results.length))
        .replace("{s}", results.length !== 1 ? "s" : ""),
    });
    countSpan.setAttr("aria-live", "polite");
    header.createEl("span", {
      cls: "paperforge-search-mode",
      text: isDeep ? "@" : "M",
    });

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r || typeof r !== "object") continue;
      const rec = r as Record<string, unknown>;
      const isActive = i === this._searchActiveIndex;
      const card = this._searchResultsEl.createEl("div", {
        cls: "paperforge-search-result-card",
        attr: {
          role: "option",
          tabindex: "0",
          "aria-selected": isActive ? "true" : "false",
          "aria-posinset": String(i + 1),
          "aria-setsize": String(results.length),
        },
      });
      if (isActive) card.addClass("active");

      // Title
      const zoteroKey =
        typeof rec["zotero_key"] === "string" ? rec["zotero_key"] : "";
      const titleText =
        typeof rec["title"] === "string" && rec["title"]
          ? rec["title"]
          : typeof rec["file_name"] === "string" && rec["file_name"]
            ? rec["file_name"]
            : zoteroKey || t("ev_untitled");
      card.createEl("div", {
        cls: "paperforge-search-result-title",
        text: titleText,
      });

      // Note path resolution: main_note_path → note_path → zotero_key lookup in cached index
      const mainNotePath =
        typeof rec["main_note_path"] === "string" && rec["main_note_path"]
          ? rec["main_note_path"]
          : null;
      const notePath =
        typeof rec["note_path"] === "string" && rec["note_path"]
          ? rec["note_path"]
          : null;
      let resolvedPath: string | null = mainNotePath || notePath;

      // Fallback: look up zotero_key in cached index for main_note_path / note_path
      if (!resolvedPath && zoteroKey) {
        const cachedIndex = this._getCachedIndex();
        const entry = cachedIndex.find(
          (item: unknown) =>
            item !== null &&
            typeof item === "object" &&
            "zotero_key" in item &&
            (item as Record<string, unknown>).zotero_key === zoteroKey
        );
        if (entry && typeof entry === "object") {
          const e = entry as Record<string, unknown>;
          resolvedPath =
            typeof e["main_note_path"] === "string" && e["main_note_path"]
              ? e["main_note_path"]
              : typeof e["note_path"] === "string" && e["note_path"]
                ? e["note_path"]
                : null;
        }
      }

      const openResult = (event: MouseEvent | KeyboardEvent) => {
        const mod =
          event instanceof MouseEvent
            ? Boolean(event.ctrlKey || event.metaKey)
            : Boolean(event.ctrlKey || event.metaKey);
        void this._openSearchResultByKey(resolvedPath, zoteroKey, mod);
      };
      card.addEventListener("click", openResult);
      card.addEventListener("auxclick", (ev: MouseEvent) => {
        if (ev.button !== 1) return;
        ev.preventDefault();
        void this._openSearchResultByKey(resolvedPath, zoteroKey, true);
      });
      bindObsidianHoverPreview(this.app, card, "paperforge", resolvedPath);
      if (zoteroKey) {
        card.addEventListener("contextmenu", (ev: MouseEvent) => {
          const pfPlugin = this._pf();
          openUnifiedPaperContextMenu(ev, {
            key: zoteroKey,
            title: titleText,
            notePath: resolvedPath,
            hasPdf: rec["has_pdf"] === true,
            onOpenNote: () =>
              void this._openSearchResultByKey(resolvedPath, zoteroKey, false),
            onOpenPdf: () => void pfPlugin?.openPaperPdf?.(zoteroKey),
            onOpenSplit:
              typeof pfPlugin?.openPaperSplitReading === "function"
                ? () =>
                    void pfPlugin.openPaperSplitReading(
                      zoteroKey,
                      resolvedPath || undefined
                    )
                : undefined,
            onRunOcr:
              typeof pfPlugin?.requestOcrRun === "function"
                ? () =>
                    void pfPlugin.requestOcrRun({
                      kind: "papers",
                      keys: [zoteroKey],
                    })
                : undefined,
          });
        });
      }

      // Enter key on card opens the note
      card.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          e.preventDefault();
          openResult(e);
        }
      });

      // Meta row
      const meta = card.createEl("div", {
        cls: "paperforge-search-result-meta",
      });

      if (typeof rec["first_author"] === "string" && rec["first_author"]) {
        meta.createEl("span", {
          cls: "paperforge-search-result-author",
          text: rec["first_author"],
        });
      }
      if (typeof rec["journal"] === "string" && rec["journal"]) {
        meta.createEl("span", {
          cls: "paperforge-search-result-journal",
          text: rec["journal"],
        });
      }
      if (isDeep) {
        const sectionOrObject =
          (typeof rec["object_label"] === "string" && rec["object_label"]) ||
          (typeof rec["heading"] === "string" && rec["heading"]) ||
          "";
        if (sectionOrObject) {
          const prettyLabel = sectionOrObject
            .replace(/^figure_0*(\d+)$/i, "Fig. $1")
            .replace(/^table_0*(\d+)$/i, "Table $1")
            .replace(/^equation_0*(\d+)$/i, "Eq. $1");
          meta.createEl("span", {
            cls: "paperforge-search-result-section pf-tnum",
            text: prettyLabel,
          });
        }
      }
      if (typeof rec["year"] === "string" || typeof rec["year"] === "number") {
        meta.createEl("span", {
          cls: "paperforge-search-result-year pf-tnum",
          text: String(rec["year"]),
        });
      }
      if (rec["score"] !== undefined) {
        const rel = formatNormalizedRelevance(rec["score"], this._zh());
        if (rel) {
          const pill = meta.createEl("span", {
            cls: `paperforge-search-result-score pf-relevance-pill is-${rel.tier} pf-tnum`,
            attr: {
              "data-pf-testid": "search-relevance-pill",
              "data-relevance-pct": String(rel.pct),
              title: rel.rawTitle,
            },
          });
          const dots = pill.createEl("span", {
            cls: "pf-relevance-dots",
            attr: { "aria-hidden": "true" },
          });
          const filledDots =
            rel.tier === "high" ? 3 : rel.tier === "medium" ? 2 : 1;
          for (let d = 0; d < 3; d++) {
            dots.createEl("span", {
              cls: `pf-relevance-dot${d < filledDots ? " is-filled" : ""}`,
            });
          }
          pill.createEl("span", {
            cls: "pf-relevance-pct",
            text: rel.label,
          });
        }
      }

      // Domain tag
      if (typeof rec["domain"] === "string" && rec["domain"]) {
        card.createEl("span", {
          cls: "paperforge-search-result-tag",
          text: rec["domain"],
        });
      }

      // Matched text / abstract / snippet with query highlighting
      const snippetRaw =
        (typeof rec["snippet"] === "string" && rec["snippet"]) ||
        (isDeep && typeof rec["text"] === "string" && rec["text"]) ||
        (typeof rec["abstract"] === "string" && rec["abstract"]) ||
        "";
      if (snippetRaw) {
        const truncated =
          snippetRaw.length > 260
            ? snippetRaw.slice(0, 260) + "..."
            : snippetRaw;
        const snipEl = card.createEl("div", {
          cls: isDeep
            ? "paperforge-search-result-source"
            : "paperforge-search-result-abstract",
        });
        const cleanQuery = (
          this._searchRequestInput ||
          this._searchQuery ||
          this._searchInput?.value ||
          ""
        )
          .replace(/^@\s*/, "")
          .trim();
        const terms = cleanQuery
          .split(/\s+/)
          .map((w) => w.trim())
          .filter((w) => w.length >= 2)
          .slice(0, 5);
        if (terms.length > 0) {
          const esc = terms.map((w) =>
            w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          );
          const re = new RegExp(`(${esc.join("|")})`, "gi");
          const parts = truncated.split(re);
          parts.forEach((part, idx) => {
            if (!part) return;
            if (idx % 2 === 1) {
              snipEl.createEl("mark", { cls: "pf-search-hl", text: part });
            } else {
              const doc = snipEl.ownerDocument || document;
              snipEl.appendChild(doc.createTextNode(part));
            }
          });
        } else {
          snipEl.textContent = truncated;
        }
      }
    }
  }

  /* ── Library Sync (Ticket 06 corrective A): every manual sync CTA routes
     through the shared client — sync must never re-enter _runAction/spawn ── */
  private _librarySyncRunning = false;

  private async _runLibrarySync(): Promise<void> {
    if (this._librarySyncRunning) return;
    const client = this._getClient();
    if (!client) {
      this._setRecoveryError(
        t("dash_backend_unavailable") || "PaperForge Core 不可用",
        t("backend_missing_body") || "",
        []
      );
      return;
    }
    const vp = (this.app.vault.adapter as unknown as { basePath?: string })
      .basePath;
    this._librarySyncRunning = true;
    this._renderGlobalActivityStrip();
    this._showMessage(t("activity_syncing") || "Syncing library...", "running");
    let exitOk = false;
    try {
      const result = await client.sync();
      exitOk = result?.ok !== false;
      if (exitOk) {
        this._clearRecoveryError();
        this._showMessage(t("dash_sync_complete") || "Sync complete", "ok");
        pfNotify(
          this._pf() ?? this.app,
          t("dash_sync_complete") || "Sync complete"
        );
        // Corrective (final P1-A): JSON-mode sync attaches the next_action
        // intents and NEVER executes them. Dashboard must consume the SAME
        // sync-result consumer as Settings so automatic-local follow-ups
        // still run (consent-required work stays pending in the read model).
        void orchestrateFromSync(JSON.stringify(result), {
          runAction: (req) => client.runAction(req),
          silentPending: true,
        });
      } else {
        const failTitle = t("dash_sync_failed") || "Sync failed";
        this._showMessage(failTitle, "error");
        this._setRecoveryError(failTitle, t("dash_cli_unreachable") || "", [
          {
            label: t("dash_recovery_retry") || "重试",
            primary: true,
            run: () => void this._runLibrarySync(),
          },
        ]);
      }
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      const failTitle = t("dash_sync_failed") || "Sync failed";
      this._showMessage(detail, "error");
      this._setRecoveryError(failTitle, detail, [
        {
          label: t("dash_recovery_retry") || "重试",
          primary: true,
          run: () => void this._runLibrarySync(),
        },
      ]);
    } finally {
      this._librarySyncRunning = false;
      this._renderGlobalActivityStrip();
      // Committed mutation → refresh the read model and re-check orphans
      // through the shared client (same behavior as the legacy sync path).
      this._cachedStats = null;
      const pfPlugin = this._pf();
      if (exitOk) {
        await pfPlugin?.refreshBaseSnapshot?.([]).catch(() => undefined);
        pfPlugin?._emitStateChanged?.();
      }
      try {
        await this._loadDashboardData(false);
        await this._refreshCurrentMode();
      } catch {
        // Ownership: the typed dashboard read already recorded its
        // terminal — the message bar/Notice surface stays, no View echo.
      }
      if (exitOk) {
        checkOrphanState(
          this.app,
          ((this.app as any).plugins.plugins as any)["paperforge"],
          (this.app.vault.adapter as any).basePath as string
        );
      }
    }
  }

  /* ── Run Action ── */
  /** Ticket 07 step 5: the dashboard tool dispatcher routes through the
   * shared PaperForgeClient — no second argv assembly, no second
   * child-process owner. Tools: doctor (diagnostic read), repair
   * (authority mutation). sync owns its own envelope UX; OCR routes
   * through the plugin's canonical requestOcrRun; redo is internal-only
   * (#99) and never dispatches. */
  async _runAction(a: any, card: HTMLElement) {
    if (a.disabled) {
      pfNotify(
        this._pf() ?? this.app,
        a.disabledMsg || t("main_action_unavailable"),
        6000
      );
      return;
    }
    if (a.id === "paperforge-ocr") {
      const plugin = (this.app as any).plugins?.plugins?.paperforge;
      if (typeof plugin?.requestOcrRun === "function") {
        const scope =
          this._currentMode === "paper"
            ? {
                kind: "papers",
                keys: this._currentPaperKey ? [this._currentPaperKey] : [],
              }
            : this._currentMode === "collection"
              ? {
                  kind: "papers",
                  keys: this._filterByDomain(this._currentDomain ?? "").map(
                    (item: { zotero_key: string }) => item.zotero_key
                  ),
                }
              : { kind: "all" };
        plugin.requestOcrRun(scope);
        return;
      }
    }
    if (card.classList.contains("running")) {
      return;
    }
    card.addClass("running");
    this._showMessage(
      t("dash_ocr_status_processing") || "Processing...",
      "running"
    );
    const settle = (msg: string, cls: string) => {
      this._showMessage(msg, cls);
      card.removeClass("running");
      if (this._contentEl) this._contentEl.removeClass("switching");
    };
    try {
      if (a.id === "paperforge-sync") {
        card.removeClass("running");
        await this._runLibrarySync();
        return;
      }
      if (a.id === "paperforge-doctor") {
        const report = await this._getClient()!.doctor();
        const ok = (report as { ok?: boolean })?.ok !== false;
        const message = ok
          ? a.okMsg || t("dash_doctor_ok") || "Doctor complete"
          : t("dash_doctor_issues") || "Doctor reported issues";
        settle(message, ok ? "ok" : "error");
        if (!ok) {
          this._setRecoveryError(message, t("dash_cli_unreachable") || "", [
            {
              label: t("dash_repair_issues") || "修复问题",
              primary: true,
              run: () => {
                const repairAct = ACTIONS.find(
                  (act) => act.id === "paperforge-repair"
                );
                if (repairAct) void this._runAction(repairAct, card);
              },
            },
          ]);
        } else {
          this._clearRecoveryError();
          pfNotify(this._pf() ?? this.app, message, 6000);
        }
        // Recovery path: fresh read model + re-render (works even when the
        // initial load failed — _invalidateIndex no longer skips a null cache).
        await this._invalidateIndex();
        await this._refreshCurrentMode();
        return;
      }
      if (a.id === "paperforge-repair") {
        await this._getClient()!.repair();
        const okMsg = a.okMsg || t("dash_repair_ok") || "Repair complete";
        this._clearRecoveryError();
        settle(okMsg, "ok");
        pfNotify(this._pf() ?? this.app, okMsg);
        await this._invalidateIndex();
        await this._refreshCurrentMode();
        return;
      }
      // Unknown/unsupported tool identity — fail closed, never substitute.
      const unknownMsg =
        "No client route for " + (a.id || a.commandId || "unknown");
      settle(unknownMsg, "error");
      this._setRecoveryError(t("dash_action_unsupported"), unknownMsg, []);
    } catch (err: any) {
      const failMsg = t("main_tool_failed")
        .replace("{cmd}", String(a.commandId || a.id))
        .replace("{detail}", formatHumanError(err));
      settle(failMsg, "error");
      this._setRecoveryError(t("dash_doctor_issues"), failMsg, [
        {
          label: t("dash_recovery_retry") || "重试",
          primary: true,
          run: () => void this._runAction(a, card),
        },
      ]);
      void this._loadDashboardData(true);
    }
  }

  _showMessage(msg: string, cls: string) {
    if (this._messageEl) {
      this._messageEl.setText(msg);
      this._messageEl.className = `paperforge-message msg-${cls}`;
    }
  }

  /* ── Mode-Aware Header (D-07) ── */
  _renderModeHeader(mode: string) {
    if (!this._modeContextEl) return;
    const headerLeft = this._modeContextEl.parentElement;
    if (headerLeft) {
      headerLeft.classList.toggle("is-mode-paper", mode === "paper");
      headerLeft.classList.toggle("is-mode-collection", mode === "collection");
    }
    this._modeContextEl.empty();
    // Stable hooks for the acceptance harness (B05): the badge text is
    // localized and the resolved paper key is rendered nowhere else, so mode
    // and key travel as attributes — asserted as rendered, never inferred.
    const badge = this._modeContextEl.createEl("span", {
      cls: "paperforge-mode-badge",
      attr: {
        "data-pf-testid": "mode-badge",
        "data-pf-mode": mode,
        "data-pf-key": this._currentPaperKey ?? "",
      },
    });
    let modeName = "";
    switch (mode) {
      case "global":
        badge.addClass("global");
        badge.setText(t("mode_global") || "全局");
        if (this._headerTitle) this._headerTitle.setText("PaperForge");
        break;
      case "paper":
        badge.addClass("paper");
        badge.setText(t("mode_paper") || "单篇");
        if (this._headerTitle)
          this._headerTitle.setText(t("mode_paper") || "单篇");
        if (this._currentPaperEntry && this._currentPaperEntry.title) {
          modeName = this._currentPaperEntry.title;
        } else if (this._currentPaperKey) {
          modeName = this._currentPaperKey;
          this._modeContextEl.createEl("span", {
            cls: "paperforge-mode-warning",
            text: t("dash_not_in_index"),
          });
        } else {
          modeName = t("ocr_ws_status_unknown") || "未知文献";
        }
        break;
      case "collection":
        badge.addClass("collection");
        badge.setText(t("mode_collection") || "集合");
        if (this._headerTitle)
          this._headerTitle.setText(t("mode_collection") || "集合");
        modeName =
          this._currentDomain || t("ocr_ws_status_unknown") || "未知集合";
        break;
      case "versions":
        badge.addClass("versions");
        badge.setText(t("mode_versions") || t("version_panel_title"));
        if (this._headerTitle)
          this._headerTitle.setText(
            t("mode_versions") || t("version_panel_title")
          );
        break;
    }
    if (modeName) {
      this._modeContextEl.createEl("span", {
        cls: "paperforge-mode-name",
        attr: { "data-pf-testid": "mode-name" },
        text: modeName,
      });
    }
  }

  private _isPanelVisible(): boolean {
    if (!this.containerEl) return false;
    if (
      this.containerEl.closest?.(
        ".mod-sidedock.is-collapsed, .workspace-split.is-collapsed"
      )
    ) {
      return false;
    }
    const leafEl = this.containerEl.closest?.(".workspace-leaf") as
      | (HTMLElement & { style?: CSSStyleDeclaration })
      | null;
    if (leafEl?.style?.display === "none") {
      return false;
    }
    return true;
  }

  private async _syncFromLeaf(leaf?: WorkspaceLeaf | null): Promise<void> {
    const resolved = await this._resolveWorkspaceContext(leaf);
    if (resolved === "keep") return;
    const nextMode = resolved.mode;
    const nextFilePath = resolved.filePath;
    if (
      this._currentMode === nextMode &&
      this._currentFilePath === nextFilePath
    ) {
      return;
    }
    if (
      this._currentMode === "global" &&
      nextMode === "global" &&
      this._contentEl?.querySelector(".paperforge-global-view")
    ) {
      this._currentFilePath = nextFilePath;
      return;
    }
    await this._detectAndSwitch(resolved);
  }

  /* ── Event Subscriptions (D-08, D-09, D-19) ── */
  _setupEventSubscriptions() {
    const leafHandler = this.app.workspace.on(
      "active-leaf-change",
      (leaf?: WorkspaceLeaf | null) => {
        if (!this._isPanelVisible()) {
          this._dirtyOnReveal = true;
          this._pendingRevealLeaf = leaf ?? null;
          return;
        }
        const leafViewType = leaf?.view?.getViewType?.() ?? "";
        const isSelfOrCompanion = leafViewType === VIEW_TYPE_PAPERFORGE;
        const targetLeaf =
          this._dirtyOnReveal && isSelfOrCompanion && this._pendingRevealLeaf
            ? this._pendingRevealLeaf
            : leaf;
        this._dirtyOnReveal = false;
        this._pendingRevealLeaf = null;
        if (this._leafChangeTimer) clearTimeout(this._leafChangeTimer);
        this._leafChangeTimer = setTimeout(() => {
          void this._syncFromLeaf(targetLeaf);
        }, 140);
      }
    );
    this._modeSubscribers.push({
      event: "active-leaf-change",
      ref: leafHandler,
    });
    const layoutRef = this.app.workspace.on?.("layout-change", () => {
      if (!this._dirtyOnReveal || !this._isPanelVisible()) return;
      this._dirtyOnReveal = false;
      const pendingLeaf = this._pendingRevealLeaf;
      this._pendingRevealLeaf = null;
      if (this._leafChangeTimer) clearTimeout(this._leafChangeTimer);
      this._leafChangeTimer = setTimeout(() => {
        void this._syncFromLeaf(pendingLeaf);
      }, 60);
    });
    if (layoutRef) {
      this._modeSubscribers.push({
        event: "layout-change",
        ref: layoutRef,
      });
    }
    const modifyRef = (
      this.app.vault as unknown as {
        on?: (ev: string, cb: (file: { path?: string }) => void) => unknown;
      }
    )?.on?.("modify", (file) => {
      if (file?.path) {
        this._overviewTextCache.delete(file.path);
      }
    });
    if (modifyRef) {
      this._modeSubscribers.push({
        event: "modify",
        ref: modifyRef,
      });
    }
    const stateRef = (
      this.app.workspace as unknown as {
        on?: (ev: string, cb: (payload?: unknown) => void) => unknown;
      }
    )?.on?.("paperforge:state-changed", (payload?: unknown) => {
      if (!this.containerEl?.isConnected) return;
      this._renderGlobalActivityStrip();
      this._syncSidebarVectorsRow();
      const state = payload as
        | {
            changedKeys?: string[];
            assetsChanged?: boolean;
            progressOnly?: boolean;
            snapshot?: BaseTableSnapshotDto | null;
          }
        | undefined;
      const livePaperRunning =
        this._currentMode === "paper" && this._currentPaperKey
          ? Boolean(this._pf()?.isOcrRunningForKey?.(this._currentPaperKey))
          : null;
      const liveRunningFlipped =
        livePaperRunning !== null &&
        this._lastActivePaperRunningState !== null &&
        livePaperRunning !== this._lastActivePaperRunningState;
      if (liveRunningFlipped) {
        this._lastActivePaperRunningState = livePaperRunning;
        void this._refreshCurrentMode();
      }
      // Progress ticks only touch the activity strip (unless live paper state flipped).
      if (state?.progressOnly) return;
      this._renderUpgradeBanner();
      // Progress can carry a paper key, but it is not an asset publication.
      if (state?.assetsChanged === false) return;
      const changed = state?.changedKeys;
      if (Array.isArray(changed) && changed.length > 0) {
        for (const k of changed) {
          this._memoryCardCache.delete(k);
          this._companionAnnCache.delete(k);
          this._relatedCache.delete(k);
        }
      } else {
        this._memoryCardCache.clear();
        this._companionAnnCache.clear();
        this._relatedCache.clear();
      }
      const affectsCurrentPaper =
        Boolean(this._currentPaperKey) &&
        (!Array.isArray(changed) ||
          changed.length === 0 ||
          changed.includes(this._currentPaperKey!));
      if (state?.assetsChanged && state.snapshot) {
        const previous = this._baseSnapshot?.rows;
        const prevCount = previous
          ? Object.keys(previous).length
          : (this._cachedItems?.length ?? 0);
        const rows = state.snapshot.rows;
        const nextCount = Object.keys(rows).length;
        this._baseSnapshot = state.snapshot;
        const rowChanged = (key: string) => {
          const a = previous?.[key];
          const b = rows[key];
          return (
            a?.index_status !== b?.index_status ||
            a?.has_pdf !== b?.has_pdf ||
            a?.ocr_status !== b?.ocr_status ||
            a?.deep_reading_status !== b?.deep_reading_status ||
            a?.valid_vector_count !== b?.valid_vector_count
          );
        };
        if (this._currentMode === "global") {
          const statsStaleZero =
            this._cachedStats !== null &&
            (this._cachedStats.total ?? 0) === 0 &&
            nextCount > 0;
          const countChanged = nextCount !== prevCount;
          if (countChanged || statsStaleZero) {
            // Wait for fresh dashboardStats + permissions before rendering global
            // mode ONCE so we never paint a 2-frame split-brain contradiction
            // (e.g. `12 文献` alongside stale `连接 Zotero 开始同步`) or double-wipe DOM.
            const runGlobalReload = () => {
              this._globalStateReloadInFlight = true;
              this._globalStateReloadPending = false;
              void this._loadDashboardData(true)
                .then(() => {
                  if (this._currentMode === "global") {
                    return this._refreshCurrentMode();
                  }
                })
                .finally(() => {
                  this._globalStateReloadInFlight = false;
                  if (
                    this._globalStateReloadPending &&
                    this._currentMode === "global"
                  ) {
                    runGlobalReload();
                  }
                });
            };
            if (this._globalStateReloadInFlight) {
              this._globalStateReloadPending = true;
            } else {
              runGlobalReload();
            }
          } else {
            // Re-render global KPI, progress snapshot, and todo radar pills
            // synchronously from the fresh snapshot without calling dashboardStats().
            void this._refreshCurrentMode();
          }
        } else if (
          this._currentMode === "paper" &&
          this._currentPaperKey &&
          rowChanged(this._currentPaperKey)
        ) {
          void this._refreshCurrentMode();
          return;
        }
      }
      if (
        this._currentMode === "paper" &&
        affectsCurrentPaper &&
        this._currentPaperKey
      ) {
        if (this._livingMemoryBodyEl) {
          void this._loadLivingMemoryInto(
            this._livingMemoryBodyEl,
            this._currentPaperKey
          );
        }
        if (this._activeCompanionLens === "annotations") {
          this._refreshCompanionAnnotationsLens(this._currentPaperKey, true);
        }
        if (this._relatedExpanded && this._relatedBodyEl?.isConnected) {
          const client = this._getClient();
          const key = this._currentPaperKey;
          const body = this._relatedBodyEl;
          if (client) {
            const reqSeq = ++this._relatedReqSeq;
            void client
              .relatedPapers(key, { limit: 10 })
              .then((res) => {
                this._setBoundedCache(this._relatedCache, key, res);
                if (
                  this._currentPaperKey !== key ||
                  reqSeq !== this._relatedReqSeq ||
                  !body.isConnected
                ) {
                  return;
                }
                this._renderRelatedPanelBound(body, key, res, false, null);
              })
              .catch(() => {
                // Keep previous view on background refresh error
              });
          }
        }
      }
    });
    if (stateRef) {
      this._modeSubscribers.push({
        event: "paperforge:state-changed",
        ref: stateRef,
      });
    }
    const pdfStateRef = (
      this.app.workspace as unknown as {
        on?: (ev: string, cb: (payload?: unknown) => void) => unknown;
      }
    )?.on?.("paperforge:pdf-state", (payload?: unknown) => {
      if (!this.containerEl?.isConnected) return;
      const st = payload as
        | {
            paperKey?: string;
            page?: number;
            progressPct?: number;
            transMode?: "original" | "overlay" | "bilingual" | "side_by_side";
            annotationCount?: number;
            figureCount?: number;
          }
        | undefined;
      if (!st || (st.paperKey && st.paperKey !== this._currentPaperKey)) return;
      if (
        typeof st.progressPct === "number" &&
        Number.isFinite(st.progressPct)
      ) {
        this._companionProgressPct = Math.max(0, Math.min(100, st.progressPct));
        if (this._companionPulseFillEl) {
          this._companionPulseFillEl.style.width = `${this._companionProgressPct.toFixed(1)}%`;
        }
      }
      if (typeof st.page === "number" && st.page >= 1) {
        this._companionActivePage = st.page;
        this._contentEl
          ?.querySelectorAll<HTMLElement>(".pf-companion-outline-row")
          .forEach((row) => {
            row.classList.toggle(
              "is-active-page",
              Number(row.getAttribute("data-page")) === st.page
            );
          });
      }
      if (typeof st.annotationCount === "number") {
        const targetKey = String(
          st.paperKey || this._currentPaperKey || ""
        ).trim();
        const prevCount = this._companionAnnLiveCount;
        const cached = targetKey
          ? this._companionAnnCache.get(targetKey)
          : undefined;
        this._companionAnnLiveCount = st.annotationCount;
        this._updateCompanionLensCount("annotations", st.annotationCount);
        const countChanged =
          prevCount !== st.annotationCount ||
          !cached ||
          cached.count !== st.annotationCount;
        if (countChanged) {
          this._refreshCompanionAnnotationsLens(targetKey || undefined, true);
        }
      }
      if (typeof st.figureCount === "number") {
        this._updateCompanionLensCount("figures", st.figureCount);
      }
      if (st.transMode) {
        const prev = this._companionTransMode;
        this._companionTransMode = st.transMode;
        if (st.transMode === "side_by_side" && prev !== "side_by_side") {
          this._companionYieldOverridden = false;
          this._companionPaperViewEl?.classList.add("is-auto-yield");
        } else if (st.transMode !== "side_by_side" && prev === "side_by_side") {
          this._companionYieldOverridden = false;
          this._companionPaperViewEl?.classList.remove("is-auto-yield");
        }
      }
    });
    if (pdfStateRef) {
      this._modeSubscribers.push({
        event: "paperforge:pdf-state",
        ref: pdfStateRef,
      });
    }
    // No filename watcher: formal-library.json is Python's file — mutations
    // reach the UI via explicit refresh / sync / client invalidation,
    // never via host-local filename inference (Ticket 07 step 5).
  }

  /* ── Static: open or reveal view ── */
  static async open(
    plugin: IPluginRef,
    opts?: { paperKey?: string; query?: string }
  ): Promise<PaperForgeStatusView | null> {
    // Fresh leaves run onOpen asynchronously: _buildPanel/_detectAndSwitch
    // may not exist yet when applyFocus runs. Poll briefly (25ms steps,
    // 2s cap) instead of racing the mount; mocks without these methods
    // pass through immediately so unit tests stay synchronous.
    const waitForReady = async (view: PaperForgeStatusView): Promise<void> => {
      const openReady = (
        view as unknown as { _openReady?: Promise<void> | null }
      )._openReady;
      if (openReady && typeof openReady.then === "function") {
        await openReady;
        return;
      }
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const ready =
          typeof view._detectAndSwitch === "function" &&
          (typeof view._buildPanel !== "function" ||
            typeof view._setSearchOpen === "function" ||
            !!view._currentMode);
        if (ready) return;
        await sleep(25);
      }
    };
    const applyFocus = async (
      view: PaperForgeStatusView | null
    ): Promise<PaperForgeStatusView | null> => {
      if (!view) return null;
      await waitForReady(view);
      if (opts?.paperKey) {
        const key = opts.paperKey;
        const host = plugin as unknown as {
          refreshBaseSnapshot?: () => Promise<unknown>;
          getBaseSnapshotCache?: () => BaseTableSnapshotDto | null;
        };
        let resolvable =
          !!view._findEntry?.(key) ||
          !!host.getBaseSnapshotCache?.()?.rows?.[key];
        if (!resolvable && typeof host.refreshBaseSnapshot === "function") {
          await host.refreshBaseSnapshot();
          view._baseSnapshot =
            host.getBaseSnapshotCache?.() ?? view._baseSnapshot;
        }
        resolvable =
          !!view._findEntry?.(key) ||
          !!host.getBaseSnapshotCache?.()?.rows?.[key];
        if (!resolvable) {
          const hostAny = plugin as unknown as {
            _logBackgroundError?: (scope: string, err: unknown) => void;
          };
          hostAny._logBackgroundError?.(
            "companion.target-not-found",
            new Error(`paper key not in canonical index: ${key}`)
          );
          // Deep links must give user-visible localized feedback even when
          // the companion panel itself never renders the placeholder.
          pfNotify(
            plugin,
            t("dash_paper_not_found").replace("{key}", key),
            6000
          );
        }
        // _renderPaperMode shows the localized dash_paper_not_found
        // placeholder when the key is still unresolved after refresh (and the
        // target-not-found failure is logged above for diagnostics).
        await view._detectAndSwitch({
          mode: "paper",
          filePath: null,
          key,
          domain: null,
        });
      }
      if (opts?.query) {
        // Freshly created leaves run onOpen asynchronously; rebuild the
        // panel when the search UI is not wired up yet so query focus and
        // executeSearch never depend on a possibly-unbuilt input.
        if (
          !view._searchInput &&
          typeof view._buildPanel === "function" &&
          typeof (view.containerEl as HTMLElement | undefined)?.createEl ===
            "function"
        ) {
          view._buildPanel();
        }
        view._setSearchOpen?.(true);
        view._searchQuery = opts.query;
        if (view._searchInput) {
          view._searchInput.value = opts.query;
          view._searchInput.focus();
        }
        await view.executeSearch?.();
      }
      return view;
    };

    const leaves = plugin.app.workspace.getLeavesOfType(VIEW_TYPE_PAPERFORGE);
    if (leaves.length > 0) {
      await plugin.app.workspace.revealLeaf(leaves[0]);
      return applyFocus(
        (leaves[0].view as PaperForgeStatusView | undefined) ?? null
      );
    }
    // Companion panel belongs in the right sidebar by default so it stays
    // visible alongside the active note or PDF reader.
    const wsAny = plugin.app.workspace as unknown as {
      ensureSideLeaf?: (
        type: string,
        side: string,
        options?: { active?: boolean; split?: boolean; reveal?: boolean }
      ) => Promise<WorkspaceLeaf | null>;
      getRightLeaf?: (split: boolean) => WorkspaceLeaf | null;
      getLeaf?: (newLeaf?: boolean | "tab") => WorkspaceLeaf;
    };
    let leaf: WorkspaceLeaf | null | undefined;
    if (typeof wsAny.ensureSideLeaf === "function") {
      leaf = await wsAny.ensureSideLeaf(VIEW_TYPE_PAPERFORGE, "right", {
        active: true,
        split: false,
        reveal: true,
      });
    }
    leaf ??=
      wsAny.getRightLeaf?.(false) ??
      (wsAny.getLeaf?.("tab") as WorkspaceLeaf | undefined);
    if (leaf) {
      await leaf.setViewState({
        type: VIEW_TYPE_PAPERFORGE,
        active: true,
      } as any);
      await plugin.app.workspace.revealLeaf(leaf);
      return applyFocus(
        (leaf.view as PaperForgeStatusView | undefined) ?? null
      );
    }
    return null;
  }
}

const LIVING_MEMORY_FACET_DEFS = [
  { facet: "overview", labelKey: "dash_facet_overview" },
  { facet: "idea_logic", labelKey: "dash_facet_idea_logic" },
  { facet: "methods_params", labelKey: "dash_facet_methods_params" },
  { facet: "research_craft", labelKey: "dash_facet_research_craft" },
  { facet: "critique_limits", labelKey: "dash_facet_critique_limits" },
  { facet: "my_connection", labelKey: "dash_facet_my_connection" },
] as const;

export class MemoryFacetHistoryModal extends Modal {
  private readonly paperKey: string;
  private readonly facet: string;
  private readonly facetLabel: string;
  private readonly client: {
    getMemoryCardHistory?: (
      key: string,
      facet?: string
    ) => Promise<MemoryHistoryEntryDto[]>;
    refineMemoryCard?: (
      key: string,
      facet: string,
      content: string
    ) => Promise<PaperMemoryCardDto>;
  };
  private readonly onRestored: (card: PaperMemoryCardDto) => void;
  private _a11yHandle: ModalA11yHandle | null = null;
  private _layerId = `memory-facet-history:${Math.random().toString(36).slice(2, 9)}`;
  private _closed = false;

  constructor(
    app: App,
    paperKey: string,
    facet: string,
    facetLabel: string,
    client: {
      getMemoryCardHistory?: (
        key: string,
        facet?: string
      ) => Promise<MemoryHistoryEntryDto[]>;
      refineMemoryCard?: (
        key: string,
        facet: string,
        content: string
      ) => Promise<PaperMemoryCardDto>;
    },
    onRestored: (card: PaperMemoryCardDto) => void
  ) {
    super(app);
    this.paperKey = paperKey;
    this.facet = facet;
    this.facetLabel = facetLabel;
    this.client = client;
    this.onRestored = onRestored;
  }

  private _layerStack(): {
    register?: (
      id: string,
      dismiss: () => void,
      opts?: { priority?: number }
    ) => void;
    unregister?: (id: string) => void;
  } | null {
    const plugins = (
      this.app as unknown as {
        plugins?: {
          plugins?: Record<string, { layerStack?: unknown }>;
        };
      }
    )?.plugins?.plugins;
    const pf = plugins?.["paperforge"] as
      | {
          layerStack?: {
            register?: (
              id: string,
              dismiss: () => void,
              opts?: { priority?: number }
            ) => void;
            unregister?: (id: string) => void;
          };
        }
      | undefined;
    return pf?.layerStack ?? null;
  }

  onOpen(): void {
    this._closed = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("paperforge-modal");
    contentEl.createEl("h3", {
      text: t("dash_mem_history_title").replace("{label}", this.facetLabel),
    });
    const listEl = contentEl.createDiv({ cls: "pf-memory-history-list" });
    listEl.createEl("div", {
      cls: "pf-living-memory-empty",
      text: t("dash_mem_history_loading"),
    });

    const layerStack = this._layerStack();
    this._a11yHandle = installModalA11y(contentEl, {
      role: "dialog",
      layerStack: layerStack as Parameters<
        typeof installModalA11y
      >[1] extends infer O
        ? O extends { layerStack?: infer L }
          ? L
          : never
        : never,
      layerId: this._layerId,
      layerPriority: LAYER_PRIORITY.modal,
      onLayerDismiss: () => this.close(),
    });

    if (typeof this.client.getMemoryCardHistory !== "function") {
      listEl.empty();
      listEl.createEl("div", {
        cls: "pf-living-memory-empty",
        text: t("dash_mem_history_unsupported"),
      });
      return;
    }

    void this.client
      .getMemoryCardHistory(this.paperKey, this.facet)
      .then((entries) => {
        if (this._closed || !listEl.isConnected) return;
        listEl.empty();
        if (!entries.length) {
          listEl.createEl("div", {
            cls: "pf-living-memory-empty",
            text: t("dash_mem_history_empty"),
          });
          return;
        }
        for (const entry of entries) {
          const row = listEl.createDiv({ cls: "pf-memory-history-row" });
          const head = row.createDiv({ cls: "pf-memory-history-head" });
          head.createEl("span", {
            text: `r${entry.revision} · ${(entry.created_at || "").slice(0, 16).replace("T", " ")}`,
          });
          if (typeof this.client.refineMemoryCard === "function") {
            const restoreBtn = head.createEl("button", {
              cls: "btn-secondary pf-living-memory-action-btn",
              attr: {
                type: "button",
                "data-pf-testid": "memory-history-restore",
              },
              text: t("dash_mem_history_restore"),
            });
            restoreBtn.addEventListener("click", () => {
              restoreBtn.disabled = true;
              void this.client.refineMemoryCard!(
                this.paperKey,
                this.facet,
                entry.content
              )
                .then((updated) => {
                  this.onRestored(updated);
                  this.close();
                })
                .catch((err: unknown) => {
                  restoreBtn.disabled = false;
                  pfNotify(
                    this.app,
                    t("dash_mem_history_restore_failed").replace(
                      "{detail}",
                      formatHumanError(err)
                    ),
                    5000
                  );
                });
            });
          }
          row.createEl("div", {
            cls: "pf-memory-history-content",
            text: entry.content,
          });
        }
      })
      .catch((err: unknown) => {
        if (this._closed || !listEl.isConnected) return;
        listEl.empty();
        listEl.createEl("div", {
          cls: "pf-living-memory-empty",
          text: t("dash_mem_history_load_failed").replace(
            "{detail}",
            formatHumanError(err)
          ),
        });
      });
  }

  onClose(): void {
    this._closed = true;
    this._a11yHandle?.cleanup();
    this._a11yHandle = null;
    this.contentEl.empty();
  }
}
