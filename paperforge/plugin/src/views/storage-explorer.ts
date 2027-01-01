import { type App } from "obsidian";
import { pfNotify } from "../services/notify";
import { getActiveLang, t } from "../i18n";
import {
  VaultStateStore,
  type SettledActivitySummary,
} from "../state/vault-store";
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
import { VirtualList } from "./virtual-list";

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
  storageTrashItems?: (params?: {
    groupId?: string;
    query?: string;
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
    groupId?: string;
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
  vaultStore?: VaultStateStore;
  initialRefresh?: boolean;
  resolvePaperTitle?: (key: string) => string;
  onOpenPaper?: (key: string) => void;
  onRunOcrForKeys?: (keys: string[]) => void;
  onActiveOpChange?: (op: { label: string; startedAt: number } | null) => void;
}

function isZhStorage(): boolean {
  return getActiveLang() === "zh";
}

function L(zh: string, en: string): string {
  return isZhStorage() ? zh : en;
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

function formatDiskLabel(
  vaultPath: string,
  freeBytes: number,
  totalBytes: number
): string {
  const winDrive = /^([A-Za-z]:)/.exec(vaultPath);
  const zh = isZhStorage();
  const prefix = winDrive
    ? `${winDrive[1].toUpperCase()} `
    : zh
      ? "磁盘"
      : "Disk ";
  return zh
    ? `${prefix}剩余 ${fmtBytes(freeBytes)} / ${fmtBytes(totalBytes)}`
    : `${prefix}${fmtBytes(freeBytes)} free / ${fmtBytes(totalBytes)}`;
}

function revealButtonLabel(): string {
  const plat =
    typeof process !== "undefined" ? String(process.platform ?? "") : "";
  if (plat === "darwin") return L("在访达中显示", "Reveal in Finder");
  if (plat === "linux") return L("在文件管理器中显示", "Show in Files");
  return t("storage_reveal_in_explorer");
}

function joinNativePath(base: string, rel: string): string {
  if (!base) return rel;
  const sep = base.includes("\\") ? "\\" : "/";
  const cleanBase = base.replace(/[\\/]+$/, "");
  const cleanRel = rel
    .split(/[\\/]+/)
    .filter(Boolean)
    .join(sep);
  return cleanRel ? `${cleanBase}${sep}${cleanRel}` : cleanBase;
}

function revealInOsExplorer(absPath: string): void {
  if (!absPath) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- dynamic Electron shell require for OS file reveal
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
  const store = deps.vaultStore ?? new VaultStateStore();
  const isNativeCapable = () =>
    typeof api.storageSnapshot === "function" &&
    typeof api.storageOpStart === "function";

  let destroyed = false;
  let currentTab: "overview" | "browser" = "overview";
  let currentRep: Record<string, unknown> | null = null;
  let activeTrashFilter = "all";
  let trashSearchQuery = "";
  const expandedGroups = new Set<string>();

  // Browser state
  let browsePath = "";
  let browseReqSeq = 0;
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

  // ── Persistent DOM Skeleton (surgical in-place patching) ──
  const root = parent.createDiv({ cls: "pf-storage-explorer" });

  // 1. Hero Telemetry Card (UI Gallery calm surface)
  const header = root.createDiv({
    cls: "pf-storage-card pf-storage-header",
    attr: { "data-pf-testid": "storage-telemetry-header" },
  });
  const headerTop = header.createDiv({ cls: "pf-storage-telemetry-top" });
  const titleRow = headerTop.createDiv({ cls: "pf-storage-title-row" });
  const titleIcon = titleRow.createSpan({ cls: "pf-storage-title-icon" });
  setPfIcon(titleIcon, "database", 15);
  titleRow.createEl("h3", {
    cls: "pf-storage-title",
    text: t("storage_heading"),
  });
  const totalBadge = titleRow.createSpan({
    cls: "pf-storage-total pf-tnum",
    text: "—",
  });
  const livePill = titleRow.createSpan({
    cls: "pf-storage-live-pill pf-is-hidden",
    text: "",
  });

  const headerActions = headerTop.createDiv({
    cls: "pf-storage-header-actions",
  });
  const diskPill = headerActions.createSpan({
    cls: "pf-storage-disk-pill pf-tnum pf-is-hidden",
    text: "",
    attr: { "data-pf-testid": "storage-disk-gauge" },
  });
  const rescanBtn = headerActions.createEl("button", {
    cls: "pf-kit-btn pf-kit-btn--ghost pf-storage-rescan-btn",
    text: t("storage_rescan"),
    attr: { type: "button", "data-pf-testid": "storage-rescan-btn" },
  });

  // 2. Segmented Distribution Bar + Legend
  const barWrap = header.createDiv({ cls: "pf-storage-bar-wrap" });
  const bar = barWrap.createDiv({ cls: "pf-storage-stacked-bar" });
  const legend = barWrap.createDiv({ cls: "pf-storage-legend" });

  // 3. Paper Readiness Strip + Key Drawer
  const paperStripWrap = header.createDiv({ cls: "pf-storage-paper-wrap" });

  // 4. Live Transfer Dock (determinate + speed + ETA + Cancel)
  const transferDock = root.createDiv({
    cls: "pf-storage-progress is-hidden",
    attr: { "data-pf-testid": "storage-action-progress" },
  });
  const dockTop = transferDock.createDiv({ cls: "pf-storage-progress-top" });
  const dockText = dockTop.createSpan({ cls: "pf-storage-progress-text" });
  const dockCancelBtn = dockTop.createEl("button", {
    cls: "pf-kit-btn pf-kit-btn--ghost pf-storage-dock-cancel pf-is-hidden",
    text: t("storage_cancel"),
    attr: { type: "button", "data-pf-testid": "storage-op-cancel-btn" },
  });
  const dockTrack = transferDock.createDiv({
    cls: "pf-storage-progress-track",
  });
  const dockFill = dockTrack.createDiv({ cls: "pf-storage-progress-fill" });
  const dockSub = transferDock.createDiv({ cls: "pf-storage-progress-sub" });

  dockCancelBtn.addEventListener("click", () => {
    if (!api.storageOpCancel) return;
    dockCancelBtn.disabled = true;
    dockCancelBtn.textContent = t("storage_cancelling");
    void api.storageOpCancel(activeOpJobId).catch(() => undefined);
  });

  // 5. Explorer Tabs (WAI-ARIA Tabs with roving tabindex & keyboard navigation)
  const tabBar = root.createDiv({
    cls: "pf-storage-tabs",
    attr: {
      role: "tablist",
      "aria-label": t("storage_heading"),
    },
  });
  const overviewTabBtn = tabBar.createEl("button", {
    cls: "pf-storage-tab-btn is-active",
    text: t("storage_tab_overview"),
    attr: {
      type: "button",
      role: "tab",
      "aria-selected": "true",
      tabindex: "0",
      "data-pf-testid": "storage-tab-overview",
    },
  });
  const browserTabBtn = tabBar.createEl("button", {
    cls: "pf-storage-tab-btn",
    text: t("storage_tab_browser"),
    attr: {
      type: "button",
      role: "tab",
      "aria-selected": "false",
      tabindex: "-1",
      "data-pf-testid": "storage-tab-browser",
    },
  });
  if (typeof api.storageBrowse !== "function") {
    browserTabBtn.classList.add("pf-is-hidden");
  }

  const statusLine = root.createEl("p", {
    cls: "setting-item-description pf-storage-status-line pf-is-hidden",
  });

  // Tab Panes
  const overviewPane = root.createDiv({
    cls: "pf-storage-pane",
    attr: { role: "tabpanel" },
  });
  const browserPane = root.createDiv({
    cls: "pf-storage-pane is-hidden",
    attr: { role: "tabpanel" },
  });

  const switchTab = (next: "overview" | "browser", focusBtn = false) => {
    currentTab = next;
    const isOverview = next === "overview";
    overviewTabBtn.classList.toggle("is-active", isOverview);
    browserTabBtn.classList.toggle("is-active", !isOverview);
    overviewTabBtn.setAttribute("aria-selected", isOverview ? "true" : "false");
    browserTabBtn.setAttribute("aria-selected", !isOverview ? "true" : "false");
    overviewTabBtn.setAttribute("tabindex", isOverview ? "0" : "-1");
    browserTabBtn.setAttribute("tabindex", !isOverview ? "0" : "-1");
    overviewPane.classList.toggle("is-hidden", !isOverview);
    browserPane.classList.toggle("is-hidden", isOverview);
    if (focusBtn) {
      (isOverview ? overviewTabBtn : browserTabBtn).focus();
    }
    if (next === "browser" && !browseData) {
      void loadBrowse(browsePath);
    }
  };
  overviewTabBtn.addEventListener("click", () => switchTab("overview"));
  browserTabBtn.addEventListener("click", () => switchTab("browser"));
  tabBar.addEventListener("keydown", (ev: KeyboardEvent) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    const visibleTabs: Array<{
      id: "overview" | "browser";
      el: HTMLButtonElement;
    }> = [{ id: "overview", el: overviewTabBtn }];
    if (!browserTabBtn.classList.contains("pf-is-hidden")) {
      visibleTabs.push({ id: "browser", el: browserTabBtn });
    }
    if (visibleTabs.length < 2) return;
    const curIdx = visibleTabs.findIndex((item) => item.id === currentTab);
    let nextIdx = -1;
    if (ev.key === "ArrowRight") {
      nextIdx = (curIdx + 1) % visibleTabs.length;
    } else if (ev.key === "ArrowLeft") {
      nextIdx = (curIdx - 1 + visibleTabs.length) % visibleTabs.length;
    } else if (ev.key === "Home") {
      nextIdx = 0;
    } else if (ev.key === "End") {
      nextIdx = visibleTabs.length - 1;
    }
    if (nextIdx >= 0) {
      ev.preventDefault();
      switchTab(visibleTabs[nextIdx].id, true);
    }
  });

  // Overview Pane Sub-containers (2 calm grouped cards)
  const actionsWrap = overviewPane.createDiv({
    cls: "pf-storage-card pf-storage-actions",
  });

  // Persistent Trash Manager Card (NEVER recreated on snapshot push so hold-to-confirm never aborts!)
  const trashOuter = overviewPane.createDiv({
    cls: "pf-storage-card pf-storage-trash",
    attr: { "data-pf-testid": "storage-trash-card" },
  });
  const trashHeaderRow = trashOuter.createDiv({ cls: "pf-kit-section-header" });
  const trashHeaderLeft = trashHeaderRow.createDiv({
    cls: "pf-kit-section-header-left",
  });
  const trashIconWrap = trashHeaderLeft.createSpan({
    cls: "pf-kit-section-icon",
  });
  setPfIcon(trashIconWrap, "trash-2", 15);
  trashHeaderLeft.createSpan({
    cls: "pf-kit-section-title",
    text: t("trash_title"),
  });
  const trashMetaEl = trashHeaderLeft.createSpan({
    cls: "pf-kit-section-meta",
    text: t("trash_empty_meta"),
  });
  const trashHoldSlot = trashHeaderRow.createDiv({
    cls: "pf-kit-section-right is-hidden",
  });

  if (typeof api.storageTrashPurge === "function" || isNativeCapable()) {
    renderHoldToConfirm(trashHoldSlot, {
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
          const skippedArr = Array.isArray(done.skipped) ? done.skipped : [];
          if (purgedCnt === 0 && skippedArr.length > 0) {
            pfNotify(
              { app: deps.app },
              t("trash_purge_refused").replace(
                "{n}",
                String(skippedArr.length)
              ),
              6000
            );
          } else if (purgedCnt === 0) {
            pfNotify({ app: deps.app }, t("trash_already_empty"));
          } else {
            pfNotify(
              { app: deps.app },
              t("trash_purged_all")
                .replace("{n}", String(purgedCnt))
                .replace("{elapsed}", Number(done._elapsedSec ?? 0).toFixed(1))
                .replace("{size}", fmtBytes(done.disk_free_delta || done.bytes))
            );
          }
          await loadAndRender(true);
        } catch (err) {
          pfNotify(
            { app: deps.app },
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

  // Persistent Trash Controls Bar (filter chips + search box NEVER lose focus on push)
  const trashControlsBar = trashOuter.createDiv({
    cls: "pf-trash-controls is-hidden",
  });
  const trashChipGroup = trashControlsBar.createDiv({
    cls: "pf-trash-filter-chips",
  });
  const trashSearchInput = trashControlsBar.createEl("input", {
    cls: "pf-trash-search-input",
    attr: {
      type: "search",
      placeholder: t("storage_search_placeholder"),
      "data-pf-testid": "trash-search-input",
    },
  });
  trashSearchInput.addEventListener("input", () => {
    trashSearchQuery = trashSearchInput.value;
    if (currentRep) renderTrashBody(currentRep);
  });

  const trashBodyWrap = trashOuter.createDiv({ cls: "pf-storage-trash-body" });

  // Developer breakdown (collapsed by default)
  const devDetails = overviewPane.createEl("details", {
    cls: "pf-storage-details",
  });
  devDetails.createEl("summary", {
    text: L("开发者存储明细", "Technical storage breakdown"),
  });
  const devBody = devDetails.createDiv({ cls: "pf-storage-dev-body" });

  const setWriteControlsDisabled = (disabled: boolean) => {
    const btns = root.querySelectorAll<HTMLButtonElement>(
      ".pf-storage-actions button, .pf-storage-trash button, .pf-storage-rescan-btn, .pf-storage-browser-list button, .pf-storage-batch-btns button"
    );
    btns.forEach((btn) => {
      if (btn === dockCancelBtn) return;
      if (disabled) {
        if (!btn.disabled) {
          btn.setAttribute("data-pf-op-disabled", "1");
          btn.disabled = true;
        }
      } else if (btn.getAttribute("data-pf-op-disabled") === "1") {
        btn.removeAttribute("data-pf-op-disabled");
        btn.disabled = false;
      }
    });
  };

  // Subscribe to exactly-once settlement notices from VaultStateStore
  const unsubSettled = store.onSettled((summary: SettledActivitySummary) => {
    if (destroyed) return;
    opBusy = false;
    setWriteControlsDisabled(false);
    activeOpJobId = "";
    deps.onActiveOpChange?.(null);
    transferDock.classList.add("is-hidden");
    dockCancelBtn.classList.add("pf-is-hidden");

    if (summary.status === "cancelled") {
      pfNotify(
        { app: deps.app },
        L(
          `已取消：已完成 ${summary.movedCount} 项`,
          `Cancelled: completed ${summary.movedCount} item(s)`
        ),
        4000
      );
    } else if (summary.status === "failed") {
      pfNotify(
        { app: deps.app },
        L(
          `操作失败：${summary.errors[0] ?? "请查看日志"}`,
          `Operation failed: ${summary.errors[0] ?? "check logs"}`
        ),
        6000
      );
    } else if (summary.status === "succeeded") {
      if (summary.op === "trash_purge") {
        pfNotify(
          { app: deps.app },
          L(
            `已彻底删除 ${summary.movedCount} 项${summary.diskFreedBytes > 0 ? `，释放空间 ${fmtBytes(summary.diskFreedBytes)}` : ""}`,
            `Permanently deleted ${summary.movedCount} item(s)${summary.diskFreedBytes > 0 ? `, freed ${fmtBytes(summary.diskFreedBytes)}` : ""}`
          )
        );
      } else if (summary.op === "trash_restore") {
        pfNotify(
          { app: deps.app },
          L(
            `已还原 ${summary.movedCount} 项${summary.failedCount > 0 ? `（失败 ${summary.failedCount} 项）` : ""}`,
            `Restored ${summary.movedCount} item(s)${summary.failedCount > 0 ? ` (${summary.failedCount} failed)` : ""}`
          )
        );
      } else {
        pfNotify(
          { app: deps.app },
          L(
            `操作完成：已处理 ${summary.movedCount} 项${summary.failedCount > 0 ? `（失败 ${summary.failedCount} 项）` : ""}`,
            `Completed: processed ${summary.movedCount} item(s)${summary.failedCount > 0 ? ` (${summary.failedCount} failed)` : ""}`
          )
        );
      }
    }
    if (currentTab === "browser") {
      void loadBrowse(browsePath);
    }
  });

  const startNativeOrLegacyOp = async (
    label: string,
    nativeParams:
      | Parameters<NonNullable<StorageApiClient["storageOpStart"]>>[0]
      | null,
    legacyFn: () => Promise<Record<string, unknown>>
  ): Promise<Record<string, unknown> | null> => {
    if (opBusy) {
      pfNotify({ app: deps.app }, t("trash_op_busy"), 4000);
      return null;
    }
    if (nativeParams && isNativeCapable()) {
      const canCancel = nativeParams.op !== "db_compact";
      opBusy = true;
      setWriteControlsDisabled(true);
      const startedAt = Date.now();
      deps.onActiveOpChange?.({ label, startedAt });
      transferDock.classList.remove("is-hidden");
      dockText.textContent = `${label}…`;
      dockSub.textContent = "";
      dockFill.style.width = `${4}%`;
      dockFill.classList.remove("is-indeterminate");
      dockCancelBtn.classList.toggle("pf-is-hidden", !canCancel);
      dockCancelBtn.disabled = false;
      dockCancelBtn.textContent = t("storage_cancel");
      let accepted = false;
      try {
        const res = await api.storageOpStart!(nativeParams);
        const rec = res as Record<string, unknown> | null | undefined;
        if (!rec || rec.ok === false || typeof rec.job_id !== "string") {
          const msg = String(
            rec?.error ??
              rec?.message ??
              L("操作未能启动，请重试。", "Operation could not be started.")
          );
          pfNotify({ app: deps.app }, msg, 6000);
          return rec ?? null;
        }
        activeOpJobId = rec.job_id;
        accepted = true;
        return rec;
      } finally {
        if (!accepted) {
          opBusy = false;
          setWriteControlsDisabled(false);
          activeOpJobId = "";
          deps.onActiveOpChange?.(null);
          transferDock.classList.add("is-hidden");
          dockCancelBtn.classList.add("pf-is-hidden");
        }
      }
    }

    // Legacy fallback for old daemons or unit-test mocks
    opBusy = true;
    setWriteControlsDisabled(true);
    const t0 = Date.now();
    deps.onActiveOpChange?.({ label, startedAt: t0 });
    transferDock.classList.remove("is-hidden");
    dockCancelBtn.classList.add("pf-is-hidden");
    dockFill.style.width = `${100}%`;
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

  const paintRunningProgress = (prog: Record<string, unknown>) => {
    const jobId = String(prog.activity_id ?? prog.job_id ?? "");
    if (jobId) activeOpJobId = jobId;
    const doneFiles = Number(prog.done_files ?? 0);
    const totalFiles = Number(prog.total_files ?? 0);
    const doneBytes = Number(prog.done_bytes ?? 0);
    const totalBytes = Number(prog.total_bytes ?? 0);
    const speedBps = Number(prog.speed_bps ?? 0);
    const etaSec = Number(prog.eta_sec ?? 0);
    const curPath = String(prog.current_path ?? "");
    const opName = String(prog.op ?? "");
    const canCancel = prog.cancellable !== false && opName !== "db_compact";

    const opTitles: Record<string, string> = {
      cache_quarantine: L(
        "正在将页面缓存移入回收站",
        "Moving page cache to Trash"
      ),
      backups_quarantine: L(
        "正在将历史备份移入回收站",
        "Moving historical backups to Trash"
      ),
      trash_move: L(
        "正在将所选项目移入回收站",
        "Moving selected items to Trash"
      ),
      trash_restore: t("trash_restoring"),
      trash_purge: t("trash_purging"),
      db_compact: L(
        "正在压缩并校验检索数据库",
        "Compacting and verifying search database"
      ),
    };
    const title =
      opTitles[opName] ?? L("正在处理存储任务", "Processing storage task");

    opBusy = true;
    transferDock.classList.remove("is-hidden");
    dockCancelBtn.classList.toggle("pf-is-hidden", !canCancel);
    const pct =
      totalBytes > 0
        ? Math.min(100, Math.round((doneBytes / totalBytes) * 100))
        : totalFiles > 0
          ? Math.min(100, Math.round((doneFiles / totalFiles) * 100))
          : 15;
    dockFill.style.width = `${Math.max(4, pct)}%`;
    dockFill.classList.remove("is-indeterminate");
    const parts = [
      totalFiles > 0
        ? L(
            `${doneFiles} / ${totalFiles} 文件`,
            `${doneFiles} / ${totalFiles} files`
          )
        : "",
      totalBytes > 0 ? `${fmtBytes(doneBytes)} / ${fmtBytes(totalBytes)}` : "",
      speedBps > 1024 ? `${fmtBytes(speedBps)}/s` : "",
      etaSec > 1
        ? L(`剩余 ${Math.ceil(etaSec)}s`, `${Math.ceil(etaSec)}s left`)
        : "",
    ].filter(Boolean);
    dockText.textContent = `${title}${parts.length ? ` · ${parts.join(" · ")}` : "…"}`;
    dockSub.textContent = curPath ? curPath.slice(-90) : "";
  };

  const applyOpProgress = (prog: Record<string, unknown>) => {
    if (destroyed) return;
    const status = String(prog.status ?? "");
    if (status === "running" || status === "cancelling") {
      paintRunningProgress(prog);
      store.applyProgress(prog);
      return;
    }
    store.applySettled(prog);
  };

  // ── Browser Pane (Windowed VirtualList inside calm UI Gallery card) ──
  const browserCard = browserPane.createDiv({
    cls: "pf-storage-card pf-storage-browser-card",
  });
  const browserControls = browserCard.createDiv({
    cls: "pf-storage-browser-bar",
  });
  const breadcrumbsEl = browserControls.createDiv({
    cls: "pf-storage-breadcrumbs",
  });
  const browserTools = browserControls.createDiv({
    cls: "pf-storage-browser-tools",
  });
  const searchInput = browserTools.createEl("input", {
    cls: "pf-storage-search",
    attr: {
      type: "search",
      placeholder: t("storage_search_placeholder"),
      "data-pf-testid": "storage-browser-search",
    },
  });
  const sortSelect = browserTools.createEl("select", {
    cls: "pf-storage-sort",
    attr: { "data-pf-testid": "storage-browser-sort" },
  });
  for (const opt of [
    { val: "size:desc", label: t("storage_sort_size_desc") },
    { val: "mtime:desc", label: t("storage_sort_mtime_desc") },
    { val: "name:asc", label: t("storage_sort_name_asc") },
  ]) {
    const o = sortSelect.createEl("option", { text: opt.label });
    o.value = opt.val;
  }

  const safetyBar = browserCard.createDiv({ cls: "pf-storage-safety-bar" });
  const safetyChips: Array<{ id: string; label: string }> = [
    { id: "all", label: t("storage_safety_all") },
    { id: "cache", label: t("storage_safety_cache") },
    { id: "recovery", label: t("storage_safety_recovery") },
    { id: "rebuildable", label: t("storage_safety_rebuildable") },
    { id: "permanent", label: t("storage_safety_permanent") },
  ];
  for (const ch of safetyChips) {
    const btn = safetyBar.createEl("button", {
      cls: `pf-trash-filter-chip${ch.id === "all" ? " is-active" : ""}`,
      text: ch.label,
      attr: { type: "button", "data-pf-safety": ch.id },
    });
    btn.addEventListener("click", () => {
      browseSafety = ch.id;
      safetyBar.querySelectorAll(".pf-trash-filter-chip").forEach((el) => {
        el.classList.toggle(
          "is-active",
          el.getAttribute("data-pf-safety") === browseSafety
        );
      });
      void loadBrowse(browsePath);
    });
  }

  const batchBar = browserCard.createDiv({
    cls: "pf-storage-batch-bar is-hidden",
    attr: { "data-pf-testid": "storage-browser-batch-bar" },
  });
  const batchInfo = batchBar.createSpan({
    cls: "pf-storage-batch-info pf-tnum",
  });
  const batchBtns = batchBar.createDiv({ cls: "pf-storage-batch-btns" });
  const batchTrashBtn = batchBtns.createEl("button", {
    cls: "pf-kit-btn pf-kit-btn--secondary",
    text: t("storage_move_to_trash"),
    attr: { type: "button", "data-pf-testid": "browser-batch-trash-btn" },
  });
  const batchClearBtn = batchBtns.createEl("button", {
    cls: "pf-kit-btn pf-kit-btn--ghost",
    text: t("storage_clear_selection"),
    attr: { type: "button" },
  });

  const browserListHost = browserCard.createDiv({
    cls: "pf-storage-browser-list",
  });
  const browserEmptyHost = browserCard.createDiv({
    cls: "pf-storage-browser-empty pf-is-hidden",
  });
  let browserVList: VirtualList<Record<string, unknown>> | null = null;
  let browserMaxBytes = 1;
  const trashDrillVLists = new Map<
    string,
    VirtualList<Record<string, unknown>>
  >();

  const updateBatchBar = () => {
    if (selectedBrowsePaths.size === 0) {
      batchBar.classList.add("is-hidden");
      return;
    }
    let total = 0;
    for (const b of selectedBrowsePaths.values()) total += b;
    batchBar.classList.remove("is-hidden");
    batchInfo.textContent = L(
      `已选 ${selectedBrowsePaths.size} 项 · ${fmtBytes(total)}`,
      `Selected ${selectedBrowsePaths.size} item(s) · ${fmtBytes(total)}`
    );
  };

  batchClearBtn.addEventListener("click", () => {
    selectedBrowsePaths.clear();
    updateBatchBar();
    renderBrowserEntries();
  });

  batchTrashBtn.addEventListener("click", () => {
    if (selectedBrowsePaths.size === 0) return;
    const paths = Array.from(selectedBrowsePaths.keys());
    let total = 0;
    for (const b of selectedBrowsePaths.values()) total += b;
    new PaperForgeConfirmModal(
      app,
      {
        title: t("storage_move_to_trash"),
        effectLabel: L(
          `将所选 ${paths.length} 项（约 ${fmtBytes(total)}）安全移入回收站，可在回收站随时还原。`,
          `Safely move ${paths.length} selected item(s) (~${fmtBytes(total)}) to Trash. You can restore them anytime.`
        ),
      },
      () => {
        selectedBrowsePaths.clear();
        updateBatchBar();
        void startNativeOrLegacyOp(
          L("正在将所选项目移入回收站", "Moving selected items to Trash"),
          { op: "trash_move", paths },
          async () => ({})
        ).catch((err) => {
          pfNotify(
            { app: deps.app },
            L(
              `移入回收站失败：${err instanceof Error ? err.message : String(err)}`,
              `Failed to move to Trash: ${err instanceof Error ? err.message : String(err)}`
            )
          );
        });
      }
    ).open();
  });

  let searchTimer: number | null = null;
  searchInput.addEventListener("input", () => {
    browseQuery = searchInput.value;
    if (searchTimer !== null) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      void loadBrowse(browsePath);
    }, 150);
  });

  sortSelect.addEventListener("change", () => {
    const [sb, sd] = sortSelect.value.split(":");
    browseSortBy = (sb as "size" | "mtime" | "name") || "size";
    browseSortDir = (sd as "desc" | "asc") || "desc";
    void loadBrowse(browsePath);
  });

  const renderBrowserRow = (
    row: HTMLElement,
    ent: Record<string, unknown>,
    maxBytes: number
  ) => {
    const doc = row.ownerDocument;
    row.className = "pf-vlist-row pf-storage-browser-row";
    const name = String(ent.name ?? "");
    const rel = String(ent.rel_path ?? "");
    row.setAttribute("data-pf-rel", rel);
    const isDir = Boolean(ent.is_dir);
    const bytes = Number(ent.bytes ?? 0);
    const files = Number(ent.files ?? 0);
    const mtime = ent.mtime;
    const safety = String(ent.safety ?? "rebuildable");
    const reclaimable = Boolean(ent.reclaimable);
    const protectedConflict = Boolean(ent.protected_conflict);
    const paperTitle = String(ent.paper_title ?? "").trim();

    const mk = (tag: string, cls: string, text?: string) => {
      const el = doc.createElement(tag);
      el.className = cls;
      if (text !== undefined) el.textContent = text;
      return el;
    };

    const cbCell = mk("div", "pf-storage-br-check");
    row.appendChild(cbCell);
    if (reclaimable) {
      const cb = mk("input", "pf-storage-row-check") as HTMLInputElement;
      cb.type = "checkbox";
      cb.setAttribute("aria-label", name);
      cb.checked = selectedBrowsePaths.has(rel);
      cb.addEventListener("change", () => {
        if (cb.checked) selectedBrowsePaths.set(rel, bytes);
        else selectedBrowsePaths.delete(rel);
        updateBatchBar();
      });
      cbCell.appendChild(cb);
    }

    const iconCell = mk("span", "pf-storage-br-icon");
    row.appendChild(iconCell);
    setPfIcon(iconCell, isDir ? "folder" : "file-text", 15);

    const nameCell = mk("div", "pf-storage-br-name-wrap");
    row.appendChild(nameCell);
    if (isDir) {
      const linkBtn = mk(
        "button",
        "pf-storage-br-link pf-storage-row-name",
        name
      ) as HTMLButtonElement;
      linkBtn.type = "button";
      linkBtn.addEventListener("click", () => {
        selectedBrowsePaths.clear();
        updateBatchBar();
        void loadBrowse(rel);
      });
      nameCell.appendChild(linkBtn);
    } else {
      nameCell.appendChild(
        mk("span", "pf-storage-br-name pf-storage-row-name", name)
      );
    }
    if (paperTitle) {
      nameCell.appendChild(mk("div", "pf-storage-br-subtitle", paperTitle));
    }

    const safetyCell = mk("div", "pf-storage-br-safety");
    row.appendChild(safetyCell);
    const badgeLabel = protectedConflict
      ? t("storage_protected_conflict")
      : safety === "permanent"
        ? t("storage_safety_permanent")
        : safety === "cache"
          ? t("storage_safety_cache")
          : safety === "recovery"
            ? t("storage_safety_recovery")
            : t("storage_safety_rebuildable");
    const badgeTone = protectedConflict
      ? "danger"
      : safety === "permanent"
        ? "success"
        : safety === "cache"
          ? "warning"
          : "neutral";
    renderBadge(safetyCell, badgeLabel, badgeTone);

    const sizeCell = mk("div", "pf-storage-br-size");
    row.appendChild(sizeCell);
    sizeCell.appendChild(
      mk(
        "div",
        "pf-storage-br-size-txt pf-tnum",
        `${fmtBytes(bytes)}${isDir && files > 0 ? L(` · ${files} 项`, ` · ${files} items`) : ""}`
      )
    );
    const ratio =
      maxBytes > 0 ? Math.max(2, Math.round((bytes / maxBytes) * 100)) : 0;
    const miniBar = mk("div", "pf-storage-mini-bar");
    const miniFill = mk("div", "pf-storage-mini-fill");
    miniFill.style.width = `${Math.min(100, ratio)}%`;
    miniBar.appendChild(miniFill);
    sizeCell.appendChild(miniBar);

    row.appendChild(mk("div", "pf-storage-br-date pf-tnum", fmtDate(mtime)));

    const rowActions = mk("div", "pf-storage-br-actions");
    row.appendChild(rowActions);
    const engineDir = String(currentRep?.engine_dir ?? "");
    if (engineDir) {
      const abs = joinNativePath(engineDir, rel);
      const revealBtn = mk(
        "button",
        "pf-kit-btn pf-kit-btn--ghost",
        revealButtonLabel()
      ) as HTMLButtonElement;
      revealBtn.type = "button";
      revealBtn.addEventListener("click", () => revealInOsExplorer(abs));
      rowActions.appendChild(revealBtn);
    }
    if (reclaimable) {
      const trashBtn = mk(
        "button",
        "pf-kit-btn pf-kit-btn--ghost",
        t("storage_move_to_trash")
      ) as HTMLButtonElement;
      trashBtn.type = "button";
      trashBtn.setAttribute("data-pf-testid", "browser-row-trash-btn");
      trashBtn.addEventListener("click", () => {
        new PaperForgeConfirmModal(
          app,
          {
            title: t("storage_move_to_trash"),
            effectLabel: L(
              `将 ${name} (${fmtBytes(bytes)}) 移入 .paperforge/trash 回收站，可随时还原。`,
              `Move ${name} (${fmtBytes(bytes)}) to Trash (.paperforge/trash). You can restore it anytime.`
            ),
          },
          () => {
            void startNativeOrLegacyOp(
              L("正在移入回收站", "Moving to Trash"),
              { op: "trash_move", paths: [rel] },
              async () => ({})
            ).catch((err) => {
              pfNotify(
                { app: deps.app },
                L(
                  `移入回收站失败：${err instanceof Error ? err.message : String(err)}`,
                  `Failed to move to Trash: ${err instanceof Error ? err.message : String(err)}`
                )
              );
            });
          }
        ).open();
      });
      rowActions.appendChild(trashBtn);
    }
  };

  function renderBrowserEntries(): void {
    breadcrumbsEl.empty();
    const crumbs = Array.isArray(browseData?.breadcrumbs)
      ? (browseData!.breadcrumbs as Array<Record<string, unknown>>)
      : [{ name: ".paperforge", path: "" }];
    crumbs.forEach((c, idx) => {
      if (idx > 0) {
        breadcrumbsEl.createSpan({ cls: "pf-storage-crumb-sep", text: "›" });
      }
      const btn = breadcrumbsEl.createEl("button", {
        cls: `pf-storage-crumb${idx === crumbs.length - 1 ? " is-current" : ""}`,
        text: String(c.name ?? ""),
        attr: { type: "button" },
      });
      btn.addEventListener("click", () => {
        selectedBrowsePaths.clear();
        updateBatchBar();
        void loadBrowse(String(c.path ?? ""));
      });
    });

    const entries = Array.isArray(browseData?.entries)
      ? (browseData!.entries as Array<Record<string, unknown>>)
      : [];
    const totalEntries = Number(browseData?.total_entries ?? entries.length);
    const totalBytes = Number(browseData?.total_bytes ?? 0);

    if (entries.length === 0) {
      browserListHost.classList.add("pf-is-hidden");
      browserEmptyHost.classList.remove("pf-is-hidden");
      browserEmptyHost.empty();
      renderEmptyState(browserEmptyHost, {
        icon: "folder",
        title: L(
          "当前目录没有符合条件的项目",
          "No matching items in this folder"
        ),
      });
      return;
    }

    browserEmptyHost.classList.add("pf-is-hidden");
    browserListHost.classList.remove("pf-is-hidden");
    browserMaxBytes = Math.max(1, totalBytes, Number(entries[0]?.bytes ?? 0));

    if (!browserVList) {
      browserListHost.empty();
      browserVList = new VirtualList<Record<string, unknown>>(browserListHost, {
        rowHeight: 54,
        maxHeightPx: 420,
        renderRow: (row, ent) => renderBrowserRow(row, ent, browserMaxBytes),
      });
    }

    browserVList.setRemoteSource(
      totalEntries,
      0,
      entries,
      async (offset, limit) => {
        if (typeof api.storageBrowse !== "function") return [];
        const page = await api.storageBrowse({
          path: browsePath,
          sortBy: browseSortBy,
          sortDir: browseSortDir,
          query: browseQuery,
          safety: browseSafety,
          offset,
          limit,
        });
        return Array.isArray(page.entries)
          ? (page.entries as Array<Record<string, unknown>>)
          : [];
      }
    );
  }

  async function loadBrowse(targetPath: string): Promise<void> {
    browsePath = targetPath;
    if (typeof api.storageBrowse !== "function") return;
    const reqSeq = ++browseReqSeq;
    browserListHost.classList.add("pf-is-hidden");
    browserEmptyHost.classList.remove("pf-is-hidden");
    browserEmptyHost.empty();
    const loadingEl = browserEmptyHost.createDiv({
      cls: "pf-storage-inline-state",
      attr: { "data-pf-testid": "storage-browse-loading" },
    });
    loadingEl.createSpan({
      text: L("正在加载目录内容…", "Loading folder contents…"),
    });
    try {
      const data = await api.storageBrowse({
        path: browsePath,
        sortBy: browseSortBy,
        sortDir: browseSortDir,
        query: browseQuery,
        safety: browseSafety,
        offset: 0,
        limit: 200,
      });
      if (destroyed || reqSeq !== browseReqSeq) return;
      browseData = data;
      renderBrowserEntries();
    } catch (err) {
      if (destroyed || reqSeq !== browseReqSeq) return;
      browserListHost.classList.add("pf-is-hidden");
      browserEmptyHost.classList.remove("pf-is-hidden");
      browserEmptyHost.empty();
      const errBox = browserEmptyHost.createDiv({
        cls: "pf-storage-inline-state is-error",
        attr: {
          role: "alert",
          "data-pf-testid": "storage-browse-error",
        },
      });
      errBox.createSpan({
        text: L(
          "目录内容加载失败，原文件未受影响，请重试。",
          "Could not load folder contents. Your files are unaffected — please retry."
        ),
      });
      const retryBtn = errBox.createEl("button", {
        cls: "pf-kit-btn pf-kit-btn--ghost",
        text: t("retry"),
        attr: {
          type: "button",
          "data-pf-testid": "storage-browse-retry",
        },
      });
      retryBtn.addEventListener("click", () => {
        void loadBrowse(targetPath);
      });
      if (err instanceof Error && err.message) {
        const det = errBox.createEl("details", {
          cls: "pf-quarantine-tech-details",
        });
        det.createEl("summary", {
          text: L("技术详情", "Technical details"),
        });
        det.createDiv({ text: err.message });
      }
    }
  }

  // ── Trash Body Renderer (preserves Trash Header + Controls Bar!) ──
  function renderTrashBody(rep: Record<string, unknown>): void {
    const trash = (rep.trash as Record<string, unknown> | undefined) ?? {};
    const trashCount = Number(trash.total_items ?? trash.count ?? 0);
    const trashBytes = Number(trash.total_bytes ?? trash.bytes ?? 0);
    const groups = Array.isArray(trash.groups)
      ? (trash.groups as Array<Record<string, unknown>>)
      : null;
    const flatItems = Array.isArray(trash.items)
      ? (trash.items as Array<Record<string, unknown>>)
      : [];

    // Update persistent header & hold-to-confirm visibility WITHOUT destroying button DOM
    trashMetaEl.textContent =
      trashCount > 0
        ? t("trash_meta")
            .replace("{n}", String(trashCount))
            .replace("{size}", fmtBytes(trashBytes))
        : t("trash_empty_meta");
    trashHoldSlot.classList.toggle(
      "is-hidden",
      !(
        trashCount > 0 &&
        (typeof api.storageTrashPurge === "function" || isNativeCapable())
      )
    );

    trashBodyWrap.empty();
    if (trashCount === 0) {
      trashControlsBar.classList.add("is-hidden");
      renderEmptyState(trashBodyWrap, {
        icon: "check-circle",
        title: t("trash_empty_title"),
        subtitle: t("trash_empty_subtitle"),
      });
      return;
    }

    // Grouped view (v2 Rust engine): hide clutter filter/search when only 1 group exists
    if (groups && groups.length > 0) {
      trashControlsBar.classList.toggle("is-hidden", groups.length <= 1);
      if (groups.length > 1) {
        const catCounts: Record<string, number> = { all: trashCount };
        for (const g of groups) {
          const c = String(g.category ?? "other");
          catCounts[c] = (catCounts[c] ?? 0) + Number(g.item_count ?? 0);
        }
        const catLabels: Array<{ id: string; label: string }> = [
          {
            id: "all",
            label: `${t("trash_filter_all")} (${catCounts.all ?? 0})`,
          },
          ...(catCounts.page_cache
            ? [
                {
                  id: "page_cache",
                  label: `${t("trash_category_page_cache")} (${catCounts.page_cache})`,
                },
              ]
            : []),
          ...(catCounts.backups
            ? [
                {
                  id: "backups",
                  label: `${t("trash_category_db_backup")} (${catCounts.backups})`,
                },
              ]
            : []),
          ...(catCounts.other
            ? [
                {
                  id: "other",
                  label: L(
                    `其他 (${catCounts.other})`,
                    `Other (${catCounts.other})`
                  ),
                },
              ]
            : []),
        ];
        trashChipGroup.empty();
        for (const chip of catLabels) {
          const b = trashChipGroup.createEl("button", {
            cls: `pf-trash-filter-chip${activeTrashFilter === chip.id ? " is-active" : ""}`,
            text: chip.label,
            attr: { type: "button", "data-pf-trash-filter": chip.id },
          });
          b.addEventListener("click", () => {
            activeTrashFilter = chip.id;
            renderTrashBody(rep);
          });
        }
      }

      const q = trashSearchQuery.trim().toLowerCase();
      const filteredGroups = groups.filter((g) => {
        if (
          activeTrashFilter !== "all" &&
          String(g.category ?? "other") !== activeTrashFilter
        ) {
          return false;
        }
        if (q) {
          const name = String(g.display_name ?? "").toLowerCase();
          const keys = Array.isArray(g.sample_keys)
            ? (g.sample_keys as string[]).join(" ").toLowerCase()
            : "";
          return name.includes(q) || keys.includes(q);
        }
        return true;
      });

      if (filteredGroups.length === 0) {
        const emptyBox = renderEmptyState(trashBodyWrap, {
          icon: "search",
          title: L(
            "当前筛选条件下暂无回收站项目",
            "No Trash items match the current filter"
          ),
          subtitle: L(
            "尝试调整搜索词，或清除筛选查看全部回收站项目。",
            "Try a different search term or clear the filter to view all Trash items."
          ),
          actionLabel: t("uikit_filter_clear"),
          onAction: () => {
            activeTrashFilter = "all";
            trashSearchQuery = "";
            trashSearchInput.value = "";
            renderTrashBody(rep);
          },
        });
        emptyBox.setAttribute("data-pf-testid", "trash-filter-empty");
        emptyBox
          .querySelector("button")
          ?.setAttribute("data-pf-testid", "trash-filter-clear");
        return;
      }

      const listEl = trashBodyWrap.createDiv({ cls: "pf-trash-list" });
      for (const g of filteredGroups) {
        const gid = String(g.group_id ?? "");
        const disp = String(g.display_name ?? gid);
        const cat = String(g.category ?? "other");
        const count = Number(g.item_count ?? 0);
        const bytes = Number(g.total_bytes ?? 0);
        const singleTid = String(g.single_trash_id ?? "");
        const catBadgeText =
          cat === "page_cache"
            ? t("trash_category_page_cache")
            : cat === "backups"
              ? t("trash_category_db_backup")
              : t("trash_category_other");

        const card = listEl.createDiv({
          cls: "pf-trash-group-card",
          attr: { "data-pf-trash-group": gid },
        });
        const row = card.createDiv({ cls: "pf-trash-group-row" });
        const info = row.createDiv({ cls: "pf-trash-group-info" });
        info.createEl("div", {
          cls: "pf-trash-group-title",
          text: `${disp}${count > 1 ? L(` · ${count} 项`, ` · ${count} items`) : ""}`,
        });
        info.createEl("div", {
          cls: "pf-trash-group-meta pf-tnum",
          text: `${fmtBytes(bytes)}${g.date_label ? ` · ${String(g.date_label)}` : ""}`,
        });

        const actions = row.createDiv({ cls: "pf-trash-row-actions" });
        renderBadge(actions, catBadgeText, "neutral");

        if (count > 1 && typeof api.storageTrashItems === "function") {
          const isExpanded = expandedGroups.has(gid);
          const expandBtn = actions.createEl("button", {
            cls: "pf-kit-btn pf-kit-btn--ghost",
            text: isExpanded
              ? L("收起", "Collapse")
              : L("展开明细", "View items"),
            attr: {
              type: "button",
              "data-pf-testid": "trash-group-expand-btn",
            },
          });
          expandBtn.addEventListener("click", () => {
            if (expandedGroups.has(gid)) expandedGroups.delete(gid);
            else expandedGroups.add(gid);
            renderTrashBody(rep);
          });
        }

        const restoreBtn = actions.createEl("button", {
          cls: "pf-kit-btn pf-kit-btn--ghost",
          text:
            count > 1
              ? L("整批还原", "Restore all")
              : t("trash_restore_action"),
          attr: { type: "button" },
        });
        restoreBtn.addEventListener("click", () => {
          new PaperForgeConfirmModal(
            app,
            {
              title:
                count > 1
                  ? L("整批还原", "Restore all")
                  : t("trash_restore_action"),
              effectLabel: L(
                `将 ${disp}（${count} 项，${fmtBytes(bytes)}）还原到原位置。`,
                `Restore ${disp} (${count} item(s), ${fmtBytes(bytes)}) to their original location.`
              ),
            },
            () => {
              void startNativeOrLegacyOp(
                t("trash_restoring"),
                count === 1 && singleTid
                  ? { op: "trash_restore", trashIds: [singleTid] }
                  : { op: "trash_restore", groupId: gid },
                async () => ({})
              ).catch((err) => {
                pfNotify(
                  { app: deps.app },
                  L(
                    `还原失败：${err instanceof Error ? err.message : String(err)}`,
                    `Restore failed: ${err instanceof Error ? err.message : String(err)}`
                  )
                );
              });
            }
          ).open();
        });

        const purgeBtn = actions.createEl("button", {
          cls: "pf-kit-btn pf-kit-btn--ghost pf-trash-del-btn",
          text:
            count > 1
              ? L("彻底删除", "Delete permanently")
              : t("trash_delete_action"),
          attr: {
            type: "button",
            ...(singleTid ? { "data-pf-testid": "trash-delete-btn" } : {}),
          },
        });
        purgeBtn.addEventListener("click", () => {
          new PaperForgeConfirmModal(
            app,
            {
              title: t("trash_delete_confirm_title").replace("{name}", disp),
              effectLabel: L(
                `彻底删除 ${disp}（${count} 项，${fmtBytes(bytes)}）？此操作不可撤销。`,
                `Permanently delete ${disp} (${count} item(s), ${fmtBytes(bytes)})? This cannot be undone.`
              ),
            },
            () => {
              void startNativeOrLegacyOp(
                t("trash_purging"),
                count === 1 && singleTid
                  ? { op: "trash_purge", trashIds: [singleTid] }
                  : { op: "trash_purge", groupId: gid },
                async () => ({})
              ).catch((err) => {
                pfNotify(
                  { app: deps.app },
                  L(
                    `删除失败：${err instanceof Error ? err.message : String(err)}`,
                    `Delete failed: ${err instanceof Error ? err.message : String(err)}`
                  )
                );
              });
            }
          ).open();
        });

        if (
          expandedGroups.has(gid) &&
          typeof api.storageTrashItems === "function"
        ) {
          const drillHost = card.createDiv({ cls: "pf-trash-group-drill" });
          const loadDrillItems = (): void => {
            drillHost.empty();
            const loadingRow = drillHost.createDiv({
              cls: "pf-storage-inline-state",
              attr: { "data-pf-testid": "trash-drill-loading" },
            });
            loadingRow.createSpan({
              text: L("正在加载明细…", "Loading items…"),
            });
            void api.storageTrashItems!({
              groupId: gid,
              query: trashSearchQuery,
              offset: 0,
              limit: 100,
            })
              .then((res) => {
                if (destroyed || !card.contains(drillHost)) return;
                drillHost.empty();
                const tot = Number(res.total ?? 0);
                const rows = Array.isArray(res.items)
                  ? (res.items as Array<Record<string, unknown>>)
                  : [];
                if (rows.length === 0) {
                  const emptyRow = drillHost.createDiv({
                    cls: "pf-storage-inline-state",
                  });
                  emptyRow.createSpan({
                    text: L("暂无匹配的明细项", "No matching items"),
                  });
                  return;
                }
                trashDrillVLists.get(gid)?.destroy?.();
                const vl = new VirtualList<Record<string, unknown>>(drillHost, {
                  rowHeight: 34,
                  maxHeightPx: 240,
                  renderRow: (rEl, item) => {
                    const doc = rEl.ownerDocument;
                    rEl.className = "pf-vlist-row pf-trash-drill-row";
                    const nm = doc.createElement("span");
                    nm.className = "pf-trash-drill-name";
                    nm.textContent = String(item.display_name ?? "");
                    const pk = doc.createElement("span");
                    pk.className = "pf-trash-drill-key pf-tnum";
                    pk.textContent = String(item.paper_key ?? "");
                    const sz = doc.createElement("span");
                    sz.className = "pf-trash-drill-size pf-tnum";
                    sz.textContent = fmtBytes(item.bytes);
                    rEl.appendChild(nm);
                    rEl.appendChild(pk);
                    rEl.appendChild(sz);
                  },
                });
                trashDrillVLists.set(gid, vl);
                vl.setRemoteSource(tot, 0, rows, async (offset, limit) => {
                  const p = await api.storageTrashItems!({
                    groupId: gid,
                    query: trashSearchQuery,
                    offset,
                    limit,
                  });
                  return Array.isArray(p.items)
                    ? (p.items as Array<Record<string, unknown>>)
                    : [];
                });
              })
              .catch((err) => {
                if (destroyed || !card.contains(drillHost)) return;
                drillHost.empty();
                const errRow = drillHost.createDiv({
                  cls: "pf-storage-inline-state is-error",
                  attr: {
                    role: "alert",
                    "data-pf-testid": "trash-drill-error",
                  },
                });
                errRow.createSpan({
                  text: L(
                    "明细加载失败，回收站文件未受影响，请重试。",
                    "Could not load items. Trash files are unaffected — please retry."
                  ),
                });
                const retryBtn = errRow.createEl("button", {
                  cls: "pf-kit-btn pf-kit-btn--ghost",
                  text: t("retry"),
                  attr: {
                    type: "button",
                    "data-pf-testid": "trash-drill-retry",
                  },
                });
                retryBtn.addEventListener("click", () => loadDrillItems());
                if (err instanceof Error && err.message) {
                  const det = errRow.createEl("details", {
                    cls: "pf-quarantine-tech-details",
                  });
                  det.createEl("summary", {
                    text: L("技术详情", "Technical details"),
                  });
                  det.createDiv({ text: err.message });
                }
              });
          };
          loadDrillItems();
        }
      }
      return;
    }

    // Legacy flat Trash items fallback (keeps unit tests 100% compatible)
    trashControlsBar.classList.remove("is-hidden");
    const catCounts: Record<string, number> = { all: flatItems.length };
    for (const it of flatItems) {
      const cat = String(it.category ?? "other");
      catCounts[cat] = (catCounts[cat] ?? 0) + 1;
    }
    trashChipGroup.empty();
    for (const chip of [
      { id: "all", label: `${t("trash_filter_all")} (${catCounts.all ?? 0})` },
      ...(catCounts.page_cache
        ? [
            {
              id: "page_cache",
              label: `${t("trash_category_page_cache")} (${catCounts.page_cache})`,
            },
          ]
        : []),
      ...(catCounts.backups
        ? [
            {
              id: "backups",
              label: `${t("trash_category_db_backup")} (${catCounts.backups})`,
            },
          ]
        : []),
    ]) {
      const b = trashChipGroup.createEl("button", {
        cls: `pf-trash-filter-chip${activeTrashFilter === chip.id ? " is-active" : ""}`,
        text: chip.label,
        attr: { type: "button", "data-pf-trash-filter": chip.id },
      });
      b.addEventListener("click", () => {
        activeTrashFilter = chip.id;
        renderTrashBody(rep);
      });
    }

    const q = trashSearchQuery.trim().toLowerCase();
    const filtered = flatItems.filter((it) => {
      if (
        activeTrashFilter !== "all" &&
        String(it.category ?? "other") !== activeTrashFilter
      ) {
        return false;
      }
      if (q) {
        const haystack =
          `${String(it.display_name ?? "")} ${String(it.paper_key ?? "")}`.toLowerCase();
        return haystack.includes(q);
      }
      return true;
    });

    if (filtered.length === 0) {
      const emptyBox = renderEmptyState(trashBodyWrap, {
        icon: "search",
        title: L(
          "当前筛选条件下暂无回收站项目",
          "No Trash items match the current filter"
        ),
        subtitle: L(
          "尝试调整搜索词，或清除筛选查看全部回收站项目。",
          "Try a different search term or clear the filter to view all Trash items."
        ),
        actionLabel: t("uikit_filter_clear"),
        onAction: () => {
          activeTrashFilter = "all";
          trashSearchQuery = "";
          trashSearchInput.value = "";
          renderTrashBody(rep);
        },
      });
      emptyBox.setAttribute("data-pf-testid", "trash-filter-empty");
      emptyBox
        .querySelector("button")
        ?.setAttribute("data-pf-testid", "trash-filter-clear");
      return;
    }

    const listEl = trashBodyWrap.createDiv({ cls: "pf-trash-list" });
    for (const it of filtered.slice(0, 80)) {
      const tid = String(it.trash_id ?? "");
      const name = String(it.display_name ?? tid);
      const bytes = Number(it.bytes ?? 0);
      const cat = String(it.category ?? "other");
      const dateStr = String(it.trashed_at ?? "").slice(0, 10);
      const pkey = String(it.paper_key ?? "");
      const catBadgeText =
        cat === "page_cache"
          ? t("trash_category_page_cache")
          : cat === "backups"
            ? t("trash_category_db_backup")
            : t("trash_category_other");
      const rowEl = renderListItem(listEl, {
        title: name,
        subtitle: `${pkey ? `${pkey} · ` : ""}${dateStr} · ${fmtBytes(bytes)}`,
        renderStart: (slot) => {
          setPfIcon(slot, cat === "page_cache" ? "file-text" : "database", 15);
        },
        renderEnd: (slot) => {
          const doc = slot.ownerDocument;
          slot.classList.add("pf-trash-row-actions");
          renderBadge(slot, catBadgeText, "neutral");
          if (typeof api.storageTrashRestore === "function") {
            const restBtn = doc.createElement("button");
            restBtn.type = "button";
            restBtn.className = "pf-kit-btn pf-kit-btn--ghost";
            restBtn.textContent = t("trash_restore_action");
            restBtn.setAttribute(
              "aria-label",
              `${t("trash_restore_action")} ${name}`
            );
            restBtn.setAttribute("data-pf-testid", "trash-restore-btn");
            slot.appendChild(restBtn);
            restBtn.addEventListener("click", () => {
              void (async () => {
                try {
                  const done = await startNativeOrLegacyOp(
                    t("trash_restoring"),
                    null,
                    () => api.storageTrashRestore!(tid)
                  );
                  if (!done) return;
                  pfNotify(
                    { app: deps.app },
                    t("trash_restored").replace("{name}", name)
                  );
                  await loadAndRender(true);
                } catch (err) {
                  pfNotify(
                    { app: deps.app },
                    t("trash_restore_failed").replace(
                      "{detail}",
                      err instanceof Error ? err.message : String(err)
                    ),
                    6000
                  );
                }
              })();
            });
          }
          if (typeof api.storageTrashPurge === "function") {
            const delBtn = doc.createElement("button");
            delBtn.type = "button";
            delBtn.className = "pf-kit-btn pf-kit-btn--ghost pf-trash-del-btn";
            delBtn.textContent = t("trash_delete_action");
            delBtn.setAttribute(
              "aria-label",
              `${t("trash_delete_action")} ${name}`
            );
            delBtn.setAttribute("data-pf-testid", "trash-delete-btn");
            slot.appendChild(delBtn);
            delBtn.addEventListener("click", () => {
              new PaperForgeConfirmModal(
                app,
                {
                  title: t("trash_delete_confirm_title").replace(
                    "{name}",
                    name
                  ),
                  effectLabel: t("trash_delete_confirm_body").replace(
                    "{size}",
                    fmtBytes(bytes)
                  ),
                },
                () => {
                  void (async () => {
                    try {
                      const done = await startNativeOrLegacyOp(
                        t("trash_purging"),
                        null,
                        () =>
                          api.storageTrashPurge!({ trashIds: [tid], yes: true })
                      );
                      if (!done) return;
                      const purgedCnt = Number(done.purged ?? 0);
                      const skippedArr = Array.isArray(done.skipped)
                        ? done.skipped
                        : [];
                      if (purgedCnt === 0 && skippedArr.length > 0) {
                        pfNotify(
                          { app: deps.app },
                          t("trash_purge_refused").replace(
                            "{n}",
                            String(skippedArr.length)
                          ),
                          6000
                        );
                        return;
                      } else if (purgedCnt === 0) {
                        pfNotify({ app: deps.app }, t("trash_delete_refused"));
                        return;
                      } else {
                        pfNotify(
                          { app: deps.app },
                          t("trash_deleted").replace("{name}", name)
                        );
                      }
                      await loadAndRender(true);
                    } catch (err) {
                      pfNotify(
                        { app: deps.app },
                        t("trash_delete_failed").replace(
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
          }
        },
      });
      rowEl.setAttribute("data-pf-trash-id", tid);
    }
  }

  // ── Overview Snapshot Patcher ──
  const applySnapshot = (rep: Record<string, unknown>) => {
    if (destroyed) return;
    currentRep = rep;
    store.applySnapshot(rep);
    root.setAttribute("data-pf-storage-ready", "1");
    const barrierActive = Boolean(rep.barrier_active);
    root.setAttribute("data-pf-barrier-active", barrierActive ? "1" : "0");
    if (barrierActive) {
      setWriteControlsDisabled(true);
      statusLine.className = "setting-item-description pf-storage-status-line";
      statusLine.classList.remove("pf-is-hidden");
      statusLine.textContent = L(
        "正在进行库结构迁移，存储维护已暂时锁定为只读。",
        "Vault migration is in progress; storage maintenance is temporarily read-only."
      );
    } else {
      if (!opBusy) setWriteControlsDisabled(false);
      statusLine.classList.add("pf-is-hidden");
      statusLine.textContent = "";
    }

    const totalBytes = Number(rep.total_bytes ?? 0);
    totalBadge.textContent = fmtBytes(totalBytes);

    if (rep.watcher_active || rep.watching) {
      livePill.classList.remove("pf-is-hidden");
      livePill.textContent = rep.scanning
        ? `● ${t("storage_scanning")}`
        : `● ${t("storage_live_watching")}`;
      livePill.classList.toggle("is-watching", !rep.scanning);
    } else {
      livePill.classList.add("pf-is-hidden");
    }

    const diskObj =
      (rep.disk as Record<string, unknown> | undefined) ?? undefined;
    const diskFree = Number(
      rep.disk_free_bytes ?? diskObj?.available_bytes ?? 0
    );
    const diskTotal = Number(rep.disk_total_bytes ?? diskObj?.total_bytes ?? 0);
    const diskMount = String(rep.vault_path ?? diskObj?.mount ?? "");
    if (diskTotal > 0) {
      diskPill.classList.remove("pf-is-hidden");
      diskPill.textContent = formatDiskLabel(diskMount, diskFree, diskTotal);
    } else {
      diskPill.classList.add("pf-is-hidden");
    }

    const components = Array.isArray(rep.components)
      ? (rep.components as Array<Record<string, unknown>>)
      : [];
    const bucketTotals: Record<
      "library" | "cache" | "backups" | "trash",
      number
    > = {
      library: 0,
      cache: 0,
      backups: 0,
      trash: 0,
    };
    const bucketsObj =
      (rep.buckets as Record<string, unknown> | undefined) ?? undefined;
    if (components.length > 0) {
      for (const c of components) {
        bucketTotals[userBucketFor(String(c.id ?? ""))] += Number(c.bytes ?? 0);
      }
    } else if (bucketsObj) {
      bucketTotals.library = Number(
        bucketsObj.library_bytes ?? bucketsObj.library ?? 0
      );
      bucketTotals.cache = Number(
        bucketsObj.cache_bytes ?? bucketsObj.cache ?? 0
      );
      bucketTotals.backups = Number(
        bucketsObj.backups_bytes ?? bucketsObj.backups ?? 0
      );
      bucketTotals.trash = Number(
        bucketsObj.trash_bytes ?? bucketsObj.trash ?? 0
      );
    }

    const bucketDefs: Array<{
      id: "library" | "cache" | "backups" | "trash";
      label: string;
      colorClass: string;
      targetPath: string;
      targetSafety: string;
    }> = [
      {
        id: "library",
        label: L("文献与检索数据", "Library & Search Data"),
        colorClass: "is-library",
        targetPath: "",
        targetSafety: "all",
      },
      {
        id: "cache",
        label: L("页面缓存", "Page Cache"),
        colorClass: "is-cache",
        targetPath: "ocr",
        targetSafety: "cache",
      },
      {
        id: "backups",
        label: L("备份与历史", "Backups & History"),
        colorClass: "is-backups",
        targetPath: "backups",
        targetSafety: "recovery",
      },
      {
        id: "trash",
        label: t("trash_title"),
        colorClass: "is-trash",
        targetPath: "trash",
        targetSafety: "all",
      },
    ];

    bar.empty();
    legend.empty();
    for (const b of bucketDefs) {
      const bytes = bucketTotals[b.id];
      const pct = totalBytes > 0 ? (bytes / totalBytes) * 100 : 0;
      if (pct >= 0.4) {
        const segLabel = `${b.label}: ${fmtBytes(bytes)} (${pct.toFixed(1)}%)`;
        const seg = bar.createDiv({
          cls: `pf-storage-seg ${b.colorClass}`,
          attr: {
            role: "button",
            tabindex: "0",
            "aria-label": segLabel,
            title: segLabel,
          },
        });
        seg.style.width = `${pct.toFixed(2)}%`;
        const activateSeg = () => {
          if (typeof api.storageBrowse === "function") {
            browseSafety = b.targetSafety;
            safetyBar
              .querySelectorAll(".pf-trash-filter-chip")
              .forEach((el) => {
                el.classList.toggle(
                  "is-active",
                  el.getAttribute("data-pf-safety") === browseSafety
                );
              });
            switchTab("browser");
            void loadBrowse(b.targetPath);
          }
        };
        seg.addEventListener("click", activateSeg);
        seg.addEventListener("keydown", (ev: KeyboardEvent) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            activateSeg();
          }
        });
      }
      const item = legend.createDiv({ cls: "pf-storage-legend-item" });
      item.createSpan({ cls: `pf-storage-dot ${b.colorClass}` });
      item.createSpan({ cls: "pf-storage-legend-name", text: b.label });
      item.createSpan({
        cls: "pf-storage-legend-val pf-tnum",
        text: fmtBytes(bytes),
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
        text: L(`共 ${totalPapers} 篇文献`, `${totalPapers} papers total`),
      });
      const drawerHost = paperStripWrap.createDiv({
        cls: "pf-storage-key-drawer is-hidden",
      });
      let openedKey = "";
      for (const sm of [
        { key: "searchable", label: L("已就绪", "Ready") },
        { key: "never_ocr", label: L("待解析", "Not parsed") },
        { key: "ocr_incomplete", label: L("部分解析", "Partially parsed") },
        { key: "pdf_missing", label: L("无 PDF", "Missing PDF") },
        {
          key: "ocr_done_no_text_units",
          label: L("未提取到正文文字", "No readable text extracted"),
        },
      ]) {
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
            const hdrRow = drawerHost.createDiv({
              cls: "pf-storage-key-drawer-title",
              text: L(
                `${sm.label} (${keysList.length}${st?.truncated ? "+" : ""} 篇)：`,
                `${sm.label} (${keysList.length}${st?.truncated ? "+" : ""} paper(s)):`
              ),
            });
            const canRunOcr =
              sm.key !== "pdf_missing" &&
              typeof deps.onRunOcrForKeys === "function";
            if (canRunOcr) {
              const runAllBtn = hdrRow.createEl("button", {
                cls: "pf-kit-btn pf-kit-btn--ghost",
                text: L("解析全部", "Parse all"),
                attr: {
                  type: "button",
                  "data-pf-testid": `storage-readiness-run-${sm.key}`,
                },
              });
              runAllBtn.addEventListener("click", () => {
                deps.onRunOcrForKeys?.(keysList);
              });
            }
            const listEl = drawerHost.createDiv({ cls: "pf-recovery-list" });
            for (const k of keysList.slice(0, 20)) {
              const row = listEl.createDiv({
                cls: "pf-recovery-row",
                attr: { "data-paper-key": k },
              });
              const resolvedTitle = deps.resolvePaperTitle?.(k)?.trim() || k;
              const main = row.createDiv({ cls: "pf-recovery-main" });
              if (typeof deps.onOpenPaper === "function") {
                const titleBtn = main.createEl("button", {
                  cls: "pf-recovery-title-btn",
                  text: resolvedTitle,
                  attr: {
                    type: "button",
                    title: resolvedTitle !== k ? `${resolvedTitle} (${k})` : k,
                  },
                });
                titleBtn.addEventListener("click", () => deps.onOpenPaper?.(k));
              } else {
                main.createSpan({
                  cls: "pf-recovery-title-btn",
                  text: resolvedTitle,
                });
              }
              if (canRunOcr) {
                const actWrap = row.createDiv({ cls: "pf-recovery-actions" });
                const oneBtn = actWrap.createEl("button", {
                  cls: "pf-btn pf-btn-ghost",
                  text: L("运行 OCR", "Run OCR"),
                  attr: { type: "button" },
                });
                oneBtn.addEventListener("click", () => {
                  deps.onRunOcrForKeys?.([k]);
                });
              }
            }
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
    const otherImgBytes = Number(provImg.bytes ?? 0);
    const otherImgCount = Number(provImg.pages ?? 0);

    const cacheRow = actionsWrap.createDiv({ cls: "pf-storage-opt-row" });
    const cacheInfo = cacheRow.createDiv({ cls: "pf-storage-opt-info" });
    cacheInfo.createEl("div", {
      cls: "pf-storage-opt-title",
      text: L("清理页面缓存", "Clean page cache"),
    });
    const otherNote =
      otherImgCount > 0
        ? L(
            `（另有 ${otherImgCount} 个非 PNG 渲染图片约 ${fmtBytes(otherImgBytes)} 保留）`,
            ` (${otherImgCount} non-PNG images ~${fmtBytes(otherImgBytes)} kept)`
          )
        : "";
    cacheInfo.createEl("div", {
      cls: "pf-storage-opt-desc",
      text:
        cachedPagesCount > 0
          ? L(
              `发现 ${cachedPagesCount} 张可从原 PDF 重新生成的临时页面图像（约 ${fmtBytes(cachedPagesBytes)}），将打包移入下方回收站，不影响原文与批注。${otherNote}`,
              `Found ${cachedPagesCount} temporary page image(s) (~${fmtBytes(cachedPagesBytes)}) regenerable from original PDFs. Moving them to Trash keeps full text and annotations intact.${otherNote}`
            )
          : L(
              `当前没有可清理的临时页面缓存。${otherNote}`,
              `No temporary page cache to clean.${otherNote}`
            ),
    });
    if (typeof api.storageCacheQuarantine === "function" || isNativeCapable()) {
      renderActionButton(cacheRow, {
        label: L("移入回收站", "Move to Trash"),
        variant: "secondary",
        disabled: cachedPagesCount === 0,
        onClick: () => {
          new PaperForgeConfirmModal(
            app,
            {
              title: L("清理页面缓存", "Clean page cache"),
              effectLabel: L(
                `将 ${cachedPagesCount} 张临时整页图片（约 ${fmtBytes(cachedPagesBytes)}）打包移入回收站。文献正文、笔记和批注不会受影响，需要时也可从回收站还原或由 PDF 重新生成。`,
                `Move ${cachedPagesCount} temporary page image(s) (~${fmtBytes(cachedPagesBytes)}) to Trash. Full text, notes, and annotations are untouched, and images can be restored or regenerated from PDFs anytime.`
              ),
            },
            () => {
              void (async () => {
                try {
                  if (isNativeCapable()) {
                    await startNativeOrLegacyOp(
                      L(
                        "正在将页面缓存移入回收站",
                        "Moving page cache to Trash"
                      ),
                      { op: "cache_quarantine" },
                      async () => ({})
                    );
                    return;
                  }
                  const done = await startNativeOrLegacyOp(
                    L("正在将页面缓存移入回收站", "Moving page cache to Trash"),
                    null,
                    () => api.storageCacheQuarantine!(true)
                  );
                  if (!done) return;
                  pfNotify(
                    { app: deps.app },
                    L(
                      `已将 ${Number(done.quarantined_files ?? cachedPagesCount)} 张页面缓存（${fmtBytes(done.quarantined_bytes ?? cachedPagesBytes)}）移入回收站`,
                      `Moved ${Number(done.quarantined_files ?? cachedPagesCount)} cached page(s) (${fmtBytes(done.quarantined_bytes ?? cachedPagesBytes)}) to Trash`
                    )
                  );
                  await loadAndRender(true);
                } catch (err) {
                  pfNotify(
                    { app: deps.app },
                    L(
                      `清理失败：${err instanceof Error ? err.message : String(err)}`,
                      `Cleanup failed: ${err instanceof Error ? err.message : String(err)}`
                    )
                  );
                }
              })();
            }
          ).open();
        },
      });
    }

    // DB Optimize
    const db = (rep.database as Record<string, unknown> | undefined) ?? {};
    const dbBytes = Number(db.size_bytes ?? db.file_bytes ?? 0);
    const dbReclaim = Number(db.reclaimable_bytes ?? 0);
    const dbPct = Number(
      db.pct_reclaimable ??
        db.reclaimable_pct ??
        (dbBytes > 0 ? (dbReclaim / dbBytes) * 100 : 0)
    );
    const dbWorthIt = dbReclaim >= 8 * 1024 * 1024 && dbPct >= 3;
    const dbRow = actionsWrap.createDiv({ cls: "pf-storage-opt-row" });
    const dbInfo = dbRow.createDiv({ cls: "pf-storage-opt-info" });
    dbInfo.createEl("div", {
      cls: "pf-storage-opt-title",
      text: L("优化检索数据库", "Optimize search database"),
    });
    dbInfo.createEl("div", {
      cls: "pf-storage-opt-desc",
      text: dbWorthIt
        ? L(
            `可回收约 ${fmtBytes(dbReclaim)}（${dbPct}%）空闲空间，优化前自动备份旧库到回收站。`,
            `Can reclaim ~${fmtBytes(dbReclaim)} (${dbPct}%) of free space. A backup is placed in Trash automatically before optimizing.`
          )
        : L(
            `当前数据库体积 ${fmtBytes(dbBytes)}，结构紧凑，暂无明显冗余空间。`,
            `Current database size is ${fmtBytes(dbBytes)} and already compact.`
          ),
    });
    if (typeof api.storageCompact === "function" || isNativeCapable()) {
      renderActionButton(dbRow, {
        label: dbWorthIt
          ? L("立即优化", "Optimize now")
          : L("无需优化", "Already compact"),
        variant: dbWorthIt ? "primary" : "secondary",
        disabled: !dbWorthIt,
        onClick: () => {
          new PaperForgeConfirmModal(
            app,
            {
              title: L("优化检索数据库", "Optimize search database"),
              effectLabel: L(
                "将在临时副本重建并校验全部数据完整后替换；原数据库会先自动移入回收站，可随时放回原处。",
                "Rebuilds and verifies a temporary copy before swapping safely. The previous copy is moved to Trash first so you can restore it anytime."
              ),
            },
            () => {
              void (async () => {
                try {
                  if (isNativeCapable()) {
                    await startNativeOrLegacyOp(
                      L(
                        "正在压缩并校验检索数据库",
                        "Compacting and verifying search database"
                      ),
                      { op: "db_compact", force: true },
                      async () => ({})
                    );
                    return;
                  }
                  const done = await startNativeOrLegacyOp(
                    L(
                      "正在压缩并校验检索数据库（重建副本 → 行数校验 → 安全替换）",
                      "Compacting and verifying search database"
                    ),
                    null,
                    () => api.storageCompact!(true, true)
                  );
                  if (!done) return;
                  pfNotify(
                    { app: deps.app },
                    done.applied
                      ? L(
                          `数据库优化完成（用时 ${Number(done._elapsedSec ?? 0).toFixed(1)}s），当前大小 ${fmtBytes((done.after as Record<string, unknown>)?.file_bytes)}`,
                          `Database optimized in ${Number(done._elapsedSec ?? 0).toFixed(1)}s (now ${fmtBytes((done.after as Record<string, unknown>)?.file_bytes)})`
                        )
                      : L(
                          `未执行优化：${String(done.reason ?? "无需优化")}`,
                          `Skipped optimization: ${String(done.reason ?? "already compact")}`
                        )
                  );
                  await loadAndRender(true);
                } catch (err) {
                  pfNotify(
                    { app: deps.app },
                    L(
                      `优化失败：${err instanceof Error ? err.message : String(err)}`,
                      `Optimization failed: ${err instanceof Error ? err.message : String(err)}`
                    )
                  );
                }
              })();
            }
          ).open();
        },
      });
    }

    // Historical Backups Quarantine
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
      text: L("清理历史备份", "Clean historical backups"),
    });
    bkuInfo.createEl("div", {
      cls: "pf-storage-opt-desc",
      text: !bkuEligible
        ? bkuBlockedReason ||
          L(
            "需等整个迁移完成且文献库状态正常后，才允许清理历史升级与旧库备份。",
            "Historical upgrade snapshots can be cleaned once the current upgrade finishes and the library is healthy."
          )
        : bkuCount > 0
          ? L(
              `可清理 ${bkuCount} 项历史备份（约 ${fmtBytes(bkuBytes)}，含升级快照与旧库备份），将先安全移入下方回收站，可随时还原。`,
              `${bkuCount} historical backup(s) (~${fmtBytes(bkuBytes)}) can be safely moved to Trash and restored anytime.`
            )
          : L("当前没有可清理的历史备份。", "No historical backups to clean."),
    });
    if (
      typeof api.storageBackupsQuarantine === "function" ||
      isNativeCapable()
    ) {
      const bkuBtn = renderActionButton(bkuRow, {
        label: bkuEligible
          ? L("移入回收站", "Move to Trash")
          : L("迁移未完成", "Upgrade pending"),
        variant: "secondary",
        disabled: !bkuEligible || bkuCount === 0,
        onClick: () => {
          if (!bkuEligible || bkuCount === 0) return;
          new PaperForgeConfirmModal(
            app,
            {
              title: L("清理历史备份", "Clean historical backups"),
              effectLabel: L(
                `将把 ${bkuCount} 项历史升级快照与旧检索库备份（约 ${fmtBytes(bkuBytes)}）安全移入回收站，现用数据库与文献库不受影响，可在回收站随时还原或彻底清空。`,
                `Move ${bkuCount} historical backup(s) (~${fmtBytes(bkuBytes)}) to Trash. Your active library and database are unaffected, and backups can be restored anytime.`
              ),
            },
            () => {
              void (async () => {
                try {
                  if (isNativeCapable()) {
                    await startNativeOrLegacyOp(
                      L(
                        "正在将历史备份移入回收站",
                        "Moving historical backups to Trash"
                      ),
                      { op: "backups_quarantine" },
                      async () => ({})
                    );
                    return;
                  }
                  const done = await startNativeOrLegacyOp(
                    L(
                      "正在将历史备份移入回收站",
                      "Moving historical backups to Trash"
                    ),
                    null,
                    () => api.storageBackupsQuarantine!(true)
                  );
                  if (!done) return;
                  if (done.applied) {
                    pfNotify(
                      { app: deps.app },
                      L(
                        `已将 ${Number(done.quarantined ?? bkuCount)} 项历史备份（${fmtBytes(done.bytes)}）移入回收站（用时 ${Number(done._elapsedSec ?? 0).toFixed(1)}s）`,
                        `Moved ${Number(done.quarantined ?? bkuCount)} backup(s) (${fmtBytes(done.bytes)}) to Trash in ${Number(done._elapsedSec ?? 0).toFixed(1)}s`
                      )
                    );
                  } else {
                    pfNotify(
                      { app: deps.app },
                      String(
                        done.blocked_reason ||
                          L(
                            "未执行清理：需等迁移完成且状态正常后再操作",
                            "Skipped cleanup: wait until the upgrade finishes and the library is healthy"
                          )
                      )
                    );
                  }
                  await loadAndRender(true);
                } catch (err) {
                  pfNotify(
                    { app: deps.app },
                    L(
                      `清理历史备份失败：${err instanceof Error ? err.message : String(err)}`,
                      `Backup cleanup failed: ${err instanceof Error ? err.message : String(err)}`
                    )
                  );
                }
              })();
            }
          ).open();
        },
      });
      bkuBtn.setAttribute("data-pf-testid", "storage-backups-cleanup-btn");
    }

    // Render Trash Body (persistent header & hold-to-confirm stay untouched!)
    renderTrashBody(rep);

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

    // Sync active dock ONLY if an op is currently running (never re-fire terminal Notices here!)
    const activeOp = rep.active_op as
      | Record<string, unknown>
      | null
      | undefined;
    if (
      activeOp &&
      typeof activeOp === "object" &&
      (activeOp.status === "running" || activeOp.status === "cancelling")
    ) {
      paintRunningProgress(activeOp);
    } else if (!opBusy) {
      transferDock.classList.add("is-hidden");
      dockCancelBtn.classList.add("pf-is-hidden");
    }

    if (currentTab === "browser") {
      void loadBrowse(browsePath);
    }
  };

  async function loadAndRender(refresh = false): Promise<void> {
    if (destroyed) return;
    if (!currentRep) {
      statusLine.classList.remove("pf-is-hidden");
      statusLine.className = "setting-item-description pf-storage-status-line";
      statusLine.textContent = refresh
        ? L("正在重新计算存储空间…", "Recalculating storage usage…")
        : L("正在读取存储概况…", "Loading storage overview…");
    } else if (refresh) {
      livePill.classList.remove("pf-is-hidden");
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
      statusLine.classList.remove("pf-is-hidden");
      statusLine.className =
        "pf-status-err pf-storage-status-line pf-storage-inline-state is-error";
      statusLine.setAttribute("role", "alert");
      statusLine.empty();
      statusLine.createSpan({
        text: L(
          "存储信息加载失败，您的文献与笔记未受影响，请重试。",
          "Could not load storage info. Your papers and notes are unaffected — please retry."
        ),
      });
      const retryBtn = statusLine.createEl("button", {
        cls: "pf-kit-btn pf-kit-btn--ghost",
        text: t("retry"),
        attr: {
          type: "button",
          "data-pf-testid": "storage-load-retry",
        },
      });
      retryBtn.addEventListener("click", () => {
        void loadAndRender(true);
      });
      const errDetail = err instanceof Error ? err.message : String(err);
      if (errDetail) {
        const det = statusLine.createEl("details", {
          cls: "pf-quarantine-tech-details",
        });
        det.createEl("summary", {
          text: L("技术详情", "Technical details"),
        });
        det.createDiv({ text: errDetail });
      }
    }
  }

  rescanBtn.addEventListener("click", () => {
    void loadAndRender(true);
  });

  // Subscribe to daemon push events via Obsidian workspace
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
        if (!data || typeof data !== "object") return;
        const rec = data as Record<string, unknown>;
        const isFullSnapshot =
          typeof rec.total_bytes === "number" ||
          Array.isArray(rec.components) ||
          (rec.buckets !== null &&
            typeof rec.buckets === "object" &&
            !Array.isArray(rec.buckets));
        if (isFullSnapshot) {
          applySnapshot(rec);
        } else {
          void loadAndRender(true);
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
    eventRefs.push(
      ws.on("paperforge:activity-settled", (data) => {
        if (data && typeof data === "object") {
          store.applySettled(data as Record<string, unknown>);
        }
      })
    );
  }

  // Also restore any running op immediately if mounted while store already has one
  if (store.activeStorageOp) {
    paintRunningProgress(store.activeStorageOp);
  }

  void loadAndRender(Boolean(deps.initialRefresh));

  return {
    destroy: () => {
      destroyed = true;
      unsubSettled();
      if (legacyTimer !== null) {
        window.clearInterval(legacyTimer);
        legacyTimer = null;
      }
      if (searchTimer !== null) {
        window.clearTimeout(searchTimer);
        searchTimer = null;
      }
      if (browserVList) {
        browserVList.destroy?.();
        browserVList = null;
      }
      for (const vl of trashDrillVLists.values()) {
        vl.destroy?.();
      }
      trashDrillVLists.clear();
      if (typeof ws?.offref === "function") {
        for (const r of eventRefs) ws.offref(r);
      }
    },
    applySnapshot,
    applyOpProgress,
  };
}
