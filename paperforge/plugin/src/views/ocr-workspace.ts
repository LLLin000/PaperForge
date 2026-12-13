import { diffParagraphs } from "../services/version-diff";
import type { VersionEntryDTO } from "../client/paperforge-client";
import {
  ItemView,
  WorkspaceLeaf,
  Notice,
  Modal,
  MarkdownRenderer,
  Component,
  TFile,
} from "obsidian";
import * as fs from "fs";
import * as path from "path";
import { VIEW_TYPE_OCR_WORKSPACE } from "../constants";
import { t } from "../i18n";
import { formatHumanError } from "../services/feedback";
import { traceConsoleError } from "../client/trace";
import { renderErrorAnatomy } from "../primitives";
import { PaperForgeConfirmModal } from "./modals";
import { PaperForgeStatusView } from "./dashboard";
import {
  ocrStateBlocksRebuild,
  ocrStateBlocksRun,
  PaperForgeClient,
  type ActionDescriptor,
  type OcrPaperRow,
} from "../client";
import type { ActionRequest } from "../client/action-contract";
/* ── OcrPaper interface ── */

interface OcrPaper {
  key: string;
  title: string;
  status: string;
  pipelineVersion: string;
  lastRun: string;
  hasBackup: boolean;
  authors: string;
  year: string;
  pages: string;
  backupCount: number;
  canRedo: boolean;
  canRebuild: boolean;
  recommendedAction: string;
  /** #126: vault-relative fulltext path from the canonical index. */
  fulltextPath: string;
  /** #129: RAW ocr_finished_at timestamp (never display-formatted). */
  ocrFinishedAt: string;
  /** Shared Rust ocr.upgrades per-paper state (absent on old daemon). */
  upgradeState?: string;
  upgradeAction?: string;
  upgradeReason?: string;
}

/** Pure dispatch gates from the Rust per-paper state; legacy rows (no
 * state) keep prior behaviour except explicit nopdf rows. */
export function paperBlocksRun(
  paper: {
    status: string;
    upgradeState?: string;
    upgradeAction?: string;
  },
  mode: "run" | "redo" = "run"
): boolean {
  if (paper.upgradeState || paper.upgradeAction)
    return ocrStateBlocksRun(
      { state: paper.upgradeState, action: paper.upgradeAction },
      mode
    );
  return paper.status === "nopdf";
}

export function paperBlocksRebuild(paper: {
  status: string;
  upgradeState?: string;
  upgradeAction?: string;
}): boolean {
  if (paper.upgradeState || paper.upgradeAction)
    return ocrStateBlocksRebuild({
      state: paper.upgradeState,
      action: paper.upgradeAction,
    });
  return paper.status === "nopdf";
}

const UPGRADE_DISPLAY_STATES = new Set([
  "no_pdf",
  "pdf_missing",
  "source_conflict",
  "source_unknown",
  "catalog_refresh_pending",
  "unconfirmed",
  "local_rebuild",
  "needs_re_ocr",
  "quality_warning",
]);

interface LineagePaperState {
  ocr?: string;
  details?: {
    ocr?: string | null;
    ocr_execution?: { local_status?: string | null } | null;
  };
  flags?: { version_old?: boolean };
}

interface LineageProbe {
  papers?: Record<string, LineagePaperState>;
}

type OcrActionId = "ocr.run" | "ocr.rebuild_derived";
type OcrMode = "run" | "rebuild" | "redo";

function paperStatusFromLineage(
  rowStatus: string,
  observed?: LineagePaperState
): string {
  if (!observed) return rowStatus;
  if (observed.flags?.version_old) return "update_available";
  if (observed.ocr === "stale") return "update_available";
  if (observed.ocr === "missing" && rowStatus === "done") return "pending";
  if (observed.ocr === "failed") return "failed";
  if (observed.ocr === "incomplete") return "done_incomplete";
  if (observed.ocr === "unknown" && rowStatus === "done") return "unknown";
  return rowStatus;
}

const PAGE_SIZE = 100;

/** #126 PR D: deterministic pagination slice (pure, testable). */
export function paginate<T>(
  items: T[],
  page: number,
  pageSize = PAGE_SIZE
): {
  pageItems: T[];
  page: number;
  totalPages: number;
} {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const clamped = Math.min(Math.max(1, page), totalPages);
  const start = (clamped - 1) * pageSize;
  return {
    pageItems: items.slice(start, start + pageSize),
    page: clamped,
    totalPages,
  };
}

export class OcrWorkspaceView extends ItemView {
  private papers: OcrPaper[] = [];
  private filter: "all" | "unprocessed" | "review" | "processed" = "all";
  private versionFilter: string | null = null;
  private selectedKey: string | null = null;
  private checkedKeys: Set<string> = new Set();
  private running = false;
  private progress = {
    current: 0,
    total: 0,
    paperKey: "",
    phase: "",
    itemStatus: "",
  };
  private historicalActivity: {
    current: number;
    total: number;
    unsettled: number;
  } | null = null;
  private readonly actionDescriptors = new Map<string, ActionDescriptor>();
  private readonly pendingActionDescriptors = new Set<string>();
  private _client: PaperForgeClient | null = null;
  private _planIncomplete = false;
  private _searchQuery = "";
  private _searchTimer: ReturnType<typeof setTimeout> | undefined;
  /** F-12: view-owned closed flag; gates late renders/streaming. Reset by onOpen(). */
  private _closed = false;
  private _loadGeneration = 0;
  private _loadState: "loading" | "ready" | "failed" | "setup_required" =
    "loading";
  /** #126 PR D: pagination — selection is per visible page. */
  private _page = 1;
  private _pendingFocusKey: string | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private plugin: any
  ) {
    super(leaf);
  }

  static async open(plugin: any, paperKey?: string): Promise<void> {
    const leaves = plugin.app.workspace.getLeavesOfType(
      VIEW_TYPE_OCR_WORKSPACE
    );
    if (leaves.length > 0) {
      plugin.app.workspace.revealLeaf(leaves[0]);
      const view = leaves[0]?.view as
        | { focusPaper?: (key: string) => void }
        | undefined;
      if (paperKey && typeof view?.focusPaper === "function") {
        view.focusPaper(paperKey);
      }
      return;
    }
    const leaf = plugin.app.workspace.getLeaf("tab");
    if (leaf) {
      await leaf.setViewState({ type: VIEW_TYPE_OCR_WORKSPACE, active: true });
      plugin.app.workspace.revealLeaf(leaf);
      const view = leaf.view as
        | { focusPaper?: (key: string) => void }
        | undefined;
      if (paperKey && typeof view?.focusPaper === "function") {
        view.focusPaper(paperKey);
      }
    }
  }

  focusPaper(paperKey: string): void {
    const key = String(paperKey || "").trim();
    if (!key) return;
    this._pendingFocusKey = key;
    this.selectedKey = key;
    if (this._loadState !== "ready") return;
    if (this._applyFocusSelection(key) && !this._closed) {
      this._render();
      this._scrollSelectedRowIntoView(key);
    }
  }

  private _applyFocusSelection(paperKey: string): boolean {
    if (!this.papers.some((p) => p.key === paperKey)) {
      this._pendingFocusKey = null;
      return false;
    }
    let filtered = this._filteredPapers();
    let idx = filtered.findIndex((p) => p.key === paperKey);
    if (idx < 0) {
      // Clear active filters so a deep-linked paper is always reachable
      this.filter = "all";
      this.versionFilter = null;
      this._searchQuery = "";
      filtered = this._filteredPapers();
      idx = filtered.findIndex((p) => p.key === paperKey);
    }
    if (idx >= 0) {
      this._page = Math.floor(idx / PAGE_SIZE) + 1;
    }
    this.selectedKey = paperKey;
    this._pendingFocusKey = null;
    return true;
  }

  private _scrollSelectedRowIntoView(paperKey: string): void {
    const container = this.containerEl?.children?.[1] as
      | HTMLElement
      | undefined;
    if (!container) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(paperKey)
        : paperKey.replace(/"/g, '\\"');
    const row = container.querySelector<HTMLElement>(
      `tr[data-paper-key="${escaped}"]`
    );
    row?.scrollIntoView?.({ block: "nearest" });
  }

  getViewType(): string {
    return VIEW_TYPE_OCR_WORKSPACE;
  }
  getDisplayText(): string {
    return t("ocr_ws_title");
  }
  getIcon(): string {
    return "scan-text";
  }

  async onOpen(): Promise<void> {
    this._closed = false;
    await this._loadPapers();
    this._render();
  }

  /* ── Lifecycle ── */
  /** F-12: clear view-owned timer; do NOT cancel the OCR child.
   *  Task ownership is the shared client / OperationLock;
   *  cancellation is `plugin.onunload`'s responsibility. */
  async onClose(): Promise<void> {
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = undefined;
    }
    this._closed = true;
    this._loadGeneration++;
  }

  /* ── Data loading ── */

  private _getClient(): PaperForgeClient | null {
    if (this._client) return this._client;
    if (typeof this.plugin?.getClient !== "function") return null;
    try {
      const client = this.plugin.getClient();
      if (client) this._client = client;
    } catch {
      return null;
    }
    return this._client;
  }

  private async _loadPapers(): Promise<void> {
    if (this._closed) return;
    const generation = ++this._loadGeneration;
    this._loadState = "loading";
    this._render();
    this.actionDescriptors.clear();
    const client = this._getClient();
    if (!client) {
      this._loadState = "setup_required";
      this.historicalActivity = null;
      this.papers = [];
      this.selectedKey = null;
      this.checkedKeys.clear();
      this._page = 1;
      this._render();
      return;
    }
    try {
      const upgradesPromise =
        typeof client.daemonOcrUpgrades === "function"
          ? client.daemonOcrUpgrades().catch(() => null)
          : Promise.resolve(null);
      const [lineageResult, activityResult, rowsResult, upgrades] =
        await Promise.all([
          client.probe("lineage"),
          client.probe("ocr"),
          client.queryOcrPapers(),
          upgradesPromise,
        ]);
      if (this._closed || generation !== this._loadGeneration) return;
      this._planIncomplete =
        upgrades?.plan_complete === false ||
        (typeof client.daemonOcrUpgrades === "function" && !upgrades);
      const paperStates = this._planIncomplete
        ? {}
        : (upgrades?.paper_states ?? {});
      const lineage = lineageResult as unknown as LineageProbe | null;
      this.historicalActivity = activityResult?.historical_activity ?? null;

      const prevByKey = new Map(this.papers.map((p) => [p.key, p]));
      const lineagePapers = lineage?.papers ?? {};
      this.papers = [];
      for (const row of rowsResult as OcrPaperRow[]) {
        const key = row.key;
        if (!key) continue;
        const prev = prevByKey.get(key);
        const observed = lineagePapers[key];
        const executionStatus = observed?.details?.ocr_execution?.local_status;
        const ps = paperStates[key];
        const computedStatus =
          executionStatus === "running" || executionStatus === "processing"
            ? "processing"
            : executionStatus === "queued"
              ? "queued"
              : paperStatusFromLineage(
                  row.status ?? prev?.status ?? "pending",
                  observed
                );
        const status =
          ps?.state === "no_pdf"
            ? "nopdf"
            : ps?.state && UPGRADE_DISPLAY_STATES.has(ps.state)
              ? ps.state
              : computedStatus;
        this.papers.push({
          key,
          title: row.title_full || row.title || key,
          status,
          pipelineVersion: row.version ?? prev?.pipelineVersion ?? "",
          lastRun: row.finished_at ?? prev?.lastRun ?? "",
          hasBackup: prev?.hasBackup ?? false,
          authors: row.authors ?? prev?.authors ?? "",
          year: row.year != null ? String(row.year) : (prev?.year ?? ""),
          pages: row.pages != null ? String(row.pages) : (prev?.pages ?? ""),
          backupCount: prev?.backupCount ?? 0,
          canRedo: row.can_redo ?? prev?.canRedo ?? false,
          canRebuild: row.can_rebuild ?? prev?.canRebuild ?? false,
          recommendedAction:
            row.recommended_action ?? prev?.recommendedAction ?? "",
          fulltextPath: row.fulltext_path ?? prev?.fulltextPath ?? "",
          ocrFinishedAt: row.finished_at ?? prev?.ocrFinishedAt ?? "",
          upgradeState: ps?.state,
          upgradeAction: ps?.action,
          upgradeReason: ps?.reason,
        });
      }
      const availableKeys = new Set(this.papers.map((paper) => paper.key));
      for (const key of this.checkedKeys) {
        if (!availableKeys.has(key)) this.checkedKeys.delete(key);
      }
      if (this._pendingFocusKey) {
        if (!this._applyFocusSelection(this._pendingFocusKey)) {
          this.selectedKey = null;
        }
      } else if (this.selectedKey && !availableKeys.has(this.selectedKey)) {
        this.selectedKey = null;
      }
      this._loadState = "ready";
    } catch (error) {
      if (this._closed || generation !== this._loadGeneration) return;
      this._loadState =
        error !== null &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "NO_PYTHON"
          ? "setup_required"
          : "failed";
    }
    this._render();
  }

  /* ── Render ── */
  /* ── Full render (structure) ── */

  private _render(): void {
    // F-12: drop late renders after view is closed.
    if (this._closed) return;
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass("pf-ocr-workspace");

    this._renderHeader(container);
    if (this._loadState !== "ready") return;
    this._renderActivity(container);
    this._renderToolbar(container);
    this._renderTable(container);
    this._renderBatchBar(container);
    if (this.selectedKey) {
      this._renderDetail(container);
    }
  }

  /* ── Partial table refresh (preserves input focus) ── */
  private _refreshTable(): void {
    if (this._closed || this._loadState !== "ready") return;
    const container = this.containerEl.children[1] as HTMLElement;
    const filtered = this._filteredPapers();

    // Update count
    const countEl = container.querySelector<HTMLElement>(
      ".pf-ocr-ws-toolbar-count"
    );
    if (countEl) {
      this._renderShowingCount(countEl, filtered.length, this.papers.length);
    }

    // DOM-reuse: keep table and thead, only replace tbody
    const existingTable =
      container.querySelector<HTMLTableElement>(".pf-ocr-ws-table");
    if (existingTable) {
      const oldTbody = existingTable.querySelector("tbody");
      if (oldTbody) oldTbody.remove();
      this._buildTableRows(existingTable, this._currentPagePapers(filtered));
    } else {
      // Reuse the empty viewport too; a new one would leave "no papers" visible.
      const vp =
        container.querySelector<HTMLElement>(".pf-ocr-ws-viewport") ??
        container.createDiv({ cls: "pf-ocr-ws-viewport" });
      vp.empty();
      this._buildTableBody(vp, this._currentPagePapers(filtered));
    }

    // Refresh pagination bar
    const oldPager = container.querySelector(".pf-ocr-ws-pagination");
    if (oldPager) oldPager.remove();
    this._renderPagination(container, filtered);

    // Replace batch bar
    const existingBatchBar = container.querySelector(".pf-ocr-ws-batchbar");
    if (existingBatchBar) existingBatchBar.remove();
    this._renderBatchBar(container);

    // Toggle detail
    const existingDetail = container.querySelector(".pf-ocr-ws-detail");
    if (existingDetail) existingDetail.remove();
    if (this.selectedKey) {
      this._renderDetail(container);
    }
  }

  private _renderHeader(container: HTMLElement): void {
    const header = container.createDiv({ cls: "pf-ocr-ws-header" });
    header.createEl("h1", { text: t("ocr_ws_title") });
    header.createEl("p", { cls: "pf-ocr-ws-lede", text: t("ocr_ws_lede") });
    if (this._loadState !== "ready") {
      header.createEl("p", {
        text: t(`ocr_ws_load_${this._loadState}`),
        attr: { role: this._loadState === "failed" ? "alert" : "status" },
      });
      if (this._loadState !== "loading") {
        const retry = header.createEl("button", {
          text: t("install_btn_retry"),
        });
        retry.addEventListener("click", () => {
          void this._loadPapers();
        });
      }
    }
  }
  private _ensureActionDescriptor(actionId: OcrActionId): void {
    if (
      this.actionDescriptors.has(actionId) ||
      this.pendingActionDescriptors.has(actionId)
    ) {
      return;
    }
    const client = this._getClient();
    if (!client) {
      this.actionDescriptors.set(actionId, {
        action_id: actionId,
        availability: "unavailable",
        availability_reason:
          t("runtime_not_available") || "Environment unavailable",
      });
      if (this.containerEl?.children?.[1]) this._render();
      return;
    }
    this.pendingActionDescriptors.add(actionId);
    void client
      .describeAction(actionId)
      .then((descriptor) => {
        if (descriptor?.action_id === actionId) {
          this.actionDescriptors.set(actionId, descriptor);
        } else {
          // Record negative result so _render() does not trigger an infinite re-probe loop
          this.actionDescriptors.set(actionId, {
            action_id: actionId,
            availability: "unavailable",
          });
        }
      })
      .catch(() => {
        this.actionDescriptors.set(actionId, {
          action_id: actionId,
          availability: "unavailable",
        });
      })
      .finally(() => {
        this.pendingActionDescriptors.delete(actionId);
        if (!this._closed && this.containerEl?.children?.[1]) this._render();
      });
  }

  private _isActionAvailable(actionId: OcrActionId): boolean {
    return this.actionDescriptors.get(actionId)?.availability === "available";
  }
  private _actionAvailabilityTitle(
    actionId: OcrActionId,
    fallback: string
  ): string {
    const descriptor = this.actionDescriptors.get(actionId);
    return descriptor && descriptor.availability !== "available"
      ? descriptor.availability_reason || fallback
      : fallback;
  }

  private _renderActivity(container: HTMLElement): void {
    const failedPapers = this.papers.filter((p) => p.status === "failed");
    const client = this._getClient();
    const showLocal = this.running && !!client?.isOperationActive();
    const history = this.historicalActivity;
    if (!showLocal && !history?.unsettled && failedPapers.length === 0) return;

    if (failedPapers.length > 0 && !this.selectedKey) {
      const firstFailed = failedPapers[0];
      const errBox = renderErrorAnatomy(container, {
        whatHappened:
          t("nav_close") === "关闭"
            ? `${failedPapers.length} 篇文献需要处理异常（例如「${firstFailed.title}」OCR 解析失败）。`
            : `${failedPapers.length} paper(s) need attention (e.g. "${firstFailed.title}" failed OCR).`,
        impact:
          t("nav_close") === "关闭"
            ? "原始 PDF 与其余已解析文献不受影响；失败条目暂无法参与全文语义检索。"
            : "Original PDFs and healthy papers are untouched; failed items are excluded from fulltext search.",
        nextStep:
          t("nav_close") === "关闭"
            ? "点击下方检查第一篇失败文献并执行「重新提取」或查看诊断。"
            : "Inspect the failed paper to re-extract or review diagnostics.",
        impactLabel: t("problem_impact") || "影响：",
        nextLabel: t("problem_next") || "建议：",
      });
      const inspectBtn = errBox.createEl("button", {
        cls: "pf-btn pf-btn-primary",
        text: t("nav_close") === "关闭" ? "检查异常详情" : "Inspect Failure",
        attr: { type: "button", "data-pf-testid": "ocr-ws-inspect-failure" },
      });
      inspectBtn.addEventListener("click", () => {
        this.selectedKey = firstFailed.key;
        this._render();
      });
    }

    if (!showLocal && !history?.unsettled) return;
    const activity = showLocal
      ? this.progress
      : {
          current: history?.current ?? 0,
          total: history?.total ?? 0,
          paperKey: "",
          phase: "",
          itemStatus: "",
        };
    const act = container.createDiv({
      cls: `pf-ocr-ws-activity ${showLocal ? "pf-active" : "pf-history"}`,
      attr: { "aria-live": "polite" },
    });
    const head = act.createDiv({ cls: "pf-ocr-ws-activity-head" });
    const title = head.createDiv({ cls: "pf-ocr-ws-activity-title" });
    title.setText(showLocal ? t("ocr_ws_processing") : t("ocr_ws_history"));
    const key = activity.paperKey;
    if (key) {
      const paper = this.papers.find((p) => p.key === key);
      if (paper) {
        const titleSpan = title.createEl("span");
        titleSpan.setText(paper.title ?? key);
      }
    }
    if (showLocal && this.progress.phase) {
      title.createEl("span", { text: ` · ${this.progress.phase}` });
    }

    if (showLocal) {
      const stopBtn = head.createEl("button", {
        cls: "pf-btn pf-btn-ghost",
        attr: { "data-pf-testid": "ocr-ws-stop" },
        text: t("ocr_ws_stop"),
      });
      stopBtn.addEventListener("click", () => this._stopBuild());
    } else {
      act.createDiv({ text: t("ocr_ws_history_detail") });
    }

    const track = act.createDiv({ cls: "pf-ocr-ws-progress-track" });
    const fill = track.createDiv({ cls: "pf-ocr-ws-progress-fill" });
    const pct =
      activity.total > 0
        ? Math.round((activity.current / activity.total) * 100)
        : 0;
    fill.style.transform = `scaleX(${pct / 100})`;

    const meta = act.createDiv({ cls: "pf-ocr-ws-progress-meta" });
    meta.createEl("span", {
      text: `${activity.current} / ${activity.total} papers`,
    });
    meta.createEl("span", { text: `${pct}%` });
    if (showLocal && this.progress.itemStatus) {
      meta.createEl("span", { text: this.progress.itemStatus });
    }
    if (showLocal) {
      act.createEl("div", {
        cls: "pf-bg-safe-hint",
        text: t("bg_safe_close_hint"),
      });
    }
  }

  private _renderShowingCount(
    el: HTMLElement,
    shown: number,
    total: number
  ): void {
    el.empty();
    const raw = (t("ocr_ws_showing") || "{count} of {total} papers").replace(
      /<\/?strong>/gi,
      ""
    );
    const tpl = raw.replace("{total}", String(total));
    const idx = tpl.indexOf("{count}");
    if (idx < 0) {
      el.textContent = tpl;
      return;
    }
    const before = tpl.slice(0, idx);
    const after = tpl.slice(idx + "{count}".length);
    const doc = el.ownerDocument || document;
    if (before) el.appendChild(doc.createTextNode(before));
    el.createEl("strong", { cls: "pf-tnum", text: String(shown) });
    if (after) el.appendChild(doc.createTextNode(after));
  }

  private _renderToolbar(container: HTMLElement): void {
    const filtered = this._filteredPapers();
    const versions = [
      ...new Set(this.papers.map((p) => p.pipelineVersion).filter(Boolean)),
    ]
      .sort()
      .reverse();

    const tb = container.createDiv({ cls: "pf-ocr-ws-toolbar" });
    const count = tb.createDiv({ cls: "pf-ocr-ws-toolbar-count" });
    this._renderShowingCount(count, filtered.length, this.papers.length);

    // Search input
    const searchField = tb.createDiv({ cls: "pf-ocr-ws-search" });
    const searchInput = searchField.createEl("input", {
      cls: "pf-ocr-ws-search-input",
      attr: {
        type: "text",
        placeholder:
          t("ocr_ws_search_placeholder") ||
          "Search papers by title, author, year...",
      },
    }) as HTMLInputElement;
    searchInput.value = this._searchQuery;
    searchInput.addEventListener("input", () => {
      this._searchQuery = searchInput.value;
      this.selectedKey = null;
      this.checkedKeys.clear();
      this._page = 1;
      clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => this._refreshTable(), 100);
    });
    searchInput.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        searchInput.value = "";
        this._searchQuery = "";
        this.selectedKey = null;
        this.checkedKeys.clear();
        this._page = 1;
        clearTimeout(this._searchTimer);
        this._refreshTable();
        searchInput.blur();
      }
    });
    const field = tb.createDiv({ cls: "pf-ocr-ws-field" });
    field.createEl("label", { text: t("ocr_ws_filter_status") });
    const select = field.createEl("select");
    for (const [val, label] of [
      ["all", t("ocr_ws_filter_all")],
      ["unprocessed", t("ocr_ws_filter_unprocessed")],
      ["review", t("ocr_ws_filter_review")],
      ["processed", t("ocr_ws_filter_processed")],
    ]) {
      const opt = select.createEl("option", {
        text: String(label),
        attr: { value: String(val) },
      });
      if (val === this.filter) opt.selected = true;
    }
    select.addEventListener("change", () => {
      this.filter = select.value as any;
      this.selectedKey = null;
      this.checkedKeys.clear();
      this._page = 1;
      this._refreshTable();
    });

    if (versions.length > 0) {
      const vf = tb.createDiv({ cls: "pf-ocr-ws-version-field" });
      for (const v of versions) {
        const chip = vf.createEl("button", {
          cls: `pf-ocr-ws-chip${this.versionFilter === v ? " pf-active" : ""}`,
          text: v.startsWith("v") ? v : `v${v}`,
        });
        chip.addEventListener("click", () => {
          this.versionFilter = this.versionFilter === v ? null : v;
          this.selectedKey = null;
          this.checkedKeys.clear();
          this._page = 1;
          this._refreshTable();
        });
      }
    }
  }

  private _filteredPapers(): OcrPaper[] {
    let list = this.papers;
    if (this.filter === "unprocessed")
      list = list.filter(
        (p) =>
          p.status === "pending" ||
          p.status === "nopdf" ||
          p.status === "pdf_missing" ||
          p.status === "needs_ocr" ||
          p.status === "needs_re_ocr" ||
          p.status === "local_rebuild" ||
          p.status === "update_available"
      );
    else if (this.filter === "review")
      list = list.filter((p) =>
        [
          "failed",
          "processing",
          "running",
          "queued",
          "unknown",
          "source_conflict",
          "source_unknown",
          "catalog_refresh_pending",
          "unconfirmed",
          "quality_warning",
          "blocked",
        ].includes(p.status)
      );
    else if (this.filter === "processed")
      list = list.filter((p) => p.status === "done");
    if (this.versionFilter)
      list = list.filter((p) => p.pipelineVersion === this.versionFilter);
    if (this._searchQuery.trim()) {
      const q = this._searchQuery.trim().toLowerCase();
      list = list.filter(
        (p) =>
          p.title.toLowerCase().includes(q) ||
          p.authors.toLowerCase().includes(q) ||
          p.year.toLowerCase().includes(q) ||
          p.key.toLowerCase().includes(q)
      );
    }
    return list;
  }

  /** #126 PR D: the slice of filtered papers rendered on the current page. */
  private _currentPagePapers(filtered: OcrPaper[]): OcrPaper[] {
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (this._page > totalPages) this._page = totalPages;
    if (this._page < 1) this._page = 1;
    const start = (this._page - 1) * PAGE_SIZE;
    return filtered.slice(start, start + PAGE_SIZE);
  }

  private _renderPagination(
    container: HTMLElement,
    filtered: OcrPaper[]
  ): void {
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (totalPages <= 1) return;
    const bar = container.createDiv({ cls: "pf-ocr-ws-pagination" });
    const prev = bar.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: "‹",
      attr: {
        "aria-label": t("ocr_ws_pagination_previous"),
        title: t("ocr_ws_pagination_previous"),
      },
    });
    prev.disabled = this._page <= 1;
    prev.addEventListener("click", () => {
      this._page = Math.max(1, this._page - 1);
      this._refreshTable();
    });
    const info = bar.createEl("span", {
      attr: { "aria-live": "polite" },
      text: `${this._page} / ${totalPages}`,
    });
    const next = bar.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: "›",
      attr: {
        "aria-label": t("ocr_ws_pagination_next"),
        title: t("ocr_ws_pagination_next"),
      },
    });
    next.disabled = this._page >= totalPages;
    next.addEventListener("click", () => {
      this._page = Math.min(totalPages, this._page + 1);
      this._refreshTable();
    });
  }

  private _renderTable(container: HTMLElement): void {
    const filtered = this._filteredPapers();
    const vp = container.createDiv({ cls: "pf-ocr-ws-viewport" });
    this._buildTableBody(vp, this._currentPagePapers(filtered));
    this._renderPagination(container, filtered);
  }

  private _buildTableBody(vp: HTMLElement, page: OcrPaper[]): void {
    if (page.length === 0) {
      // "No OCR data" is the wrong story when the library itself is empty or
      // a filter hides everything: say which one it is and offer the next step.
      const total = this.papers.length;
      const empty = vp.createDiv({ cls: "pf-ocr-ws-empty pf-visible" });
      if (total === 0) {
        empty.createEl("p", { text: t("ocr_ws_empty_no_papers") });
        empty.createEl("p", {
          cls: "caption",
          text: t("ocr_ws_empty_hint"),
        });
        const btn = empty.createEl("button", {
          cls: "pf-action-btn",
          text: t("ocr_ws_open_dashboard"),
        });
        btn.addEventListener("click", () => {
          void PaperForgeStatusView.open(this.plugin);
        });
      } else {
        empty.createEl("p", { text: t("ocr_ws_empty_no_match") });
        empty.createEl("p", {
          cls: "caption",
          text: t("ocr_ws_empty_clear_filters"),
        });
        const btn = empty.createEl("button", {
          cls: "pf-action-btn",
          text: t("ocr_ws_clear_filters"),
        });
        btn.addEventListener("click", () => {
          this.filter = "all";
          this.versionFilter = null;
          this._searchQuery = "";
          this.selectedKey = null;
          this.checkedKeys.clear();
          this._page = 1;
          this._render();
        });
      }
      return;
    }
    const table = vp.createEl("table", { cls: "pf-ocr-ws-table" });
    this._buildTableHead(table);
    this._buildTableRows(table, page);
  }

  private _buildTableHead(table: HTMLTableElement): void {
    const thead = table.createEl("thead");
    const hr = thead.createEl("tr");
    hr.createEl("th", { cls: "pf-ocr-ws-col-check" }).createEl(
      "input",
      { attr: { type: "checkbox" } },
      (cb: HTMLInputElement) => {
        cb.addEventListener("change", () => {
          // #126 PR D: select-all means only the VISIBLE page.
          const current = this._currentPagePapers(this._filteredPapers());
          if (cb.checked) {
            current.forEach((p) => this.checkedKeys.add(p.key));
          } else {
            current.forEach((p) => this.checkedKeys.delete(p.key));
          }
          this._refreshTable();
        });
      }
    );
    hr.createEl("th", {
      cls: "pf-ocr-ws-col-paper",
      text: t("ocr_ws_col_title"),
    });
    hr.createEl("th", {
      cls: "pf-ocr-ws-col-status",
      text: t("ocr_ws_col_status"),
    });
    hr.createEl("th", {
      cls: "pf-ocr-ws-col-version",
      text: t("ocr_ws_col_version"),
    });
    hr.createEl("th", {
      cls: "pf-ocr-ws-col-date",
      text: t("ocr_ws_col_lastrun"),
    });
    hr.createEl("th", { cls: "pf-ocr-ws-col-action" });
  }

  private _buildTableRows(table: HTMLTableElement, page: OcrPaper[]): void {
    const tbody = table.createEl("tbody");
    // #126 PR D: precompute the max pipeline version once — the per-row
    // `papers.find(...)` comparison was O(n²) on the main thread.
    const maxVersion = this.papers.reduce(
      (max, p) => (p.pipelineVersion > max ? p.pipelineVersion : max),
      ""
    );
    for (const paper of page) {
      const versionBehind = Boolean(
        paper.pipelineVersion && maxVersion > paper.pipelineVersion
      );
      const rowCls = [
        versionBehind ? "pf-update" : "",
        paper.key === this.selectedKey ? "is-selected" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const tr = tbody.createEl("tr", {
        cls: rowCls,
        attr: { "data-paper-key": paper.key },
      });
      tr.addEventListener("click", (e) => {
        if ((e.target as HTMLElement).tagName === "INPUT") return;
        this.selectedKey = paper.key === this.selectedKey ? null : paper.key;
        this._refreshTable();
      });

      const tdCheck = tr.createEl("td", { cls: "pf-ocr-ws-col-check" });
      tdCheck.createEl(
        "input",
        { attr: { type: "checkbox" } },
        (cb: HTMLInputElement) => {
          cb.checked = this.checkedKeys.has(paper.key);
          cb.addEventListener("change", () => {
            if (cb.checked) this.checkedKeys.add(paper.key);
            else this.checkedKeys.delete(paper.key);
            this._refreshTable();
          });
        }
      );

      const tdPaper = tr.createEl("td", { cls: "pf-ocr-ws-col-paper" });
      tdPaper.createDiv({ cls: "pf-ocr-ws-paper-title", text: paper.title });
      if (paper.authors || paper.year) {
        const meta = tdPaper.createDiv({ cls: "pf-ocr-ws-paper-meta" });
        if (paper.authors) {
          const first = paper.authors.split(",")[0].trim();
          const etAl = paper.authors.includes(",") ? " et al." : "";
          meta.createEl("span", {
            cls: "pf-ocr-ws-meta-author",
            text: first + etAl,
          });
        }
        if (paper.year) {
          meta.createEl("span", {
            cls: "pf-ocr-ws-meta-year",
            text: paper.year,
          });
        }
      }

      const tdStatus = tr.createEl("td", { cls: "pf-ocr-ws-col-status" });
      tdStatus.createEl("span", {
        cls: `pf-ocr-ws-status pf-${statusClass(paper.status)}`,
        text: statusLabel(paper.status),
      });

      const tdVer = tr.createEl("td", { cls: "pf-ocr-ws-col-version" });
      tdVer.createEl("span", {
        cls: "pf-ocr-ws-version",
        text: paper.pipelineVersion || "\u2014",
      });

      const tdDate = tr.createEl("td", { cls: "pf-ocr-ws-col-date" });
      tdDate.setText(paper.lastRun ? paper.lastRun.slice(0, 10) : "\u2014");

      const tdAction = tr.createEl("td", { cls: "pf-ocr-ws-col-action" });
      const previewBtn = tdAction.createEl("button", {
        cls: "pf-btn pf-btn-secondary",
        attr: { "data-pf-testid": "ocr-open-fulltext" },
        text: t("ocr_ws_btn_preview"),
      });
      previewBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this._openFulltext(paper.key);
      });
    }
  }

  private _requestOcrRun(keys: string[], mode: OcrMode): void {
    keys = [...keys];
    if (!keys.length || keys.some((key) => !key.trim())) {
      new Notice(t("ocr_scope_empty"));
      return;
    }
    if (this._planIncomplete) {
      new Notice(t("ocr_plan_incomplete"), 6000);
      return;
    }
    const byKey = new Map(this.papers.map((p) => [p.key, p]));
    const blocked = keys.filter((k) => {
      const p = byKey.get(k);
      return p ? paperBlocksRun(p, mode === "redo" ? "redo" : "run") : false;
    });
    if (blocked.length > 0) {
      const first = byKey.get(blocked[0]);
      new Notice(
        (t("ocr_state_blocked_dispatch") || "")
          .replace("{keys}", blocked.slice(0, 3).join(", "))
          .replace(
            "{reason}",
            first?.upgradeReason || first?.upgradeState || first?.status || ""
          ),
        6000
      );
      keys = keys.filter((k) => !blocked.includes(k));
      if (keys.length === 0) return;
    }
    const descriptor = this.actionDescriptors.get("ocr.run");
    if (!descriptor) {
      this._ensureActionDescriptor("ocr.run");
      return;
    }
    if (descriptor.availability !== "available") {
      new Notice(
        descriptor.availability_reason ||
          t("ocr_ws_re_extract_disabled_body") ||
          "OCR is unavailable"
      );
      return;
    }
    if (mode === "redo" || descriptor.confirmation === "required") {
      new PaperForgeConfirmModal(
        this.app,
        {
          title:
            mode === "redo"
              ? t("ocr_ws_detail_re_extract")
              : t("ocr_run_confirm_title"),
          effectLabel: `${t("ocr_scope_papers")} (${keys.length}): ${keys.join(", ")}. ${t("ocr_run_confirm_body")}`,
        },
        () => {
          void this._runOcrAction("ocr.run", keys, mode);
        }
      ).open();
      return;
    }
    void this._runOcrAction("ocr.run", keys, mode);
  }

  private _renderBatchBar(container: HTMLElement): void {
    this._ensureActionDescriptor("ocr.run");
    this._ensureActionDescriptor("ocr.rebuild_derived");
    const selected = this.papers.filter((p) => this.checkedKeys.has(p.key));
    const runnableSelected = selected.filter((p) => !paperBlocksRun(p));
    const rebuildableSelected = selected.filter((p) => !paperBlocksRebuild(p));
    const redoSelected = selected.filter(
      (paper) =>
        (paper.upgradeState === "needs_re_ocr" ||
          paper.canRedo ||
          paper.recommendedAction === "redo") &&
        !paperBlocksRun(paper, "redo")
    );
    const bar = container.createDiv({ cls: "pf-ocr-ws-batchbar" });

    const sel = bar.createDiv({ cls: "pf-ocr-ws-selection" });
    if (selected.length === 0) {
      sel.createEl("strong", { text: t("ocr_ws_none_selected") });
      sel.createEl("span", { text: t("ocr_ws_select_hint") });
    } else {
      sel.createEl("strong", {
        text: t("ocr_ws_selected").replace("{count}", String(selected.length)),
      });
    }

    const actions = bar.createDiv({ cls: "pf-ocr-ws-batch-actions" });
    const processBtn = actions.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: t("ocr_ws_btn_process_selected"),
    });
    processBtn.title = this._actionAvailabilityTitle(
      "ocr.run",
      t("ocr_ws_tooltip_process")
    );
    processBtn.disabled =
      this._planIncomplete ||
      runnableSelected.length === 0 ||
      !this._isActionAvailable("ocr.run");
    processBtn.addEventListener("click", () =>
      this._requestOcrRun(
        runnableSelected.map((paper) => paper.key),
        "run"
      )
    );

    if (redoSelected.length > 0) {
      const redoBtn = actions.createEl("button", {
        cls: "pf-btn pf-btn-warning",
        attr: { "data-pf-testid": "ocr-ws-re-extract-selected" },
        text: `${t("ocr_ws_detail_re_extract")} (${redoSelected.length})`,
      });
      redoBtn.title = this._actionAvailabilityTitle(
        "ocr.run",
        t("ocr_ws_tooltip_reextract")
      );
      redoBtn.disabled =
        this._planIncomplete || !this._isActionAvailable("ocr.run");
      redoBtn.addEventListener("click", () =>
        this._requestOcrRun(
          redoSelected.map((paper) => paper.key),
          "redo"
        )
      );
    }

    const rebuildBtn = actions.createEl("button", {
      cls: "pf-btn pf-btn-warning",
      attr: { "data-pf-testid": "ocr-ws-rebuild-selected" },
      text: t("ocr_ws_btn_rebuild_selected"),
    });
    rebuildBtn.title = this._actionAvailabilityTitle(
      "ocr.rebuild_derived",
      t("ocr_ws_tooltip_rebuild")
    );
    rebuildBtn.disabled =
      this._planIncomplete ||
      rebuildableSelected.length === 0 ||
      !this._isActionAvailable("ocr.rebuild_derived");
    rebuildBtn.addEventListener("click", () =>
      this._runRebuild(rebuildableSelected.map((paper) => paper.key))
    );
    if (this._planIncomplete) {
      bar.createEl("span", {
        cls: "pf-ocr-ws-selection",
        text: t("ocr_plan_incomplete"),
        attr: { "data-pf-testid": "ocr-ws-plan-incomplete" },
      });
    }
  }

  private _renderDetail(container: HTMLElement): void {
    const paper = this.papers.find((p) => p.key === this.selectedKey);
    if (!paper) return;

    const detail = container.createDiv({ cls: "pf-ocr-ws-detail pf-open" });
    const card = detail.createDiv({ cls: "pf-ocr-ws-detail-card" });

    const head = card.createDiv({ cls: "pf-ocr-ws-detail-head" });
    const left = head.createDiv({});
    left.createEl("h2", { text: paper.title });
    left.createEl("span", {
      cls: `pf-ocr-ws-status pf-${statusClass(paper.status)}`,
      text: statusLabel(paper.status),
    });

    const closeBtn = head.createEl("button", {
      cls: "pf-btn pf-btn-ghost",
      text: t("ocr_ws_close"),
    });
    closeBtn.addEventListener("click", () => {
      this.selectedKey = null;
      this._refreshTable();
    });

    if (paper.status === "failed" || paper.status === "done_incomplete") {
      const isZh = t("nav_close") === "关闭";
      const isIncomplete = paper.status === "done_incomplete";
      const reasonWhat = isIncomplete
        ? isZh
          ? `「${paper.title}」仅生成了部分结构化内容（可能存在缺页或图表块未对齐）。`
          : `"${paper.title}" finished with incomplete structured blocks.`
        : isZh
          ? `「${paper.title}」在 OCR 解析流程中失败，未能生成可用的结构化正文。`
          : `"${paper.title}" failed during OCR extraction before structured blocks were produced.`;
      const detailErr = renderErrorAnatomy(card, {
        whatHappened: reasonWhat,
        impact: isZh
          ? "原始 PDF 文件完好无损；该篇文献暂不参与全文混合检索，其余文献不受影响。"
          : "The source PDF is untouched; only this paper is excluded from fulltext search.",
        nextStep: isZh
          ? "建议先点击下方「重新提取」重试；若持续超时请在设置 → OCR 引擎检查接口或密钥状态。"
          : "Click Re-extract below to retry, or verify your OCR provider configuration in Settings.",
        impactLabel: t("problem_impact") || "影响：",
        nextLabel: t("problem_next") || "建议：",
      });
      if (
        this._isActionAvailable("ocr.run") &&
        !paperBlocksRun(paper, "redo")
      ) {
        const retryBtn = detailErr.createEl("button", {
          cls: "pf-btn pf-btn-primary",
          text: isZh ? "重新提取" : "Re-extract",
          attr: { type: "button", "data-pf-testid": "ocr-ws-error-reextract" },
        });
        retryBtn.title = paper.upgradeReason || statusLabel(paper.status);
        retryBtn.addEventListener("click", () =>
          this._requestOcrRun([paper.key], "redo")
        );
      }
    }

    // Fact grid
    const grid = card.createDiv({ cls: "pf-ocr-ws-detail-grid" });
    this._addFact(
      grid,
      t("ocr_ws_fact_version"),
      paper.pipelineVersion || "\u2014"
    );
    this._addFact(
      grid,
      t("ocr_ws_fact_last_run"),
      paper.lastRun ? paper.lastRun.slice(0, 10) : "\u2014"
    );
    this._addFact(grid, t("ocr_ws_fact_authors"), paper.authors || "\u2014");
    this._addFact(grid, t("ocr_ws_fact_year"), paper.year || "\u2014");
    this._addFact(grid, t("ocr_ws_fact_pages"), paper.pages || "\u2014");
    this._addFact(
      grid,
      t("ocr_ws_fact_backups"),
      paper.backupCount > 0 ? String(paper.backupCount) : "\u2014"
    );

    // Action buttons
    const actions = card.createDiv({ cls: "pf-ocr-ws-detail-actions" });
    const fulltextBtn = actions.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: t("ocr_ws_detail_view_fulltext"),
    });
    fulltextBtn.addEventListener("click", () => {
      void this._openFulltext(paper.key);
    });
    this._ensureActionDescriptor("ocr.run");
    const redo =
      (paper.upgradeState === "needs_re_ocr" ||
        paper.canRedo ||
        paper.recommendedAction === "redo") &&
      !paperBlocksRun(paper, "redo");
    const runBtn = actions.createEl("button", {
      cls: `pf-btn ${redo ? "pf-btn-warning" : "pf-btn-secondary"}`,
      text: redo
        ? t("ocr_ws_detail_re_extract")
        : paper.upgradeAction === "resume" || paper.upgradeAction === "download"
          ? t("ocr_ws_recover_job")
          : t("ocr_ws_detail_run"),
    });
    // resume/download papers resume their original job via ordinary run;
    // redo would mint a fresh upload, so fall back to run mode for them.
    const runMode = redo ? "redo" : "run";
    runBtn.title = paperBlocksRun(paper, runMode)
      ? paper.upgradeReason || statusLabel(paper.status)
      : this._actionAvailabilityTitle(
          "ocr.run",
          runMode === "redo"
            ? t("ocr_ws_tooltip_reextract")
            : t("ocr_ws_tooltip_process")
        );
    runBtn.disabled =
      this._planIncomplete ||
      paperBlocksRun(paper, runMode) ||
      !this._isActionAvailable("ocr.run");
    runBtn.addEventListener("click", () =>
      this._requestOcrRun([paper.key], runMode)
    );

    // Restore backup — Python authority: manifest entries, legacy backup
    // recognition, canonical artifact paths. The UI only renders the DTOs.
    const restoreBtn = actions.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: t("ocr_ws_restore_checking") || "Checking versions…",
    });
    restoreBtn.disabled = true;
    const restoreKey = paper.key;
    const restoreClient = this._getClient();
    const openRestore = async () => {
      if (!restoreClient) {
        new Notice(t("runtime_not_available") || "Environment unavailable");
        return;
      }
      try {
        const show = await restoreClient.versionsShow(restoreKey);
        if (show.versions.length > 0) {
          new VersionRestoreModal(
            this.app,
            restoreKey,
            show.versions,
            show.current_label,
            show.current_path,
            (label) => restoreClient.versionsRestore(restoreKey, label),
            () => {
              this._loadPapers().then(() => {
                if (!this._closed) this._render();
              });
            },
            () => restoreClient.versionsResetLive(restoreKey)
          ).open();
          return;
        }
        const backups = await restoreClient.versionsBackups(restoreKey);
        if (backups.length === 0) {
          new Notice(t("ocr_ws_restore_unavailable"));
          return;
        }
        new VersionRestoreModal(
          this.app,
          restoreKey,
          backups,
          "",
          show.current_path,
          (label) => restoreClient.versionsRestore(restoreKey, label),
          () => {
            this._loadPapers().then(() => this._render());
          },
          () => restoreClient.versionsResetLive(restoreKey)
        ).open();
      } catch (err: any) {
        new Notice(
          t("ocr_ws_history_failed").replace("{detail}", formatHumanError(err)),
          6000
        );
      }
    };
    void (async () => {
      if (!restoreClient) return;
      try {
        const show = await restoreClient.versionsShow(restoreKey);
        const hasFormal = show.versions.length > 0;
        const hasLegacy = hasFormal
          ? false
          : (await restoreClient.versionsBackups(restoreKey)).length > 0;
        const available = hasFormal || hasLegacy;
        if (this.selectedKey !== restoreKey) return; // race protection
        restoreBtn.disabled = !available;
        restoreBtn.setText(
          t("ocr_ws_detail_restore_backup") || "Restore Backup"
        );
        if (!available) {
          restoreBtn.title =
            t("ocr_ws_restore_unavailable") || "No backup versions available";
        }
      } catch {
        // leave the button disabled (fail closed)
      }
    })();
    restoreBtn.addEventListener("click", () => void openRestore());

    // Single-paper rebuild is routed through the backend action descriptor.
    this._ensureActionDescriptor("ocr.rebuild_derived");
    const rebuildBtn = actions.createEl("button", {
      cls: "pf-btn pf-btn-warning",
      text: t("ocr_ws_detail_rebuild") || "Rebuild this paper",
    });
    rebuildBtn.title = paperBlocksRebuild(paper)
      ? paper.upgradeReason || statusLabel(paper.status)
      : t("ocr_ws_tooltip_rebuild");
    rebuildBtn.disabled =
      this._planIncomplete ||
      paperBlocksRebuild(paper) ||
      !this._isActionAvailable("ocr.rebuild_derived");
    rebuildBtn.addEventListener("click", () => {
      this._runRebuild([paper.key]);
    });
  }

  private _addFact(grid: HTMLElement, label: string, value: string): void {
    const fact = grid.createDiv({ cls: "pf-ocr-ws-fact" });
    fact.createEl("dt", { text: label });
    fact.createEl("dd", { text: value });
  }

  /* ── Actions ── */

  private _runningMode: OcrMode | null = null;

  private async _runOcrAction(
    actionId: OcrActionId,
    keys: string[],
    mode: OcrMode = actionId === "ocr.rebuild_derived" ? "rebuild" : "run"
  ): Promise<void> {
    keys = [...keys];
    if (!keys.length || keys.some((key) => !key.trim())) {
      new Notice(t("ocr_scope_empty"));
      return;
    }
    if (this._planIncomplete) {
      new Notice(t("ocr_plan_incomplete"), 6000);
      return;
    }
    const byKey = new Map(this.papers.map((p) => [p.key, p]));
    const blocks =
      actionId === "ocr.run"
        ? (p: OcrPaper) => paperBlocksRun(p, mode === "redo" ? "redo" : "run")
        : paperBlocksRebuild;
    const blockedPapers = keys
      .map((k) => byKey.get(k))
      .filter((p) => p && blocks(p));
    if (blockedPapers.length > 0) {
      new Notice(
        (t("ocr_state_blocked_dispatch") || "")
          .replace(
            "{keys}",
            blockedPapers
              .slice(0, 3)
              .map((p) => p!.key)
              .join(", ")
          )
          .replace(
            "{reason}",
            blockedPapers[0]!.upgradeReason ||
              blockedPapers[0]!.upgradeState ||
              blockedPapers[0]!.status
          ),
        6000
      );
      keys = keys.filter((k) => {
        const p = byKey.get(k);
        return !p || !blocks(p);
      });
      if (keys.length === 0) return;
    }
    const client = this._getClient();
    if (!client) {
      new Notice(t("runtime_not_available") || "Environment unavailable");
      return;
    }
    if (this.running || client.isOperationActive()) {
      new Notice(t("ocr_already_running") || "OCR is already running");
      return;
    }

    this._runningMode = mode;
    this.running = true;
    this.progress = {
      current: 0,
      total: keys.length,
      paperKey: "",
      phase: "",
      itemStatus: "",
    };
    this._render();

    const request: ActionRequest = {
      action_id: actionId,
      scope: { kind: "papers", keys },
      confirm: actionId === "ocr.run" ? actionId : undefined,
      redo: mode === "redo",
    };
    let sawCancelled = false;
    try {
      const result = await client.runAction(request, {
        onEvent: (event) => {
          if (event.event === "cancelled") sawCancelled = true;
          // F-12: gate late-streaming renders on closed view.
          if (this._closed) return;
          if (
            event.event === "start" ||
            event.event === "phase" ||
            event.event === "progress" ||
            event.event === "item_result"
          ) {
            this.progress = {
              current: Number(event.current ?? this.progress.current),
              total: Number(event.total ?? this.progress.total),
              paperKey: String(event.item_id ?? this.progress.paperKey),
              phase:
                event.event === "phase"
                  ? String(event.phase ?? event.operation)
                  : this.progress.phase,
              itemStatus:
                event.event === "item_result"
                  ? String(event.status ?? "")
                  : this.progress.itemStatus,
            };
            this._render();
          }
        },
      });
      this.actionDescriptors.delete(actionId);

      this._runningMode = null;
      this.running = false;
      const payloadStatus =
        typeof result.payload?.status === "string" ? result.payload.status : "";
      if (result.ok) {
        new Notice(t("ocr_rebuild_complete") || "Operation completed");
      } else if (
        result.cancelled ||
        sawCancelled ||
        payloadStatus === "cancelled"
      ) {
        new Notice(t("ocr_stopped_notice") || "Operation cancelled");
      } else {
        const payload = (result.payload ?? {}) as {
          availability_reason?: unknown;
          error?: { code?: unknown; message?: unknown } | null;
          data?: {
            blocked_keys?: unknown;
            pending_keys?: unknown;
            failed_keys?: unknown;
          } | null;
        };
        const errCode =
          payload.error && typeof payload.error.code === "string"
            ? payload.error.code
            : null;
        const errMessage =
          payload.error && typeof payload.error.message === "string"
            ? payload.error.message
            : null;
        // Existing safe typed structured errors first: backend machine
        // code/message carry the actionable distinction (blocked credential
        // vs failed content vs pending poll).  availability_reason is only
        // a preflight fallback; exit code alone never explains a rejection.
        // No raw logs, argv, or secret-bearing payload fields are surfaced.
        const blockedKeys = Array.isArray(payload.data?.blocked_keys)
          ? payload.data.blocked_keys.map(String).slice(0, 3).join(", ")
          : "";
        const failedKeys = Array.isArray(payload.data?.failed_keys)
          ? payload.data.failed_keys.map(String).slice(0, 3).join(", ")
          : "";
        const reason =
          errCode === "OCR_UPLOAD_FAILED" && blockedKeys
            ? `${errMessage ?? "OCR blocked — check credentials and source files before retry"} (${blockedKeys})`
            : errCode === "OCR_RESULT_INVALID" && failedKeys
              ? `${errMessage ?? "OCR failed"} (${failedKeys})`
              : (errMessage ??
                (typeof payload.availability_reason === "string"
                  ? payload.availability_reason
                  : `exit code ${result.exitCode}`));
        new Notice(
          (t("ocr_error_notice") || "OCR error") + ": " + reason,
          8000
        );
      }
      // The mutation settled: drop the cached paper snapshot first so
      // readback cannot resurrect the pre-run statuses — the minimal
      // invalidation seam (client epoch bump, no extra fetch here).
      client.invalidateCache();
      const settingsTab = (this.plugin as any)?._settingTab;
      if (
        settingsTab &&
        typeof settingsTab._refreshAllReadModels === "function"
      ) {
        settingsTab._refreshAllReadModels();
      }
      await this._loadPapers();
      this._render();
    } catch (err) {
      this.actionDescriptors.delete(actionId);
      this.running = false;
      this._runningMode = null;
      new Notice(
        (t("ocr_error_notice") || "OCR error") +
          ": " +
          (err instanceof Error ? err.message : String(err)),
        8000
      );
      this._render();
    }
  }

  private _runRebuild(keys: string[]): void {
    void this._runOcrAction("ocr.rebuild_derived", keys, "rebuild");
  }

  private _stopBuild(): void {
    const client = this._getClient();
    if (!client || !client.isOperationActive()) {
      new Notice(
        t("ocr_stopped_notice") || "No local operation active to stop"
      );
      return;
    }
    try {
      client.cancelActiveOperation();
    } catch {
      new Notice(t("ocr_cancel_failed") || "Could not stop the task.", 6000);
      return;
    }
    this.progress.itemStatus =
      t("ocr_stopping_notice") || "Stopping operation...";
    new Notice(t("ocr_stopping_notice") || "Stopping operation...");
    this._render();
  }

  /**
   * Open a paper's fulltext using ONLY the Python-returned vault-relative
   * path (step 6 item 6: the UI never constructs canonical artifact paths;
   * a missing path fails closed).
   */
  private async _openFulltext(key: string): Promise<void> {
    const paper = this.papers.find((p) => p.key === key);
    const rel = (paper?.fulltextPath ?? "").replace(/\\/g, "/");
    if (!rel) {
      new Notice(t("ocr_ws_fulltext_not_found") || "Fulltext not found");
      return;
    }
    const file = !rel.startsWith(".")
      ? this.app.vault.getAbstractFileByPath(rel)
      : null;
    if (file instanceof TFile) {
      const workspace = this.app.workspace;
      const leaf = workspace.getLeaf();
      try {
        await leaf.openFile(file);
        await workspace.revealLeaf(leaf);
        workspace.setActiveLeaf(leaf, { focus: true });
      } catch {
        traceConsoleError({
          op: "ocr.fulltext.open",
          stage: "local",
          code: "backend_error",
          exitCode: null,
        });
        new Notice(
          t("ocr_ws_fulltext_open_failed") || "Unable to open fulltext",
          8000
        );
      }
      return;
    }
    if (!rel.startsWith(".")) {
      new Notice(
        t("ocr_ws_fulltext_not_found") || "Fulltext not found in vault"
      );
      return;
    }
    const client = this._getClient();
    if (!client) {
      new Notice(t("runtime_not_available") || "Environment unavailable");
      return;
    }
    try {
      const preview = await client.readDiagnosticFulltext(key);
      new DiagnosticFulltextPreviewModal(
        this.app,
        key,
        preview.content,
        preview.truncated,
        preview.total_lines
      ).open();
    } catch {
      traceConsoleError({
        op: "ocr.fulltext.open",
        stage: "local",
        code: "backend_error",
        exitCode: null,
      });
      new Notice(
        t("ocr_ws_fulltext_open_failed") || "Unable to load diagnostic preview",
        8000
      );
    }
  }
}

/** Read-only OCR markdown preview for internal `.paperforge/` storage. */
class DiagnosticFulltextPreviewModal extends Modal {
  constructor(
    app: Modal["app"],
    private readonly paperKey: string,
    private readonly content: string,
    private readonly truncated: boolean,
    private readonly totalLines: number
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pf-diag-fulltext-modal");
    contentEl.createEl("h3", {
      text: `${t("ocr_diag_preview_title") || "OCR Quality Preview (Read-Only)"} — ${this.paperKey}`,
    });
    contentEl.createDiv({
      cls: "pf-diag-fulltext-banner",
      text:
        t("ocr_diag_preview_banner") ||
        "Read-only internal OCR output inside .paperforge/. For reading & highlighting, use the PDF Annotator.",
    });
    if (this.truncated) {
      contentEl.createEl("p", {
        cls: "caption",
        text: `Showing leading preview (${this.totalLines} lines total).`,
      });
    }
    contentEl.createEl("pre", {
      cls: "pf-diag-fulltext-pre",
      text: this.content,
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/* ── Helpers ── */

function statusClass(status: string): string {
  if (status === "done") return "done";
  if (status === "quality_warning") return "done-degraded";
  if (status === "source_conflict" || status === "pdf_missing") return "failed";
  if (status === "update_available") return "update";
  if (status === "done_degraded") return "done-degraded";
  if (status === "done_incomplete") return "done-incomplete";
  if (status === "failed" || status === "error" || status === "fatal_error")
    return "failed";
  return "pending";
}

/* ── Version Restore Modal ── */

function statusLabel(status: string): string {
  if (status === "done") return t("ocr_ws_status_done") || "Processed";
  if (status === "update_available")
    return t("ocr_ws_status_update") || "Update available";
  if (status === "done_degraded")
    return t("ocr_ws_status_degraded") || "Partial";
  if (status === "done_incomplete")
    return t("ocr_ws_status_incomplete") || "Incomplete";
  if (status === "failed" || status === "error" || status === "fatal_error")
    return t("ocr_ws_status_failed") || "Failed";
  if (status === "retryable_error") return t("ocr_ws_status_error") || "Error";
  if (status === "processing" || status === "running")
    return t("ocr_ws_status_processing") || "Processing";
  if (status === "queued") return t("ocr_ws_status_queued") || "Queued";
  if (status === "blocked") return t("ocr_ws_status_blocked") || "Blocked";
  if (status === "nopdf") return t("ocr_ws_status_nopdf") || "No PDF";
  if (status === "pdf_missing")
    return t("ocr_ws_status_pdf_missing") || "PDF file missing";
  if (status === "source_conflict")
    return t("ocr_ws_status_source_conflict") || "Source conflict";
  if (status === "source_unknown")
    return t("ocr_ws_status_source_unknown") || "Source unverified";
  if (status === "catalog_refresh_pending")
    return (
      t("ocr_ws_status_catalog_refresh_pending") ||
      "Local index refresh pending"
    );
  if (status === "unconfirmed")
    return t("ocr_ws_status_unconfirmed") || "Awaiting confirmation";
  if (status === "local_rebuild")
    return t("ocr_ws_status_local_rebuild") || "Local rebuild";
  if (status === "quality_warning")
    return t("ocr_ws_status_quality_warning") || "Quality warning";
  if (status === "needs_re_ocr")
    return t("ocr_ws_status_needs_re_ocr") || "Re-OCR needed";
  if (status === "needs_ocr") return t("ocr_ws_status_pending") || "Pending";
  if (status === "unknown") return t("ocr_ws_status_unknown") || "Unknown";
  return t("ocr_ws_status_pending") || "Pending";
}

/* ── Version Restore Modal ── */

interface VersionEntry {
  label: string;
  created_at: string;
  source: string;
  renderer_version?: string;
  fulltext_size: number;
}

export class VersionRestoreModal extends Modal {
  private versions: VersionEntryDTO[];
  private currentLabel: string;
  private paperKey: string;
  private currentPath: string;
  private restore: (
    label: string
  ) => ReturnType<PaperForgeClient["versionsRestore"]>;
  private resetLive:
    | (() => ReturnType<PaperForgeClient["versionsResetLive"]>)
    | null;
  private restoreFeedback: string | null = null;
  private selectedIdx: number = 0;
  private onRestored: (() => void) | null;
  private contentCache: Map<string, string> = new Map();
  private mdComponent: Component;

  constructor(
    app: any,
    paperKey: string,
    versions: VersionEntryDTO[],
    currentLabel: string,
    currentPath: string,
    restore: (label: string) => ReturnType<PaperForgeClient["versionsRestore"]>,
    onRestored?: () => void,
    resetLive?: () => ReturnType<PaperForgeClient["versionsResetLive"]>,
    previewContentByLabel?: Record<string, string>
  ) {
    super(app);
    this.paperKey = paperKey;
    this.versions = versions;
    this.currentLabel = currentLabel;
    this.currentPath = currentPath;
    this.restore = restore;
    this.resetLive = resetLive ?? null;
    this.onRestored = onRestored ?? null;
    this.mdComponent = new Component();
    this.mdComponent.load();
    if (previewContentByLabel) {
      for (const [k, v] of Object.entries(previewContentByLabel)) {
        this.contentCache.set(k, v);
      }
      if (currentLabel && previewContentByLabel[currentLabel]) {
        this.contentCache.set(
          "__current__",
          previewContentByLabel[currentLabel]
        );
      }
    }
  }

  /** Presentation only: read the Python-returned canonical artifact path. */
  private getContent(label: string): string {
    const cached = this.contentCache.get(label);
    if (cached !== undefined) return cached;
    try {
      const entry = this.versions.find((v) => v.label === label);
      const fp = entry?.source_path ?? "";
      if (fp && fs.existsSync(fp)) {
        const text = fs.readFileSync(fp, "utf-8");
        this.contentCache.set(label, text);
        return text;
      }
    } catch {}
    this.contentCache.set(label, "");
    return "";
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("paperforge-modal");
    try {
      // Only widen the inner .modal, NOT .modal-container (which is fullscreen overlay)
      const innerModal = contentEl.closest(".modal") as HTMLElement;
      if (innerModal) innerModal.classList.add("pf-modal-wide");
    } catch {}

    // Cache current render content (Python-returned canonical path)
    try {
      if (this.currentPath && fs.existsSync(this.currentPath)) {
        this.contentCache.set(
          "__current__",
          fs.readFileSync(this.currentPath, "utf-8")
        );
      }
    } catch {}

    this.renderAll();
  }

  private renderAll() {
    const { contentEl } = this;
    contentEl.empty();
    if (this.restoreFeedback) {
      contentEl.createEl("p", {
        cls: "pf-version-restore-status",
        text: this.restoreFeedback,
        attr: { role: "alert" },
      });
    }

    const layout = contentEl.createDiv({ cls: "pf-vr-layout" });
    const sidebar = layout.createDiv({ cls: "pf-vr-sidebar" });
    const preview = layout.createDiv({ cls: "pf-vr-preview" });

    // ── Sidebar ──
    sidebar.createEl("div", {
      cls: "pf-vr-sidebar-title",
      text: t("ocr_ws_restore_versions") || "Versions",
    });
    const timeline = sidebar.createDiv({ cls: "pf-vr-timeline" });
    this.versions.forEach((ver, i) => {
      const date = new Date(ver.created_at).toLocaleDateString();
      const entry = timeline.createDiv({
        cls:
          "pf-vr-entry" +
          (i === this.selectedIdx ? " pf-vr-entry--active" : "") +
          (ver.label === this.currentLabel ? " pf-vr-entry--current" : ""),
        attr: { "data-idx": String(i) },
      });
      entry.createEl("span", { cls: "pf-vr-entry-label", text: ver.label });
      entry.createEl("span", { cls: "pf-vr-entry-date", text: date });
      if (ver.label === this.currentLabel)
        entry.createEl("span", {
          cls: "pf-vr-entry-badge",
          text: t("ocr_ws_restore_current") || "current",
        });
      entry.addEventListener("click", () => {
        this.selectedIdx = i;
        this.renderAll();
      });
    });

    // ── Preview ──
    const ver = this.versions[this.selectedIdx];
    const isCurrent = ver.label === this.currentLabel;

    const toolbar = preview.createDiv({ cls: "pf-vr-toolbar" });
    const info = toolbar.createDiv({ cls: "pf-vr-info" });
    const actionsDiv = toolbar.createDiv({ cls: "pf-vr-actions" });

    const date = new Date(ver.created_at).toLocaleString();
    const sizeStr =
      ver.fulltext_size > 1024
        ? (ver.fulltext_size / 1024).toFixed(0) + "KB"
        : ver.fulltext_size + "B";
    info.empty();
    info.createEl("strong", { text: ver.label });
    if (isCurrent) {
      info.appendChild(document.createTextNode(" "));
      info.createEl("span", {
        cls: "pf-vr-current-tag",
        text: t("ocr_ws_restore_current") || "current",
      });
    }
    info.createEl("br");
    const rendererPart = ver.renderer_version
      ? " · renderer " +
        (ver.renderer_version.startsWith("v")
          ? ver.renderer_version
          : "v" + ver.renderer_version)
      : "";
    info.createEl("span", {
      cls: "pf-vr-info-meta",
      text: `${date} · ${ver.source} · ${sizeStr}${rendererPart}`,
    });

    const contentArea = preview.createDiv({ cls: "pf-vr-content" });
    const diffArea = preview.createDiv({ cls: "pf-vr-diff" });
    MarkdownRenderer.render(
      this.app,
      this.getContent(ver.label),
      contentArea,
      ver.source_path ?? "",
      this.mdComponent
    );
    diffArea.classList.add("pf-is-hidden");

    if (!isCurrent) {
      const compareBtn = actionsDiv.createEl("button", {
        cls: "btn-secondary pf-vr-btn",
        text: t("ocr_ws_restore_compare") || "Compare with current",
      });
      compareBtn.addEventListener("click", () => {
        const textA = this.getContent("__current__");
        const textB = this.getContent(ver.label);
        contentArea.classList.add("pf-is-hidden");
        diffArea.classList.remove("pf-is-hidden");
        diffArea.empty();
        const hdr = diffArea.createEl("div", { cls: "pf-vr-diff-header" });
        hdr.setText(
          (t("ocr_ws_restore_diff_title") || "Changes from current").replace(
            "{v}",
            ver.label
          )
        );
        const body = diffArea.createEl("div", { cls: "pf-vr-diff-body" });
        const diffs = diffParagraphs(textA, textB);
        for (const d of diffs) {
          const line = body.createEl("div", {
            cls: "pf-vr-diff-line pf-vr-diff-" + d.type,
          });
          line.createEl("span", {
            cls: "pf-vr-diff-prefix",
            text:
              d.type === "added"
                ? "+ "
                : d.type === "removed"
                  ? "\u2212 "
                  : "  ",
          });
          line.createEl("span", {
            cls: "pf-vr-diff-text",
            text: d.text.slice(0, 200) + (d.text.length > 200 ? "\u2026" : ""),
          });
        }
        if (diffs.length === 0)
          body.createEl("div", {
            cls: "pf-vr-diff-empty",
            text: t("ocr_ws_restore_no_diff") || "No differences",
          });
        const backBtn = diffArea.createEl("button", {
          cls: "btn-secondary pf-vr-btn",
          text: t("ocr_ws_restore_back") || "Back",
        });
        backBtn.addEventListener("click", () => {
          contentArea.classList.remove("pf-is-hidden");
          diffArea.classList.add("pf-is-hidden");
          diffArea.empty();
        });
      });

      const restoreBtn = actionsDiv.createEl("button", {
        cls: "btn-primary pf-vr-btn",
        attr: { "data-pf-testid": "version-restore" },
        text: t("ocr_ws_restore_btn") || "Restore this version",
      });
      restoreBtn.addEventListener("click", () => this.doRestore(ver));
    }
    if (this.resetLive) {
      const resetLiveBtn = actionsDiv.createEl("button", {
        cls: "btn-secondary pf-vr-btn pf-vr-reset-live-btn",
        attr: { "data-pf-testid": "version-reset-live" },
        text: t("ocr_ws_reset_canonical"),
      });
      resetLiveBtn.addEventListener("click", () => {
        void this._executeResetLive();
      });
    }
  }
  private doRestore(ver: VersionEntry) {
    if (ver.label === this.currentLabel) return;
    // #129: confirmation dialog states the display-only boundary before any
    // copy — structure/index/retrieval are never touched.
    const modal = new Modal(this.app);
    modal.contentEl.addClass("paperforge-modal");
    modal.contentEl.createEl("h2", {
      text: t("ocr_ws_restore_confirm_title"),
    });
    modal.contentEl.createEl("div", {
      cls: "pf-vr-confirm-body",
      text: t("ocr_ws_restore_confirm_body"),
    });
    const row = modal.contentEl.createDiv({ cls: "pf-vr-confirm-actions" });
    const cancel = row.createEl("button", {
      cls: "btn-secondary pf-vr-btn",
      text: t("next_action_cancel") || "Later",
    });
    cancel.addEventListener("click", () => modal.close());
    const confirm = row.createEl("button", {
      cls: "btn-primary pf-vr-btn mod-warning",
      attr: { "data-pf-testid": "version-restore-confirm" },
      text: t("ocr_ws_restore_confirm_btn"),
    });
    confirm.addEventListener("click", () => {
      modal.close();
      this._executeRestore(ver);
    });
    modal.open();
  }

  private async _executeRestore(ver: VersionEntryDTO): Promise<void> {
    if (ver.label === this.currentLabel) return;
    try {
      // Python owns the copy AND the restore-provenance mutation.
      const result = await this.restore(ver.label);
      this.currentLabel = result.label;
      if (result.provenance_persisted) {
        this.restoreFeedback = null;
        new Notice(
          t("ocr_ws_detail_restore_done").replace("{label}", ver.label)
        );
        this.close();
      } else {
        const message = t("version_restore_partial").replace(
          "{label}",
          ver.label
        );
        this.restoreFeedback = message;
        this.contentCache.delete("__current__");
        this.contentCache.delete(ver.label);
        if (this.contentEl.isConnected) {
          this.onOpen();
        } else {
          new Notice(message, 6000);
        }
      }
      this.onRestored?.();
    } catch (err: any) {
      new Notice(
        t("ocr_ws_restore_failed").replace("{detail}", formatHumanError(err)),
        6000
      );
    }
  }

  private async _executeResetLive(): Promise<void> {
    if (!this.resetLive) return;
    try {
      await this.resetLive();
      this.contentCache.delete("__current__");
      this.restoreFeedback = null;
      new Notice(t("ocr_ws_reset_done"));
      this.close();
      this.onRestored?.();
    } catch (err: any) {
      new Notice(
        t("ocr_ws_reset_failed").replace("{detail}", formatHumanError(err)),
        6000
      );
    }
  }

  onClose() {
    try {
      this.contentEl.empty();
    } catch {}
    this.contentCache.clear();
    this.mdComponent.unload();
  }
}
