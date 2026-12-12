import { Notice, type App } from "obsidian";
import { t } from "../i18n";
import { setPfIcon } from "./icons";
import { renderActionButton } from "../primitives";
import {
  renderBadge,
  renderEmptyState,
  renderHoldToConfirm,
  renderListItem,
  renderSectionHeader,
} from "../uikit/primitives";
import { PaperForgeConfirmModal } from "./modals";

export interface StorageApiClient {
  storageSnapshot?: (refresh?: boolean) => Promise<Record<string, unknown>>;
  storageBrowse?: (params?: {
    path?: string;
    sortBy?: "size" | "mtime" | "name";
    sortDir?: "desc" | "asc";
    query?: string;
    safety?: string;
    offset?: number;
    limit?: number;
  }) => Promise<Record<string, unknown>>;
  storageOpStart?: (params: {
    op:
      | "cache_quarantine"
      | "backups_quarantine"
      | "trash_move"
      | "trash_restore"
      | "trash_purge"
      | "db_compact";
    paths?: string[];
    trashIds?: string[];
    category?: string;
    all?: boolean;
    force?: boolean;
  }) => Promise<Record<string, unknown>>;
  storageOpCancel?: (jobId?: string) => Promise<Record<string, unknown>>;
  storageOpStatus?: () => Promise<Record<string, unknown> | null>;
  storageReport?: (refresh?: boolean) => Promise<Record<string, unknown>>;
  storageCompact?: (
    apply?: boolean,
    force?: boolean
  ) => Promise<Record<string, unknown>>;
  storageTrashPurge?: (opts: {
    group?: string;
    trashIds?: string[];
    all?: boolean;
    yes: boolean;
  }) => Promise<Record<string, unknown>>;
  storageTrashRestore?: (trashId: string) => Promise<Record<string, unknown>>;
  storageCacheQuarantine?: (
    apply?: boolean,
    refresh?: boolean
  ) => Promise<Record<string, unknown>>;
  storageBackupsQuarantine?: (
    apply?: boolean
  ) => Promise<Record<string, unknown>>;
}

export interface StorageExplorerHandle {
  destroy: () => void;
  applySnapshot: (rep: Record<string, unknown>) => void;
  applyOpProgress: (prog: Record<string, unknown>) => void;
}

export interface StorageExplorerDeps {
  app: App;
  api: StorageApiClient;
  initialRefresh?: boolean;
  onActiveOpChange?: (op: { label: string; startedAt: number } | null) => void;
}

function fmtBytes(n: unknown): string {
  const b = Number(n ?? 0);
  if (!Number.isFinite(b) || b <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = b;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[idx]}`;
}

function fmtDate(isoOrTs: unknown): string {
  if (typeof isoOrTs === "number" && Number.isFinite(isoOrTs) && isoOrTs > 0) {
    try {
      return new Date(isoOrTs * 1000).toISOString().slice(0, 10);
    } catch {
      return "";
    }
  }
  const raw = String(isoOrTs ?? "").trim();
  if (!raw) return "";
  if (/^\d{8}T\d{6}Z$/.test(raw)) {
    return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  }
  return raw.slice(0, 10);
}

function revealInOsExplorer(absPath: string): void {
  if (!absPath) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require("electron") as {
      shell?: { showItemInFolder?: (p: string) => void };
    };
    electron?.shell?.showItemInFolder?.(absPath);
  } catch {
    // Non-electron test environment
  }
}

function userBucketFor(
  compId: string
): "library" | "cache" | "backups" | "trash" {
  if (compId === "trash") return "trash";
  if (compId === "ocr_pages" || compId === "cache") return "cache";
  if (
    compId === "backups" ||
    compId === "database_backups" ||
    compId === "ocr_backups" ||
    compId === "ocr_versions"
  ) {
    return "backups";
  }
  return "library";
}

export function mountStorageExplorer(
  parent: HTMLElement,
  deps: StorageExplorerDeps
): StorageExplorerHandle {
  const { app, api } = deps;
  const isNativeCapable = () =>
    typeof api.storageSnapshot === "function" &&
    typeof api.storageOpStart === "function";

  let destroyed = false;
  let currentTab: "overview" | "browser" = "overview";
  let currentRep: Record<string, unknown> | null = null;
  let activeTrashFilter = "all";
  let trashSearchQuery = "";
  const selectedTrashIds = new Set<string>();

  // Browser state
  let browsePath = "";
  let browseSortBy: "size" | "mtime" | "name" = "size";
  let browseSortDir: "desc" | "asc" = "desc";
  let browseQuery = "";
  let browseSafety = "all";
  let browseData: Record<string, unknown> | null = null;
  const selectedBrowsePaths = new Map<string, number>();

  // Active streaming / fallback operation
  let activeOpJobId = "";
  let opBusy = false;
  let legacyTimer: number | null = null;

  // Persistent DOM skeleton (never wiped on refresh)
  const root = parent.createDiv({ cls: "pf-storage-body pf-storage-explorer" });

  // 1. Telemetry Header
  const headerCard = root.createDiv({
    cls: "pf-storage-telemetry",
    attr: { "data-pf-testid": "storage-telemetry-header" },
  });
  const headerTop = headerCard.createDiv({ cls: "pf-storage-telemetry-top" });
  const titleGroup = headerTop.createDiv({ cls: "pf-storage-title-group" });
  const iconSlot = titleGroup.createSpan({ cls: "pf-storage-title-icon" });
  setPfIcon(iconSlot, "database", 16);
  titleGroup.createEl("h3", { cls: "pf-storage-title", text: "存储空间" });
  const totalMetaEl = titleGroup.createSpan({
    cls: "pf-storage-total-meta pf-tnum",
    text: "—",
  });
  const livePill = titleGroup.createSpan({
    cls: "pf-storage-live-pill is-hidden",
    attr: { "data-pf-testid": "storage-live-pill" },
  });

  const headerRight = headerTop.createDiv({
    cls: "pf-storage-telemetry-right",
  });
  const diskGaugeEl = headerRight.createSpan({
    cls: "pf-storage-disk-gauge pf-tnum is-hidden",
    attr: { "data-pf-testid": "storage-disk-gauge" },
  });
  const rescanBtn = headerRight.createEl("button", {
    cls: "pf-kit-btn pf-kit-btn--ghost",
    text: t("storage_rescan"),
    attr: { type: "button", "data-pf-testid": "storage-rescan-btn" },
  });

  const barrierBanner = headerCard.createDiv({
    cls: "pf-storage-barrier-banner is-hidden",
  });

  const barEl = headerCard.createDiv({ cls: "pf-storage-stacked-bar" });
  const legendEl = headerCard.createDiv({ cls: "pf-storage-legend pf-tnum" });
  const paperStripWrap = headerCard.createDiv({ cls: "pf-storage-paper-wrap" });

  // 2. Live Transfer Dock
  const transferDock = root.createDiv({
    cls: "pf-storage-progress is-hidden",
    attr: {
      "data-pf-testid": "storage-action-progress",
      "aria-live": "polite",
    },
  });
  const dockTop = transferDock.createDiv({ cls: "pf-storage-progress-top" });
  const dockText = dockTop.createDiv({
    cls: "pf-storage-progress-text pf-tnum",
  });
  const dockCancelBtn = dockTop.createEl("button", {
    cls: "pf-kit-btn pf-kit-btn--ghost pf-storage-cancel-btn is-hidden",
    text: t("storage_cancel"),
    attr: { type: "button", "data-pf-testid": "storage-op-cancel-btn" },
  });
  const dockTrack = transferDock.createDiv({
    cls: "pf-storage-progress-track",
  });
  const dockFill = dockTrack.createDiv({ cls: "pf-storage-progress-fill" });
  const dockSub = transferDock.createDiv({
    cls: "pf-storage-progress-sub pf-tnum",
  });

  // 3. Explorer Tab Bar
  const tabBar = root.createDiv({ cls: "pf-storage-tabs" });
  const overviewTabBtn = tabBar.createEl("button", {
    cls: "pf-storage-tab-btn is-active",
    text: t("storage_tab_overview"),
    attr: { type: "button", "data-pf-testid": "storage-tab-overview" },
  });
  const browserTabBtn = tabBar.createEl("button", {
    cls: "pf-storage-tab-btn",
    text: t("storage_tab_browser"),
    attr: { type: "button", "data-pf-testid": "storage-tab-browser" },
  });

  // Loading & Error inline slots
  const statusLine = root.createEl("p", {
    cls: "setting-item-description pf-storage-status-line",
    text: "正在读取存储概况…",
  });

  // 4. Tab Panes (persistent DOM containers)
  const overviewPane = root.createDiv({ cls: "pf-storage-pane" });
  const browserPane = root.createDiv({ cls: "pf-storage-pane is-hidden" });

  const actionsWrap = overviewPane.createDiv({ cls: "pf-storage-actions" });
  const trashWrap = overviewPane.createDiv({
    cls: "pf-trash-section",
    attr: { "data-pf-testid": "storage-trash-card" },
  });
  const devDetails = overviewPane.createEl("details", {
    cls: "pf-sr-diagnostics pf-storage-dev-details",
  });
  devDetails.createEl("summary", { text: "开发者存储明细" });
  const devBody = devDetails.createDiv({ cls: "pf-sr-diagnostics-body" });

  const switchTab = (tab: "overview" | "browser") => {
    currentTab = tab;
    overviewTabBtn.classList.toggle("is-active", tab === "overview");
    browserTabBtn.classList.toggle("is-active", tab === "browser");
    overviewPane.classList.toggle("is-hidden", tab !== "overview");
    browserPane.classList.toggle("is-hidden", tab !== "browser");
    if (tab === "browser" && !browseData) {
      void loadBrowse(browsePath);
    }
  };
  overviewTabBtn.addEventListener("click", () => switchTab("overview"));
  browserTabBtn.addEventListener("click", () => switchTab("browser"));

  dockCancelBtn.addEventListener("click", () => {
    if (!activeOpJobId || typeof api.storageOpCancel !== "function") return;
    dockCancelBtn.disabled = true;
    dockCancelBtn.textContent = t("storage_cancelling");
    void api.storageOpCancel(activeOpJobId).catch(() => undefined);
  });

  const userBuckets: Array<{
    id: "library" | "cache" | "backups" | "trash";
    label: string;
    targetPath: string;
    targetSafety: string;
  }> = [
    {
      id: "library",
      label: "文献与检索数据",
      targetPath: "",
      targetSafety: "all",
    },
    {
      id: "cache",
      label: "页面缓存",
      targetPath: "ocr",
      targetSafety: "cache",
    },
    {
      id: "backups",
      label: "备份与历史",
      targetPath: "backups",
      targetSafety: "recovery",
    },
    { id: "trash", label: "回收站", targetPath: "trash", targetSafety: "all" },
  ];

  const stateMeta: Array<{ key: string; label: string }> = [
    { key: "searchable", label: "已就绪" },
    { key: "never_ocr", label: "未 OCR" },
    { key: "pdf_missing", label: "缺少 PDF" },
    { key: "ocr_incomplete", label: "解析未完成" },
    { key: "ocr_done_no_text_units", label: "无正文单元" },
  ];

  const trashCategoryLabel: Record<string, string> = {
    page_cache: t("trash_category_page_cache"),
    db_backup: t("trash_category_db_backup"),
    removed: t("trash_category_removed"),
    other: t("trash_category_other"),
  };
  const trashOtherLabel = t("trash_category_other");

  const setWriteControlsDisabled = (disabled: boolean) => {
    rescanBtn.disabled = disabled;
    const writeRoots = [actionsWrap, trashWrap, batchTrashBtn];
    for (const el of writeRoots) {
      if (el instanceof HTMLButtonElement) {
        el.disabled = disabled;
      } else {
        el.querySelectorAll<HTMLButtonElement>("button").forEach((b) => {
          if (!b.classList.contains("pf-trash-filter-chip")) {
            b.disabled = disabled;
          }
        });
      }
    }
  };

  const startNativeOrLegacyOp = async (
    label: string,
    nativeParams:
      | Parameters<NonNullable<StorageApiClient["storageOpStart"]>>[0]
      | null,
    legacyFn: () => Promise<Record<string, unknown>>
  ): Promise<Record<string, unknown> | null> => {
    if (opBusy) {
      new Notice(t("trash_op_busy"), 4000);
      return null;
    }
    if (nativeParams && isNativeCapable()) {
      opBusy = true;
      setWriteControlsDisabled(true);
      const startedAt = Date.now();
      deps.onActiveOpChange?.({ label, startedAt });
      transferDock.classList.remove("is-hidden");
      dockText.textContent = `${label}…`;
      dockSub.textContent = "";
      dockFill.style.width = "4%";
      dockFill.classList.remove("is-indeterminate");
      dockCancelBtn.classList.remove("is-hidden");
      dockCancelBtn.disabled = false;
      dockCancelBtn.textContent = t("storage_cancel");
      try {
        const res = await api.storageOpStart!(nativeParams);
        if (typeof res.job_id === "string") {
          activeOpJobId = res.job_id;
        }
        return res;
      } catch (err) {
        opBusy = false;
        setWriteControlsDisabled(false);
        activeOpJobId = "";
        deps.onActiveOpChange?.(null);
        transferDock.classList.add("is-hidden");
        throw err;
      }
    }

    // Legacy fallback for old daemons or unit-test mocks
    opBusy = true;
    setWriteControlsDisabled(true);
    const t0 = Date.now();
    deps.onActiveOpChange?.({ label, startedAt: t0 });
    transferDock.classList.remove("is-hidden");
    dockCancelBtn.classList.add("is-hidden");
    dockFill.style.width = "100%";
    dockFill.classList.add("is-indeterminate");
    dockSub.textContent = "";
    const updateLabel = () => {
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      dockText.textContent = `${label}… ${sec}s`;
    };
    updateLabel();
    legacyTimer = window.setInterval(updateLabel, 200);
    try {
      const result = await legacyFn();
      const elapsedSec = (Date.now() - t0) / 1000;
      return { ...result, _elapsedSec: elapsedSec };
    } finally {
      if (legacyTimer !== null) {
        window.clearInterval(legacyTimer);
        legacyTimer = null;
      }
      opBusy = false;
      setWriteControlsDisabled(false);
      deps.onActiveOpChange?.(null);
      transferDock.classList.add("is-hidden");
      dockFill.classList.remove("is-indeterminate");
    }
  };

  const applyOpProgress = (prog: Record<string, unknown>) => {
    if (destroyed) return;
    const status = String(prog.status ?? "");
    const jobId = String(prog.job_id ?? "");
    if (jobId) activeOpJobId = jobId;

    const doneFiles = Number(prog.done_files ?? 0);
    const totalFiles = Number(prog.total_files ?? 0);
    const doneBytes = Number(prog.done_bytes ?? 0);
    const totalBytes = Number(prog.total_bytes ?? 0);
    const speedBps = Number(prog.speed_bps ?? 0);
    const etaSec = Number(prog.eta_sec ?? 0);
    const curPath = String(prog.current_path ?? "");
    const opName = String(prog.op ?? "");

    const opTitles: Record<string, string> = {
      cache_quarantine: "正在将页面缓存移入回收站",
      backups_quarantine: "正在将历史备份移入回收站",
      trash_move: "正在将所选项目移入回收站",
      trash_restore: t("trash_restoring"),
      trash_purge: t("trash_purging"),
      db_compact: "正在压缩并校验检索数据库",
    };
    const title = opTitles[opName] ?? "正在处理存储任务";

    if (status === "running") {
      opBusy = true;
      transferDock.classList.remove("is-hidden");
      dockCancelBtn.classList.remove("is-hidden");
      const pct =
        totalBytes > 0
          ? Math.min(100, Math.round((doneBytes / totalBytes) * 100))
          : totalFiles > 0
            ? Math.min(100, Math.round((doneFiles / totalFiles) * 100))
            : 15;
      dockFill.style.width = `${Math.max(4, pct)}%`;
      dockFill.classList.remove("is-indeterminate");
      const parts = [
        totalFiles > 0 ? `${doneFiles} / ${totalFiles} 文件` : "",
        totalBytes > 0
          ? `${fmtBytes(doneBytes)} / ${fmtBytes(totalBytes)}`
          : "",
        speedBps > 1024 ? `${fmtBytes(speedBps)}/s` : "",
        etaSec > 1 ? `剩余 ${Math.ceil(etaSec)}s` : "",
      ].filter(Boolean);
      dockText.textContent = `${title}${parts.length ? ` · ${parts.join(" · ")}` : "…"}`;
      dockSub.textContent = curPath ? curPath.slice(-90) : "";
      return;
    }

    // Terminal state
    opBusy = false;
    setWriteControlsDisabled(false);
    activeOpJobId = "";
    deps.onActiveOpChange?.(null);
    transferDock.classList.add("is-hidden");
    dockCancelBtn.classList.add("is-hidden");
    const moved = Number(prog.moved_count ?? 0);
    const failed = Number(prog.failed_count ?? 0);
    const freed = Number(prog.disk_freed_bytes ?? 0);
    const errs = Array.isArray(prog.errors) ? (prog.errors as string[]) : [];

    if (status === "cancelled") {
      new Notice(`已取消：已完成 ${moved} 项`, 4000);
    } else if (status === "failed") {
      new Notice(`操作失败：${errs[0] ?? "请查看日志"}`, 6000);
    } else if (status === "succeeded") {
      if (opName === "trash_purge") {
        new Notice(
          `已彻底删除 ${moved} 项${freed > 0 ? `，释放空间 ${fmtBytes(freed)}` : ""}`
        );
      } else if (opName === "trash_restore") {
        new Notice(
          `已还原 ${moved} 项${failed > 0 ? `（失败 ${failed} 项）` : ""}`
        );
      } else {
        new Notice(
          `操作完成：已处理 ${moved} 项${failed > 0 ? `（失败 ${failed} 项）` : ""}`
        );
      }
    }
    if (currentTab === "browser") {
      void loadBrowse(browsePath);
    }
  };

  // ── Browser Pane Rendering ──
  const browserControls = browserPane.createDiv({
    cls: "pf-storage-browser-bar",
  });
  const breadcrumbsEl = browserControls.createDiv({
    cls: "pf-storage-breadcrumbs",
    attr: { "data-pf-testid": "storage-breadcrumbs" },
  });
  const browserFilters = browserControls.createDiv({
    cls: "pf-storage-browser-filters",
  });
  const searchInput = browserFilters.createEl("input", {
    cls: "pf-storage-search",
    attr: {
      type: "search",
      placeholder: t("storage_search_placeholder"),
      "data-pf-testid": "storage-browser-search",
    },
  });
  const sortSelect = browserFilters.createEl("select", {
    cls: "pf-storage-sort",
    attr: { "data-pf-testid": "storage-browser-sort" },
  });
  sortSelect.createEl("option", {
    value: "size:desc",
    text: t("storage_sort_size_desc"),
  });
  sortSelect.createEl("option", {
    value: "mtime:desc",
    text: t("storage_sort_mtime_desc"),
  });
  sortSelect.createEl("option", {
    value: "name:asc",
    text: t("storage_sort_name_asc"),
  });

  const safetyBar = browserPane.createDiv({
    cls: "pf-trash-filters pf-storage-safety-filters",
  });
  const safetyChips: Array<{ id: string; label: string }> = [
    { id: "all", label: t("storage_safety_all") },
    { id: "cache", label: t("storage_safety_cache") },
    { id: "recovery", label: t("storage_safety_recovery") },
    { id: "rebuildable", label: t("storage_safety_rebuildable") },
    { id: "permanent", label: t("storage_safety_permanent") },
  ];
  for (const sc of safetyChips) {
    const btn = safetyBar.createEl("button", {
      cls: `pf-trash-filter-chip${browseSafety === sc.id ? " is-active" : ""}`,
      text: sc.label,
      attr: { type: "button", "data-pf-safety": sc.id },
    });
    btn.addEventListener("click", () => {
      browseSafety = sc.id;
      safetyBar
        .querySelectorAll(".pf-trash-filter-chip")
        .forEach((el) => el.classList.remove("is-active"));
      btn.classList.add("is-active");
      void loadBrowse(browsePath);
    });
  }

  const batchBar = browserPane.createDiv({
    cls: "pf-storage-batch-bar is-hidden",
    attr: { "data-pf-testid": "storage-browser-batch-bar" },
  });
  const batchSummary = batchBar.createSpan({
    cls: "pf-storage-batch-summary pf-tnum",
  });
  const batchBtns = batchBar.createDiv({ cls: "pf-storage-batch-btns" });
  const batchTrashBtn = batchBtns.createEl("button", {
    cls: "pf-kit-btn pf-kit-btn--secondary",
    text: t("storage_move_to_trash"),
    attr: { type: "button", "data-pf-testid": "storage-batch-trash-btn" },
  });
  const batchClearBtn = batchBtns.createEl("button", {
    cls: "pf-kit-btn pf-kit-btn--ghost",
    text: t("storage_clear_selection"),
    attr: { type: "button" },
  });

  const browserListEl = browserPane.createDiv({
    cls: "pf-storage-browser-list",
    attr: { "data-pf-testid": "storage-browser-list" },
  });

  const syncBatchBar = () => {
    if (selectedBrowsePaths.size === 0) {
      batchBar.classList.add("is-hidden");
      return;
    }
    let sumBytes = 0;
    for (const sz of selectedBrowsePaths.values()) sumBytes += sz;
    batchBar.classList.remove("is-hidden");
    batchSummary.textContent = t("storage_selected_summary")
      .replace("{count}", String(selectedBrowsePaths.size))
      .replace("{size}", fmtBytes(sumBytes));
  };

  batchClearBtn.addEventListener("click", () => {
    selectedBrowsePaths.clear();
    syncBatchBar();
    renderBrowserEntries();
  });

  batchTrashBtn.addEventListener("click", () => {
    const paths = [...selectedBrowsePaths.keys()];
    if (!paths.length) return;
    new PaperForgeConfirmModal(
      app,
      {
        title: t("storage_move_to_trash"),
        effectLabel: `将所选 ${paths.length} 个项目安全移入 .paperforge/trash 回收站，可随时还原。`,
      },
      () => {
        selectedBrowsePaths.clear();
        syncBatchBar();
        void startNativeOrLegacyOp(
          "正在移入回收站",
          { op: "trash_move", paths },
          async () => ({})
        ).catch((err) => {
          new Notice(
            `移入回收站失败：${err instanceof Error ? err.message : String(err)}`
          );
        });
      }
    ).open();
  });

  searchInput.addEventListener("input", () => {
    browseQuery = searchInput.value;
    void loadBrowse(browsePath);
  });

  sortSelect.addEventListener("change", () => {
    const [sb, sd] = sortSelect.value.split(":") as [
      "size" | "mtime" | "name",
      "desc" | "asc",
    ];
    browseSortBy = sb || "size";
    browseSortDir = sd || "desc";
    void loadBrowse(browsePath);
  });

  const safetyLabelMap: Record<
    string,
    { label: string; tone: "neutral" | "success" | "warning" }
  > = {
    permanent: { label: t("storage_safety_permanent"), tone: "warning" },
    rebuildable: { label: t("storage_safety_rebuildable"), tone: "neutral" },
    cache: { label: t("storage_safety_cache"), tone: "success" },
    recovery: { label: t("storage_safety_recovery"), tone: "neutral" },
  };

  function renderBrowserEntries() {
    if (destroyed || !browseData) return;
    breadcrumbsEl.empty();
    const crumbs = Array.isArray(browseData.breadcrumbs)
      ? (browseData.breadcrumbs as Array<{ name: string; path: string }>)
      : [{ name: ".paperforge", path: "" }];
    crumbs.forEach((c, idx) => {
      if (idx > 0)
        breadcrumbsEl.createSpan({ cls: "pf-storage-crumb-sep", text: "›" });
      const btn = breadcrumbsEl.createEl("button", {
        cls: `pf-storage-crumb${idx === crumbs.length - 1 ? " is-current" : ""}`,
        text: c.name,
        attr: { type: "button", "data-pf-crumb": c.path },
      });
      btn.addEventListener("click", () => {
        selectedBrowsePaths.clear();
        syncBatchBar();
        void loadBrowse(c.path);
      });
    });

    browserListEl.empty();
    const entries = Array.isArray(browseData.entries)
      ? (browseData.entries as Array<Record<string, unknown>>)
      : [];
    if (entries.length === 0) {
      renderEmptyState(browserListEl, {
        icon: "folder",
        title: t("storage_empty_dir"),
      });
      return;
    }

    for (const ent of entries) {
      const rel = String(ent.rel_path ?? "");
      const abs = String(ent.abs_path ?? "");
      const name = String(ent.name ?? "");
      const isDir = Boolean(ent.is_dir);
      const bytes = Number(ent.bytes ?? 0);
      const files = Number(ent.files ?? 0);
      const pct = Number(ent.pct ?? 0);
      const mtime = ent.mtime;
      const safety = String(ent.safety ?? "rebuildable");
      const reclaimable = Boolean(ent.reclaimable);
      const protectedConflict = Boolean(ent.protected_conflict);
      const paperTitle =
        typeof ent.paper_title === "string" ? ent.paper_title : "";

      const row = browserListEl.createDiv({
        cls: "pf-storage-browser-row",
        attr: { "data-pf-rel": rel },
      });
      const cb = row.createEl("input", {
        cls: "pf-storage-row-check",
        type: "checkbox",
      }) as HTMLInputElement;
      cb.disabled = !reclaimable;
      cb.checked = selectedBrowsePaths.has(rel);
      cb.addEventListener("change", () => {
        if (cb.checked) selectedBrowsePaths.set(rel, bytes);
        else selectedBrowsePaths.delete(rel);
        syncBatchBar();
      });

      const iconWrap = row.createSpan({ cls: "pf-storage-row-icon" });
      setPfIcon(iconWrap, isDir ? "folder" : "file-text", 15);

      const mainCol = row.createDiv({ cls: "pf-storage-row-main" });
      const titleBtn = mainCol.createEl("button", {
        cls: `pf-storage-row-name${isDir ? " is-dir" : ""}`,
        text: name,
        attr: { type: "button" },
      });
      if (isDir) {
        titleBtn.addEventListener("click", () => {
          selectedBrowsePaths.clear();
          syncBatchBar();
          void loadBrowse(rel);
        });
      }
      if (paperTitle) {
        mainCol.createDiv({ cls: "pf-storage-row-sub", text: paperTitle });
      } else if (protectedConflict) {
        mainCol.createDiv({
          cls: "pf-storage-row-sub",
          text: t("storage_protected_conflict"),
        });
      }

      const safetyMeta = safetyLabelMap[safety] ?? {
        label: safety,
        tone: "neutral" as const,
      };
      renderBadge(row, safetyMeta.label, safetyMeta.tone);

      const sizeCol = row.createDiv({ cls: "pf-storage-row-size pf-tnum" });
      sizeCol.createDiv({
        cls: "pf-storage-row-bytes",
        text: `${fmtBytes(bytes)}${isDir ? ` · ${files} 项` : ""}`,
      });
      const miniTrack = sizeCol.createDiv({ cls: "pf-storage-row-bar" });
      const miniFill = miniTrack.createDiv({ cls: "pf-storage-row-bar-fill" });
      miniFill.style.width = `${Math.max(2, Math.min(100, pct))}%`;

      row.createDiv({
        cls: "pf-storage-row-date pf-tnum",
        text: fmtDate(mtime),
      });

      const rowActions = row.createDiv({ cls: "pf-storage-row-actions" });
      if (abs) {
        const revealBtn = rowActions.createEl("button", {
          cls: "pf-kit-btn pf-kit-btn--ghost",
          text: t("storage_reveal_in_explorer"),
          attr: { type: "button" },
        });
        revealBtn.addEventListener("click", () => revealInOsExplorer(abs));
      }
      if (reclaimable) {
        const trashBtn = rowActions.createEl("button", {
          cls: "pf-kit-btn pf-kit-btn--ghost",
          text: t("storage_move_to_trash"),
          attr: { type: "button", "data-pf-testid": "browser-row-trash-btn" },
        });
        trashBtn.addEventListener("click", () => {
          new PaperForgeConfirmModal(
            app,
            {
              title: t("storage_move_to_trash"),
              effectLabel: `将 ${name} (${fmtBytes(bytes)}) 移入 .paperforge/trash 回收站，可随时还原。`,
            },
            () => {
              void startNativeOrLegacyOp(
                "正在移入回收站",
                { op: "trash_move", paths: [rel] },
                async () => ({})
              ).catch((err) => {
                new Notice(
                  `移入回收站失败：${err instanceof Error ? err.message : String(err)}`
                );
              });
            }
          ).open();
        });
      }
    }
  }

  async function loadBrowse(path: string): Promise<void> {
    browsePath = path;
    if (typeof api.storageBrowse !== "function") return;
    try {
      const data = await api.storageBrowse({
        path: browsePath,
        sortBy: browseSortBy,
        sortDir: browseSortDir,
        query: browseQuery,
        safety: browseSafety,
      });
      if (destroyed) return;
      browseData = data;
      renderBrowserEntries();
    } catch {
      // ignore transient browse errors
    }
  }

  // ── Overview + Trash Rendering (surgical in-place patching) ──
  const applySnapshot = (rep: Record<string, unknown>) => {
    if (destroyed) return;
    currentRep = rep;
    statusLine.classList.add("is-hidden");
    statusLine.textContent = "";

    const totalBytes = Number(rep.total_bytes ?? 0);
    totalMetaEl.textContent = fmtBytes(totalBytes);

    // Live watching pill
    if (rep.engine === "rust_native") {
      livePill.classList.remove("is-hidden");
      livePill.textContent = rep.scanning
        ? `● ${t("storage_scanning")}`
        : `● ${t("storage_live_watching")}`;
      livePill.classList.toggle(
        "is-watching",
        Boolean(rep.watching) && !rep.scanning
      );
    } else {
      livePill.classList.add("is-hidden");
    }

    // Disk gauge
    const disk = rep.disk as Record<string, unknown> | undefined;
    const avail = Number(disk?.available_bytes ?? 0);
    const totalDisk = Number(disk?.total_bytes ?? 0);
    const mount = String(disk?.mount ?? "").trim();
    if (totalDisk > 0) {
      diskGaugeEl.classList.remove("is-hidden");
      diskGaugeEl.textContent = t("storage_disk_free")
        .replace("{mount}", mount || "磁盘")
        .replace("{avail}", fmtBytes(avail))
        .replace("{total}", fmtBytes(totalDisk));
      diskGaugeEl.classList.toggle("is-danger", avail < 5 * 1024 ** 3);
      diskGaugeEl.classList.toggle(
        "is-warning",
        avail >= 5 * 1024 ** 3 && avail < 15 * 1024 ** 3
      );
    } else {
      diskGaugeEl.classList.add("is-hidden");
    }

    // Non-blocking barrier banner
    const barrier =
      typeof rep.barrier_active === "string" ? rep.barrier_active : "";
    if (barrier) {
      barrierBanner.classList.remove("is-hidden");
      barrierBanner.textContent = `正在执行独占升级操作（${barrier}），当前显示缓存快照，完成后自动解除写入限制。`;
    } else {
      barrierBanner.classList.add("is-hidden");
    }

    // Segmented bar & legend
    const components = Array.isArray(rep.components)
      ? (rep.components as Array<Record<string, unknown>>)
      : [];
    const bucketBytes: Record<string, number> = {
      library: 0,
      cache: 0,
      backups: 0,
      trash: 0,
    };
    const bucketsObj = rep.buckets as Record<string, unknown> | undefined;
    if (bucketsObj && typeof bucketsObj === "object") {
      for (const b of userBuckets) {
        bucketBytes[b.id] = Number(bucketsObj[b.id] ?? 0);
      }
    } else {
      for (const c of components) {
        bucketBytes[userBucketFor(String(c.id ?? "other"))] += Number(
          c.bytes ?? 0
        );
      }
    }

    const denom = totalBytes > 0 ? totalBytes : 1;
    barEl.empty();
    legendEl.empty();
    for (const b of userBuckets) {
      const val = bucketBytes[b.id] ?? 0;
      const pct = (100 * val) / denom;
      if (val > 0) {
        const seg = barEl.createDiv({ cls: `pf-storage-seg is-${b.id}` });
        seg.style.width = `${Math.max(pct, 1.2).toFixed(2)}%`;
        seg.setAttribute(
          "title",
          `${b.label} · ${fmtBytes(val)} (${pct.toFixed(1)}%)`
        );
      }
      const legBtn = legendEl.createEl("button", {
        cls: "pf-storage-legend-item pf-storage-legend-btn",
        attr: { type: "button" },
      });
      legBtn.createEl("span", { cls: `pf-storage-dot is-${b.id}` });
      legBtn.createEl("span", { cls: "pf-storage-legend-name", text: b.label });
      legBtn.createEl("span", {
        cls: "pf-storage-legend-val",
        text: fmtBytes(val),
      });
      legBtn.addEventListener("click", () => {
        if (typeof api.storageBrowse === "function") {
          browseSafety = b.targetSafety;
          safetyBar.querySelectorAll(".pf-trash-filter-chip").forEach((el) => {
            el.classList.toggle(
              "is-active",
              el.getAttribute("data-pf-safety") === browseSafety
            );
          });
          switchTab("browser");
          void loadBrowse(b.targetPath);
        }
      });
    }

    // Paper readiness strip
    paperStripWrap.empty();
    const papers = (rep.papers as Record<string, unknown> | undefined) ?? {};
    const states =
      (papers.states as Record<string, Record<string, unknown>> | undefined) ??
      {};
    const totalPapers = Number(papers.total ?? 0);
    if (totalPapers > 0) {
      const strip = paperStripWrap.createDiv({ cls: "pf-storage-paper-strip" });
      strip.createEl("span", {
        cls: "pf-storage-paper-total pf-tnum",
        text: `共 ${totalPapers} 篇文献`,
      });
      const drawerHost = paperStripWrap.createDiv({
        cls: "pf-storage-key-drawer is-hidden",
      });
      let openedKey = "";
      for (const sm of stateMeta) {
        const st = states[sm.key];
        const count = Number(st?.count ?? 0);
        if (count === 0 && sm.key !== "searchable") continue;
        const keysList = Array.isArray(st?.keys) ? (st.keys as string[]) : [];
        const clickable = sm.key !== "searchable" && keysList.length > 0;
        const tone =
          sm.key === "searchable"
            ? "success"
            : sm.key === "never_ocr" || sm.key === "ocr_incomplete"
              ? "warning"
              : "neutral";
        if (clickable) {
          const btn = strip.createEl("button", {
            cls: `pf-kit-badge pf-kit-badge--${tone} pf-tnum pf-storage-state-btn`,
            text: `${sm.label} ${count}`,
            attr: { type: "button", "data-pf-paper-state": sm.key },
          });
          btn.addEventListener("click", () => {
            if (openedKey === sm.key) {
              openedKey = "";
              drawerHost.classList.add("is-hidden");
              drawerHost.empty();
              return;
            }
            openedKey = sm.key;
            drawerHost.classList.remove("is-hidden");
            drawerHost.empty();
            drawerHost.createEl("div", {
              cls: "pf-storage-key-drawer-title",
              text: `${sm.label} (${keysList.length}${st?.truncated ? "+" : ""} 篇)：`,
            });
            drawerHost.createEl("code", { text: keysList.join(", ") });
          });
        } else {
          const badge = renderBadge(strip, `${sm.label} ${count}`, tone);
          badge.setAttribute("data-pf-paper-state", sm.key);
        }
      }
    }

    // Overview quick maintenance actions
    actionsWrap.empty();

    const pgCache =
      (rep.page_cache as Record<string, Record<string, unknown>> | undefined) ??
      {};
    const validPng = pgCache.png_valid_header ?? { pages: 0, bytes: 0 };
    const dmgPng = pgCache.png_damaged_header ?? { pages: 0, bytes: 0 };
    const provImg = pgCache.provider_or_other ?? { pages: 0, bytes: 0 };
    const cachedPagesCount =
      Number(validPng.pages ?? 0) + Number(dmgPng.pages ?? 0);
    const cachedPagesBytes =
      Number(validPng.bytes ?? 0) + Number(dmgPng.bytes ?? 0);

    // Action A: Page cache quarantine
    const cacheRow = actionsWrap.createDiv({ cls: "pf-storage-opt-row" });
    const cacheInfo = cacheRow.createDiv({ cls: "pf-storage-opt-info" });
    cacheInfo.createEl("div", {
      cls: "pf-storage-opt-title",
      text: "清理页面缓存",
    });
    cacheInfo.createEl("div", {
      cls: "pf-storage-opt-desc",
      text:
        cachedPagesCount > 0
          ? `发现 ${cachedPagesCount} 张可从原 PDF 重新生成的临时页面图像（约 ${fmtBytes(cachedPagesBytes)}），先移入下方回收站，不影响原文与批注。`
          : "清理可从原 PDF 重新生成的临时页面图像，先移入下方回收站，不影响原文与批注。",
    });
    if (typeof api.storageCacheQuarantine === "function" || isNativeCapable()) {
      renderActionButton(cacheRow, {
        label: isNativeCapable() ? "移入回收站" : "扫描并清理",
        variant: "secondary",
        disabled: isNativeCapable() && cachedPagesCount === 0,
        onClick: () => {
          if (isNativeCapable()) {
            new PaperForgeConfirmModal(
              app,
              {
                title: "清理页面缓存",
                effectLabel: `将 ${cachedPagesCount} 张可再生页面缓存（约 ${fmtBytes(cachedPagesBytes)}）安全移入回收站，原 PDF 与解析结果不受影响。`,
              },
              () => {
                void startNativeOrLegacyOp(
                  "正在将页面缓存移入回收站",
                  { op: "cache_quarantine" },
                  async () => ({})
                ).catch((err) => {
                  new Notice(
                    `清理失败：${err instanceof Error ? err.message : String(err)}`
                  );
                });
              }
            ).open();
            return;
          }
          void (async () => {
            try {
              const scanned = await startNativeOrLegacyOp(
                "正在扫描可清理的页面缓存",
                null,
                () => api.storageCacheQuarantine!(false, true)
              );
              if (!scanned) return;
              const cand = scanned.candidate as Record<string, unknown> | null;
              if (!cand) {
                new Notice(
                  `扫描完成（${Number(scanned._elapsedSec ?? 0).toFixed(1)}s），目前没有可安全清理的页面缓存。`
                );
                return;
              }
              new PaperForgeConfirmModal(
                app,
                {
                  title: "清理页面缓存",
                  effectLabel: `扫描发现可再生或损坏的页面缓存（约 ${fmtBytes(cand.bytes)}），将安全移入回收站，原 PDF 与解析结果不受影响。`,
                },
                () => {
                  void (async () => {
                    const applied = await startNativeOrLegacyOp(
                      "正在将页面缓存移入回收站",
                      null,
                      () => api.storageCacheQuarantine!(true, false)
                    );
                    if (!applied) return;
                    new Notice(
                      `已将 ${Number(applied.quarantined ?? 0)} 页缓存移入回收站（用时 ${Number(applied._elapsedSec ?? 0).toFixed(1)}s）`
                    );
                    await loadAndRender(true);
                  })();
                }
              ).open();
            } catch (err) {
              new Notice(
                `扫描失败：${err instanceof Error ? err.message : String(err)}`
              );
            }
          })();
        },
      });
    }

    // Action B: Optimize database
    const db = (rep.database as Record<string, unknown> | undefined) ?? {};
    const reclaimBytes = Number(db.reclaimable_bytes ?? 0);
    const reclaimPct = Number(db.reclaimable_pct ?? 0);
    const dbRow = actionsWrap.createDiv({ cls: "pf-storage-opt-row" });
    const dbInfo = dbRow.createDiv({ cls: "pf-storage-opt-info" });
    dbInfo.createEl("div", {
      cls: "pf-storage-opt-title",
      text: "优化检索数据库",
    });
    dbInfo.createEl("div", {
      cls: "pf-storage-opt-desc",
      text: db.exists
        ? reclaimBytes >= 4 * 1024 * 1024
          ? `可回收约 ${fmtBytes(reclaimBytes)}（${reclaimPct.toFixed(0)}%）空闲空间，优化前自动备份旧库到回收站。`
          : `当前数据库体积 ${fmtBytes(db.file_bytes)}，结构紧凑，暂无明显冗余空间。`
        : "检索数据库尚未创建。",
    });
    if (
      db.exists &&
      (typeof api.storageCompact === "function" || isNativeCapable())
    ) {
      renderActionButton(dbRow, {
        label: reclaimBytes >= 4 * 1024 * 1024 ? "立即优化" : "整理空间",
        variant: reclaimBytes >= 4 * 1024 * 1024 ? "primary" : "secondary",
        onClick: () => {
          new PaperForgeConfirmModal(
            app,
            {
              title: "优化检索数据库",
              effectLabel:
                "将在临时副本重建并校验全部数据完整后替换；原数据库会先自动移入回收站，可随时放回原处。",
            },
            () => {
              void (async () => {
                try {
                  if (isNativeCapable()) {
                    await startNativeOrLegacyOp(
                      "正在压缩并校验检索数据库",
                      { op: "db_compact", force: true },
                      async () => ({})
                    );
                    return;
                  }
                  const done = await startNativeOrLegacyOp(
                    "正在压缩并校验检索数据库（重建副本 → 行数校验 → 安全替换）",
                    null,
                    () => api.storageCompact!(true, true)
                  );
                  if (!done) return;
                  new Notice(
                    done.applied
                      ? `数据库优化完成（用时 ${Number(done._elapsedSec ?? 0).toFixed(1)}s），当前大小 ${fmtBytes((done.after as Record<string, unknown>)?.file_bytes)}`
                      : `未执行优化：${String(done.reason ?? "无需优化")}`
                  );
                  await loadAndRender(true);
                } catch (err) {
                  new Notice(
                    `优化失败：${err instanceof Error ? err.message : String(err)}`
                  );
                }
              })();
            }
          ).open();
        },
      });
    }

    // Action C: Historical backups quarantine
    const bku =
      (rep.backups_cleanup as Record<string, unknown> | undefined) ?? null;
    const bkuEligible = Boolean(bku?.eligible);
    const bkuCount = Number(bku?.item_count ?? 0);
    const bkuBytes = Number(bku?.total_bytes ?? 0);
    const bkuBlockedReason = String(bku?.blocked_reason ?? "").trim();
    const bkuRow = actionsWrap.createDiv({
      cls: "pf-storage-opt-row",
      attr: { "data-pf-testid": "storage-backups-cleanup-row" },
    });
    const bkuInfo = bkuRow.createDiv({ cls: "pf-storage-opt-info" });
    bkuInfo.createEl("div", {
      cls: "pf-storage-opt-title",
      text: "清理历史备份",
    });
    bkuInfo.createEl("div", {
      cls: "pf-storage-opt-desc",
      text: !bkuEligible
        ? bkuBlockedReason ||
          "需等整个迁移完成且文献库状态正常后，才允许清理历史升级与旧库备份。"
        : bkuCount > 0
          ? `可清理 ${bkuCount} 项历史备份（约 ${fmtBytes(bkuBytes)}，含升级快照与旧库备份），将先安全移入下方回收站，可随时还原。`
          : "当前没有可清理的历史备份。",
    });
    if (
      typeof api.storageBackupsQuarantine === "function" ||
      isNativeCapable()
    ) {
      const bkuBtn = renderActionButton(bkuRow, {
        label: bkuEligible ? "移入回收站" : "迁移未完成",
        variant: "secondary",
        disabled: !bkuEligible || bkuCount === 0,
        onClick: () => {
          if (!bkuEligible || bkuCount === 0) return;
          new PaperForgeConfirmModal(
            app,
            {
              title: "清理历史备份",
              effectLabel: `将把 ${bkuCount} 项历史升级快照与旧检索库备份（约 ${fmtBytes(bkuBytes)}）安全移入回收站，现用数据库与文献库不受影响，可在回收站随时还原或彻底清空。`,
            },
            () => {
              void (async () => {
                try {
                  if (isNativeCapable()) {
                    await startNativeOrLegacyOp(
                      "正在将历史备份移入回收站",
                      { op: "backups_quarantine" },
                      async () => ({})
                    );
                    return;
                  }
                  const done = await startNativeOrLegacyOp(
                    "正在将历史备份移入回收站",
                    null,
                    () => api.storageBackupsQuarantine!(true)
                  );
                  if (!done) return;
                  if (done.applied) {
                    new Notice(
                      `已将 ${Number(done.quarantined ?? bkuCount)} 项历史备份（${fmtBytes(done.bytes)}）移入回收站（用时 ${Number(done._elapsedSec ?? 0).toFixed(1)}s）`
                    );
                  } else {
                    new Notice(
                      String(
                        done.blocked_reason ||
                          "未执行清理：需等迁移完成且状态正常后再操作"
                      )
                    );
                  }
                  await loadAndRender(true);
                } catch (err) {
                  new Notice(
                    `清理历史备份失败：${err instanceof Error ? err.message : String(err)}`
                  );
                }
              })();
            }
          ).open();
        },
      });
      bkuBtn.setAttribute("data-pf-testid", "storage-backups-cleanup-btn");
    }

    // Trash Manager
    trashWrap.empty();
    const trash = (rep.trash as Record<string, unknown> | undefined) ?? {};
    const trashCount = Number(trash.count ?? 0);
    const trashBytes = Number(trash.bytes ?? 0);
    const trashItems = Array.isArray(trash.items)
      ? (trash.items as Array<Record<string, unknown>>)
      : [];

    renderSectionHeader(trashWrap, {
      icon: "trash-2",
      title: t("trash_title"),
      meta:
        trashCount > 0
          ? t("trash_meta")
              .replace("{n}", String(trashCount))
              .replace("{size}", fmtBytes(trashBytes))
          : t("trash_empty_meta"),
      renderRight:
        trashCount > 0 &&
        (typeof api.storageTrashPurge === "function" || isNativeCapable())
          ? (slot) => {
              renderHoldToConfirm(slot, {
                label: t("trash_hold_empty"),
                holdingLabel: t("trash_hold_continue"),
                confirmedLabel: t("trash_purging"),
                durationMs: 900,
                tone: "danger",
                onConfirm: async () => {
                  try {
                    if (isNativeCapable()) {
                      await startNativeOrLegacyOp(
                        t("trash_purging"),
                        { op: "trash_purge", all: true },
                        async () => ({})
                      );
                      return;
                    }
                    const done = await startNativeOrLegacyOp(
                      t("trash_purging"),
                      null,
                      () => api.storageTrashPurge!({ all: true, yes: true })
                    );
                    if (!done) return;
                    const purgedCnt = Number(done.purged ?? 0);
                    const skippedArr = Array.isArray(done.skipped)
                      ? done.skipped
                      : [];
                    if (purgedCnt === 0 && skippedArr.length > 0) {
                      new Notice(
                        t("trash_purge_refused").replace(
                          "{n}",
                          String(skippedArr.length)
                        ),
                        6000
                      );
                    } else if (purgedCnt === 0) {
                      new Notice(t("trash_already_empty"));
                    } else {
                      new Notice(
                        t("trash_purged_all")
                          .replace("{n}", String(purgedCnt))
                          .replace(
                            "{elapsed}",
                            Number(done._elapsedSec ?? 0).toFixed(1)
                          )
                          .replace(
                            "{size}",
                            fmtBytes(done.disk_free_delta || done.bytes)
                          )
                      );
                    }
                    await loadAndRender(true);
                  } catch (err) {
                    new Notice(
                      t("trash_purge_failed").replace(
                        "{detail}",
                        err instanceof Error ? err.message : String(err)
                      ),
                      6000
                    );
                  }
                },
              });
            }
          : undefined,
    });

    if (trashCount === 0) {
      renderEmptyState(trashWrap, {
        icon: "trash-2",
        title: t("trash_empty_title"),
        subtitle: t("trash_empty_subtitle"),
      });
    } else {
      const presentCats = Array.from(
        new Set(trashItems.map((i) => String(i.category ?? "other")))
      );
      const toolbar = trashWrap.createDiv({ cls: "pf-trash-toolbar" });
      if (presentCats.length > 1) {
        const filterBar = toolbar.createDiv({ cls: "pf-trash-filters" });
        const chips: Array<{ id: string; label: string }> = [
          { id: "all", label: `${t("trash_filter_all")} (${trashCount})` },
          ...presentCats.map((c) => ({
            id: c,
            label: trashCategoryLabel[c] ?? trashOtherLabel,
          })),
        ];
        for (const ch of chips) {
          const btn = filterBar.createEl("button", {
            cls: `pf-trash-filter-chip${activeTrashFilter === ch.id ? " is-active" : ""}`,
            text: ch.label,
            attr: { type: "button" },
          });
          btn.addEventListener("click", () => {
            activeTrashFilter = ch.id;
            filterBar
              .querySelectorAll(".pf-trash-filter-chip")
              .forEach((n) => n.classList.remove("is-active"));
            btn.classList.add("is-active");
            renderTrashList();
          });
        }
      }
      const trashSearch = toolbar.createEl("input", {
        cls: "pf-storage-search",
        attr: { type: "search", placeholder: t("storage_search_placeholder") },
      });
      trashSearch.value = trashSearchQuery;

      const trashBatchBar = trashWrap.createDiv({
        cls: "pf-storage-batch-bar is-hidden",
        attr: { "data-pf-testid": "trash-batch-bar" },
      });
      const trashBatchLabel = trashBatchBar.createSpan({
        cls: "pf-storage-batch-summary pf-tnum",
      });
      const trashBatchBtns = trashBatchBar.createDiv({
        cls: "pf-storage-batch-btns",
      });
      const batchRestoreBtn = trashBatchBtns.createEl("button", {
        cls: "pf-kit-btn pf-kit-btn--secondary",
        text: t("storage_batch_restore"),
        attr: { type: "button", "data-pf-testid": "trash-batch-restore-btn" },
      });
      const batchPurgeBtn = trashBatchBtns.createEl("button", {
        cls: "pf-kit-btn pf-kit-btn--ghost",
        text: t("storage_batch_purge"),
        attr: { type: "button", "data-pf-testid": "trash-batch-purge-btn" },
      });

      const syncTrashBatch = () => {
        if (selectedTrashIds.size === 0) {
          trashBatchBar.classList.add("is-hidden");
        } else {
          trashBatchBar.classList.remove("is-hidden");
          trashBatchLabel.textContent = `已选 ${selectedTrashIds.size} 项`;
        }
      };

      batchRestoreBtn.addEventListener("click", () => {
        const ids = [...selectedTrashIds];
        if (!ids.length) return;
        selectedTrashIds.clear();
        syncTrashBatch();
        void (async () => {
          if (isNativeCapable()) {
            await startNativeOrLegacyOp(
              t("trash_restoring"),
              { op: "trash_restore", trashIds: ids },
              async () => ({})
            );
          } else if (typeof api.storageTrashRestore === "function") {
            for (const tid of ids) await api.storageTrashRestore(tid);
            await loadAndRender(true);
          }
        })().catch((err) => {
          new Notice(
            `还原失败：${err instanceof Error ? err.message : String(err)}`
          );
        });
      });

      batchPurgeBtn.addEventListener("click", () => {
        const ids = [...selectedTrashIds];
        if (!ids.length) return;
        new PaperForgeConfirmModal(
          app,
          {
            title: t("storage_batch_purge"),
            effectLabel: `确定永久删除所选 ${ids.length} 项回收站记录吗？删除后无法恢复。`,
          },
          () => {
            selectedTrashIds.clear();
            syncTrashBatch();
            void (async () => {
              if (isNativeCapable()) {
                await startNativeOrLegacyOp(
                  t("trash_purging"),
                  { op: "trash_purge", trashIds: ids },
                  async () => ({})
                );
              } else if (typeof api.storageTrashPurge === "function") {
                await api.storageTrashPurge({ trashIds: ids, yes: true });
                await loadAndRender(true);
              }
            })().catch((err) => {
              new Notice(
                `删除失败：${err instanceof Error ? err.message : String(err)}`
              );
            });
          }
        ).open();
      });

      const listHost = trashWrap.createDiv({ cls: "pf-trash-list" });
      const renderTrashList = () => {
        listHost.empty();
        const q = trashSearchQuery.trim().toLowerCase();
        const filtered = trashItems.filter((i) => {
          if (
            activeTrashFilter !== "all" &&
            String(i.category ?? "other") !== activeTrashFilter
          ) {
            return false;
          }
          if (q) {
            const hay =
              `${i.display_name ?? ""} ${i.paper_key ?? ""} ${i.original_path ?? ""}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        if (filtered.length === 0) {
          renderEmptyState(listHost, {
            icon: "trash-2",
            title: t("trash_filter_empty_title"),
          });
          return;
        }
        for (const item of filtered.slice(0, 60)) {
          const tid = String(item.trash_id ?? "");
          const rawPath = String(item.original_path ?? "");
          const fallbackName =
            rawPath.split(/[/\\]/).filter(Boolean).pop() || tid;
          const name = String(item.display_name || fallbackName);
          const cat = String(item.category ?? "other");
          const dateStr = fmtDate(item.trashed_at);
          const metaParts = [
            item.paper_key ? `文献 ${String(item.paper_key)}` : "",
            dateStr,
            fmtBytes(item.bytes),
          ].filter(Boolean);

          const rowEl = renderListItem(listHost, {
            title: name,
            subtitle: metaParts.join(" · "),
            compact: true,
            renderStart: (slot) => {
              const cb = slot.ownerDocument.createElement("input");
              cb.type = "checkbox";
              cb.className = "pf-storage-row-check";
              cb.checked = selectedTrashIds.has(tid);
              cb.addEventListener("change", () => {
                if (cb.checked) selectedTrashIds.add(tid);
                else selectedTrashIds.delete(tid);
                syncTrashBatch();
              });
              slot.appendChild(cb);
              const iconSpan = slot.ownerDocument.createElement("span");
              setPfIcon(
                iconSpan,
                cat === "db_backup" ? "database" : "file-text",
                14
              );
              slot.appendChild(iconSpan);
            },
            renderEnd: (slot) => {
              renderBadge(
                slot,
                trashCategoryLabel[cat] ?? trashOtherLabel,
                "neutral"
              );
              if (
                typeof api.storageTrashRestore === "function" ||
                isNativeCapable()
              ) {
                const restoreBtn = slot.ownerDocument.createElement("button");
                restoreBtn.type = "button";
                restoreBtn.className = "pf-kit-btn pf-kit-btn--ghost";
                restoreBtn.textContent = t("trash_restore_action");
                restoreBtn.setAttribute(
                  "aria-label",
                  `${t("trash_restore_action")} ${name}`
                );
                restoreBtn.setAttribute("data-pf-testid", "trash-restore-btn");
                restoreBtn.addEventListener("click", (ev) => {
                  ev.stopPropagation();
                  void (async () => {
                    try {
                      if (isNativeCapable()) {
                        await startNativeOrLegacyOp(
                          t("trash_restoring"),
                          { op: "trash_restore", trashIds: [tid] },
                          async () => ({})
                        );
                        return;
                      }
                      const res = await startNativeOrLegacyOp(
                        t("trash_restoring"),
                        null,
                        () => api.storageTrashRestore!(tid)
                      );
                      if (!res) return;
                      if (res.ok === false) {
                        const detail =
                          typeof res.reason === "string" && res.reason
                            ? res.reason
                            : typeof res.error === "string" && res.error
                              ? res.error
                              : "";
                        new Notice(
                          t("trash_restore_failed").replace(
                            "{detail}",
                            detail || name
                          ),
                          6000
                        );
                        return;
                      }
                      new Notice(t("trash_restored").replace("{name}", name));
                      await loadAndRender(true);
                    } catch (err) {
                      new Notice(
                        t("trash_restore_failed").replace(
                          "{detail}",
                          err instanceof Error ? err.message : String(err)
                        ),
                        6000
                      );
                    }
                  })();
                });
                slot.appendChild(restoreBtn);
              }
              if (
                typeof api.storageTrashPurge === "function" ||
                isNativeCapable()
              ) {
                const delBtn = slot.ownerDocument.createElement("button");
                delBtn.type = "button";
                delBtn.className = "pf-kit-btn pf-kit-btn--ghost";
                delBtn.textContent = t("trash_delete_action");
                delBtn.setAttribute(
                  "aria-label",
                  `${t("trash_delete_action")} ${name}`
                );
                delBtn.setAttribute("data-pf-testid", "trash-delete-btn");
                delBtn.addEventListener("click", (ev) => {
                  ev.stopPropagation();
                  new PaperForgeConfirmModal(
                    app,
                    {
                      title: t("trash_delete_confirm_title"),
                      effectLabel: t("trash_delete_confirm_body")
                        .replace("{name}", name)
                        .replace("{size}", fmtBytes(item.bytes)),
                    },
                    () => {
                      void (async () => {
                        try {
                          if (isNativeCapable()) {
                            await startNativeOrLegacyOp(
                              t("trash_purging"),
                              { op: "trash_purge", trashIds: [tid] },
                              async () => ({})
                            );
                            return;
                          }
                          const done = await startNativeOrLegacyOp(
                            t("trash_purging"),
                            null,
                            () =>
                              api.storageTrashPurge!({
                                trashIds: [tid],
                                yes: true,
                              })
                          );
                          if (!done) return;
                          const purgedCnt = Number(done.purged ?? 0);
                          const skippedArr = Array.isArray(done.skipped)
                            ? done.skipped
                            : [];
                          if (purgedCnt === 0 && skippedArr.length > 0) {
                            new Notice(
                              t("trash_purge_refused").replace(
                                "{n}",
                                String(skippedArr.length)
                              ),
                              6000
                            );
                            return;
                          } else if (purgedCnt === 0) {
                            new Notice(t("trash_already_empty"));
                            return;
                          } else {
                            new Notice(
                              t("trash_purged_one")
                                .replace("{name}", name)
                                .replace(
                                  "{elapsed}",
                                  Number(done._elapsedSec ?? 0).toFixed(1)
                                )
                                .replace(
                                  "{size}",
                                  fmtBytes(done.disk_free_delta || done.bytes)
                                )
                            );
                          }
                          await loadAndRender(true);
                        } catch (err) {
                          new Notice(
                            t("trash_purge_failed").replace(
                              "{detail}",
                              err instanceof Error ? err.message : String(err)
                            ),
                            6000
                          );
                        }
                      })();
                    }
                  ).open();
                });
                slot.appendChild(delBtn);
              }
            },
          });
          rowEl.setAttribute("data-pf-trash-id", tid);
        }
      };

      trashSearch.addEventListener("input", () => {
        trashSearchQuery = trashSearch.value;
        renderTrashList();
      });
      renderTrashList();
    }

    // Developer details
    devBody.empty();
    const compTable = devBody.createEl("table", {
      cls: "pf-diag-table pf-storage-table",
    });
    const sorted = [...components].sort(
      (a, b) => Number(b.bytes ?? 0) - Number(a.bytes ?? 0)
    );
    for (const c of sorted) {
      const bytes = Number(c.bytes ?? 0);
      const files = Number(c.files ?? 0);
      if (bytes === 0 && files === 0) continue;
      const tr = compTable.createEl("tr");
      tr.createEl("td", {
        cls: "pf-diag-label",
        text: `${String(c.id ?? "")} (${String(c.kind ?? "")})`,
      });
      tr.createEl("td", {
        cls: "pf-diag-value",
        text: `${fmtBytes(bytes)} · ${Number(c.pct ?? 0).toFixed(1)}% · ${files} files`,
      });
    }
    devBody.createEl("div", {
      cls: "pf-storage-dev-note",
      text: `ocr/*/pages: valid_png=${Number(validPng.pages ?? 0)} (${fmtBytes(validPng.bytes)}), damaged_png=${Number(dmgPng.pages ?? 0)} (${fmtBytes(dmgPng.bytes)}), provider=${Number(provImg.pages ?? 0)} (${fmtBytes(provImg.bytes)})`,
    });

    if (rep.active_op && typeof rep.active_op === "object") {
      applyOpProgress(rep.active_op as Record<string, unknown>);
    }
    if (currentTab === "browser") {
      void loadBrowse(browsePath);
    }
  };

  async function loadAndRender(refresh = false): Promise<void> {
    if (destroyed) return;
    if (!currentRep) {
      statusLine.classList.remove("is-hidden");
      statusLine.className = "setting-item-description pf-storage-status-line";
      statusLine.textContent = refresh
        ? "正在重新计算存储空间…"
        : "正在读取存储概况…";
    } else if (refresh) {
      livePill.classList.remove("is-hidden");
      livePill.textContent = `● ${t("storage_scanning")}`;
      livePill.classList.remove("is-watching");
    }
    try {
      const rep =
        typeof api.storageSnapshot === "function"
          ? await api.storageSnapshot(refresh)
          : await api.storageReport!(refresh);
      if (destroyed) return;
      applySnapshot(rep);
    } catch (err) {
      if (destroyed) return;
      statusLine.classList.remove("is-hidden");
      statusLine.className = "pf-status-err pf-storage-status-line";
      statusLine.textContent = `存储信息加载失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  rescanBtn.addEventListener("click", () => {
    void loadAndRender(true);
  });

  // Subscribe to daemon push events via Obsidian workspace (safe when mocked)
  const ws = app?.workspace as unknown as
    | {
        on?: (name: string, cb: (data: unknown) => void) => unknown;
        offref?: (ref: unknown) => void;
      }
    | undefined;
  const eventRefs: unknown[] = [];
  if (typeof ws?.on === "function") {
    eventRefs.push(
      ws.on("paperforge:storage-updated", (data) => {
        if (data && typeof data === "object") {
          applySnapshot(data as Record<string, unknown>);
        }
      })
    );
    eventRefs.push(
      ws.on("paperforge:storage-op-progress", (data) => {
        if (data && typeof data === "object") {
          applyOpProgress(data as Record<string, unknown>);
        }
      })
    );
  }

  void loadAndRender(Boolean(deps.initialRefresh));

  return {
    destroy: () => {
      destroyed = true;
      if (legacyTimer !== null) {
        window.clearInterval(legacyTimer);
        legacyTimer = null;
      }
      if (typeof ws?.offref === "function") {
        for (const r of eventRefs) ws.offref(r);
      }
    },
    applySnapshot,
    applyOpProgress,
  };
}
