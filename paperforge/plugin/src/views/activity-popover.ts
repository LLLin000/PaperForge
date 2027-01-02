/**
 * Unified Background Activity Center popover for PaperForge status bar.
 *
 * Mirrors the Obsidian Sync / Immich / VS Code activity architecture:
 * - Minimalist status bar anchor opens a single floating UIKit card
 * - 3 independent core service queues (Zotero Sync, OCR, Local Embedding)
 * - Global Pause All / Resume controls + per-service inline actions
 * - Filterable recent event & alert feed (All vs Alerts)
 * - 4 quick-jump footer actions (Sync, Companion, Literature Hub, Settings)
 */

import { renderBadge } from "../uikit/primitives";
import { setPfIcon, type PfIconName } from "./icons";

export interface ActivityOcrBatchItem {
  key: string;
  title?: string;
  phase?: string;
  startedAt?: number;
}

export interface ActivityOcrBatchSummary {
  completed: number;
  active: number;
  pending: number;
  failed: number;
  items?: ActivityOcrBatchItem[];
}

export interface ActivityTaskEntry {
  kind: "sync" | "ocr" | "embed" | "runtime" | "index" | "heal";
  label: string;
  phase?: string;
  current?: number;
  total?: number;
  progressPct?: number;
  startedAt?: number;
  key?: string;
  jobId?: string;
  pausable?: boolean;
  ocrBatch?: ActivityOcrBatchSummary;
}

export interface ActivityFeedItem {
  id: string;
  level: string;
  message: string;
  at: number;
  /** Optional originating subsystem for alert click routing. */
  source?: "sync" | "embed" | "ocr" | "fetch" | string;
  module?: string;
}

export interface ActivityPopoverProps {
  isZh: boolean;
  paperCount: number | null;
  tasks: ActivityTaskEntry[];
  syncErrorMessage: string | null;
  ocrIncompleteCount: number;
  ocrStatusText?: string | null;
  ocrStatusTone?: "idle" | "warn";
  embedPaused: boolean;
  embedStatusText?: string | null;
  embedStatusTone?: "idle" | "warn" | "paused";
  feed: ActivityFeedItem[];
  ocrPaused?: boolean;
  onResumeOcr?: ActivityPopoverProps["onResumeEmbed"];
  feedFilter?: "all" | "alerts";
  onFeedFilterChange?: (next: "all" | "alerts") => void;
  onPauseAll: () => void;
  onPauseEmbed: () => void;
  onResumeEmbed: () => void;
  onPauseOcr: (jobId: string) => void;
  onCancelTask?: (task: ActivityTaskEntry) => void;
  onRepairOcr: () => void;
  onSyncNow: () => void;
  onClearFeed: () => void;
  onOpenCompanion: () => void;
  onOpenHub: () => void;
  onOpenSettings: (moduleId?: string) => void;
  resolvePaperTitle?: (key: string) => string;
  onOpenPaper?: (key: string) => void;
  /** Render compact orb drawer layout (minimal header, calm muted status, no 2×2 footer). */
  compact?: boolean;
}

export function resolveActivityAlertModule(
  item: Pick<ActivityFeedItem, "id" | "message" | "source" | "module">
): "zotero" | "ocr" | "fetch" {
  const explicit = String(item.module || item.source || "")
    .trim()
    .toLowerCase();
  if (explicit === "sync" || explicit === "zotero") return "zotero";
  if (explicit === "fetch" || explicit === "webvpn" || explicit === "chrome")
    return "fetch";
  if (explicit === "embed" || explicit === "ocr" || explicit === "vector")
    return "ocr";

  const hay = `${item.id ?? ""} ${item.message ?? ""}`.toLowerCase();
  if (
    /\b(fetch|webvpn|doi|pmid|chrome|captcha|paywall|download)\b/.test(hay) ||
    /抓取|下载|机构认证|反爬/.test(hay)
  ) {
    return "fetch";
  }
  if (
    /\b(sync|zotero|sqlite|bbt|collection)\b/.test(hay) ||
    /同步|文献库/.test(hay)
  ) {
    return "zotero";
  }
  if (/\b(embed|vector|onnx|semantic)\b/.test(hay) || /向量|语义/.test(hay)) {
    return "ocr";
  }
  return "ocr";
}

function formatRelativeAge(ts: number, isZh: boolean): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return isZh ? "刚刚" : "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return isZh ? `${mins} 分钟前` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return isZh ? `${hrs} 小时前` : `${hrs}h ago`;
}

function formatElapsed(startedAt?: number): string {
  if (!startedAt || startedAt <= 0) return "";
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function makeActionBtn(
  doc: Document,
  label: string,
  cls: string,
  onClick: () => void,
  testId?: string
): HTMLButtonElement {
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = cls;
  btn.textContent = label;
  if (testId) btn.setAttribute("data-pf-testid", testId);
  btn.addEventListener("click", onClick);
  return btn;
}

function taskDetail(task: ActivityTaskEntry): string {
  const elapsed = formatElapsed(task.startedAt);
  const counts =
    task.total && task.total > 0 ? ` ${task.current ?? 0}/${task.total}` : "";
  return `${task.phase || task.label}${counts}${elapsed ? ` · ${elapsed}` : ""}`;
}

function paintFill(fill: HTMLElement, task: ActivityTaskEntry): void {
  const hasPct =
    typeof task.progressPct === "number" && Number.isFinite(task.progressPct);
  const total = task.total ?? 0;
  const determinate = hasPct || total > 0;
  fill.className = determinate
    ? "pf-act-progress-fill"
    : "pf-act-progress-fill is-indeterminate";
  if (hasPct) {
    const pct = Math.min(100, Math.max(0, Math.round(task.progressPct!)));
    fill.style.width = `${pct}%`;
  } else if (total > 0) {
    fill.style.width = `${Math.min(100, Math.max(0, Math.round((100 * (task.current ?? 0)) / total)))}%`;
  } else {
    fill.style.removeProperty("width");
  }
}

function taskIdentity(task: ActivityTaskEntry): string {
  return `${task.kind}:${task.jobId ?? ""}:${task.pausable !== false}:${task.label}`;
}

function ocrPhaseLabel(phase: string | undefined, isZh: boolean): string {
  switch ((phase ?? "").trim().toLowerCase()) {
    case "uploading":
      return isZh ? "上传中" : "Uploading";
    case "remote_queued":
      return isZh ? "云端排队" : "Queued in cloud";
    case "remote_running":
      return isZh ? "云端识别中" : "Recognizing in cloud";
    case "downloading":
      return isZh ? "下载结果" : "Downloading result";
    case "postprocessing":
      return isZh ? "本地结构化" : "Post-processing";
    case "retrying":
      return isZh ? "等待重试" : "Retrying";
    case "indexing":
      return isZh ? "更新索引" : "Updating index";
    case "done":
      return isZh ? "已完成" : "Done";
    case "failed":
      return isZh ? "失败" : "Failed";
    default:
      return isZh ? "处理中" : "Working";
  }
}

function renderOcrBatchDetails(
  container: HTMLElement,
  task: ActivityTaskEntry,
  isZh: boolean,
  props: Pick<ActivityPopoverProps, "resolvePaperTitle" | "onOpenPaper">
): void {
  const batch = task.ocrBatch;
  if (!batch) return;
  const doc = container.ownerDocument || document;
  const details = doc.createElement("div");
  details.className = "pf-act-ocr-batch";
  container.appendChild(details);
  const summary = doc.createElement("div");
  summary.className = "pf-act-ocr-summary";
  summary.setAttribute("data-pf-testid", "pf-act-ocr-summary");
  summary.textContent = isZh
    ? `${batch.completed} 完成 · ${batch.active} 活跃 · ${batch.pending} 待处理 · ${batch.failed} 失败`
    : `${batch.completed} done · ${batch.active} active · ${batch.pending} pending · ${batch.failed} failed`;
  details.appendChild(summary);
  const activeItems = (batch.items ?? [])
    .filter(
      (item) => item.phase && item.phase !== "done" && item.phase !== "failed"
    )
    .slice(0, 4);
  if (activeItems.length === 0) return;
  const list = doc.createElement("div");
  list.className = "pf-act-ocr-items";
  list.setAttribute("data-pf-testid", "pf-act-ocr-items");
  details.appendChild(list);
  for (const item of activeItems) {
    const row = doc.createElement("div");
    row.className = "pf-act-ocr-item";
    const displayLabel =
      item.title?.trim() ||
      props.resolvePaperTitle?.(item.key)?.trim() ||
      item.key;
    if (props.onOpenPaper) {
      const keyBtn = doc.createElement("button");
      keyBtn.type = "button";
      keyBtn.className = "pf-act-ocr-item-key pf-recovery-title-btn";
      keyBtn.textContent = displayLabel;
      keyBtn.title =
        displayLabel !== item.key ? `${displayLabel} (${item.key})` : item.key;
      keyBtn.addEventListener("click", () => props.onOpenPaper?.(item.key));
      row.appendChild(keyBtn);
    } else {
      const key = doc.createElement("span");
      key.className = "pf-act-ocr-item-key";
      key.textContent = displayLabel;
      key.title =
        displayLabel !== item.key ? `${displayLabel} (${item.key})` : item.key;
      row.appendChild(key);
    }
    const phase = doc.createElement("span");
    phase.className = "pf-act-ocr-item-phase";
    phase.textContent = ocrPhaseLabel(item.phase, isZh);
    row.appendChild(phase);
    if (item.startedAt && item.startedAt > 0) {
      const elapsed = doc.createElement("span");
      elapsed.className = "pf-act-ocr-item-elapsed pf-tnum";
      elapsed.textContent = formatElapsed(item.startedAt);
      row.appendChild(elapsed);
    }
    list.appendChild(row);
  }
}

export function updateActivityProgress(
  container: HTMLElement,
  tasks: ActivityTaskEntry[]
): boolean {
  if (!tasks.length) return false;
  const rows = container.querySelectorAll<HTMLElement>(
    ".pf-act-queue-row.is-busy"
  );
  if (rows.length !== tasks.length) return false;
  for (const row of Array.from(rows)) {
    const task = tasks.find((t) => taskIdentity(t) === row.dataset.task);
    if (!task) return false;
    row.querySelector(".pf-act-queue-detail")!.textContent = taskDetail(task);
    paintFill(row.querySelector<HTMLElement>(".pf-act-progress-fill")!, task);
  }
  return true;
}

export function renderActivityPopover(
  container: HTMLElement,
  props: ActivityPopoverProps
): void {
  const doc = container.ownerDocument || document;
  const { isZh, tasks, feed, compact } = props;
  container.textContent = "";
  container.classList.toggle("is-compact", Boolean(compact));
  if (!compact) {
    container.classList.add("pf-elev-floating");
  } else {
    container.classList.remove("pf-elev-floating");
  }

  const syncTask = tasks.find((t) => t.kind === "sync");
  const ocrTask = tasks.find((t) => t.kind === "ocr");
  const embedTask = tasks.find((t) => t.kind === "embed");
  const extraTasks = tasks.filter(
    (t) => t.kind !== "sync" && t.kind !== "ocr" && t.kind !== "embed"
  );

  const alertItems = feed.filter(
    (n) => n.level === "error" || n.level === "warning" || n.level === "warn"
  );
  const hasAlerts = alertItems.length > 0 || Boolean(props.syncErrorMessage);
  // A local-stream OCR task (no daemon jobId) is pausable too; the host
  // re-checks ownership before cancelling either source.
  const hasPausable = Boolean(
    (embedTask && embedTask.pausable !== false) ||
    (ocrTask && ocrTask.pausable !== false)
  );

  // ── 1. Header ──
  const head = doc.createElement("div");
  head.className = "pf-act-head";

  const headLeft = doc.createElement("div");
  headLeft.className = "pf-act-head-left";
  const dot = doc.createElement("span");
  dot.className = `pf-sb-dot${
    tasks.length > 0 ? " is-busy" : hasAlerts ? " is-warn" : " is-quiet"
  }`;
  headLeft.appendChild(dot);
  const titleWrap = doc.createElement("div");
  titleWrap.className = "pf-act-title-wrap";
  const title = doc.createElement("div");
  title.className = "pf-status-popover-title";
  title.textContent = compact
    ? isZh
      ? "后台任务"
      : "Background Tasks"
    : "PaperForge";
  titleWrap.appendChild(title);
  if (!compact) {
    const sub = doc.createElement("div");
    sub.className = "pf-act-subtitle";
    sub.textContent = isZh ? "后台活动中心" : "Background Activity";
    titleWrap.appendChild(sub);
  }
  headLeft.appendChild(titleWrap);
  head.appendChild(headLeft);

  const headRight = doc.createElement("div");
  headRight.className = "pf-act-head-right";
  if (compact) {
    const compactStatus =
      tasks.length > 0
        ? isZh
          ? `运行中 · ${tasks.length}`
          : `Running · ${tasks.length}`
        : props.embedPaused || props.ocrPaused
          ? isZh
            ? "已暂停"
            : "Paused"
          : hasAlerts
            ? isZh
              ? `${alertItems.length || 1} 项提醒`
              : `${alertItems.length || 1} alerts`
            : isZh
              ? "全部就绪"
              : "All ready";
    const statusEl = doc.createElement("span");
    statusEl.className = `pf-act-compact-status${
      tasks.length > 0
        ? " is-busy"
        : props.embedPaused || props.ocrPaused || hasAlerts
          ? " is-warn"
          : ""
    }`;
    statusEl.textContent = compactStatus;
    headRight.appendChild(statusEl);
  } else {
    const statusLabel =
      tasks.length > 0
        ? isZh
          ? "后台处理中"
          : "Working"
        : props.embedPaused || props.ocrPaused
          ? isZh
            ? "已暂停"
            : "Paused"
          : hasAlerts
            ? isZh
              ? `${alertItems.length || 1} 项提醒`
              : `${alertItems.length || 1} alerts`
            : isZh
              ? "运行正常"
              : "Healthy";
    const statusTone =
      tasks.length > 0
        ? "accent"
        : props.embedPaused || props.ocrPaused || hasAlerts
          ? "warning"
          : "success";
    renderBadge(headRight, statusLabel, statusTone);
  }

  if (hasPausable) {
    headRight.appendChild(
      makeActionBtn(
        doc,
        isZh ? "全部暂停" : "Pause all",
        "pf-kit-btn pf-kit-btn--ghost pf-act-master-btn",
        props.onPauseAll,
        "pf-status-pause-all"
      )
    );
  } else if (props.embedPaused && props.ocrPaused && props.onResumeOcr) {
    headRight.appendChild(
      makeActionBtn(
        doc,
        isZh ? "全部继续" : "Resume all",
        "pf-kit-btn pf-kit-btn--ghost pf-act-master-btn",
        () => {
          props.onResumeEmbed();
          props.onResumeOcr?.();
        },
        "pf-status-resume-all"
      )
    );
  } else if (props.embedPaused) {
    headRight.appendChild(
      makeActionBtn(
        doc,
        isZh ? "继续向量化" : "Resume",
        "pf-kit-btn pf-kit-btn--ghost pf-act-master-btn",
        props.onResumeEmbed,
        "pf-status-resume-embed"
      )
    );
  } else if (props.ocrPaused && props.onResumeOcr) {
    headRight.appendChild(
      makeActionBtn(
        doc,
        isZh ? "继续解析" : "Resume",
        "pf-kit-btn pf-kit-btn--ghost pf-act-master-btn",
        props.onResumeOcr,
        "pf-status-resume-ocr-head"
      )
    );
  }
  head.appendChild(headRight);
  container.appendChild(head);

  // ── 2. 3-Service Queue Matrix ──
  const queues = doc.createElement("div");
  queues.className = "pf-act-queues";

  const renderQueueRow = (opts: {
    icon: PfIconName;
    name: string;
    detail: string;
    tone?: "idle" | "busy" | "warn" | "paused";
    task?: ActivityTaskEntry;
    action?: { label: string; testId?: string; onClick: () => void };
    secondaryAction?: { label: string; testId?: string; onClick: () => void };
  }) => {
    const row = doc.createElement("div");
    row.className = `pf-act-queue-row is-${opts.tone ?? "idle"}`;

    const iconWrap = doc.createElement("span");
    iconWrap.className = "pf-act-queue-icon";
    setPfIcon(iconWrap, opts.icon, 14);
    row.appendChild(iconWrap);

    const copy = doc.createElement("div");
    copy.className = "pf-act-queue-copy";

    const topLine = doc.createElement("div");
    topLine.className = "pf-act-queue-top";
    const nameEl = doc.createElement("span");
    nameEl.className = "pf-act-queue-name";
    nameEl.textContent = opts.name;
    const detailEl = doc.createElement("span");
    detailEl.className = "pf-act-queue-detail pf-tnum";
    detailEl.textContent = opts.detail;
    topLine.appendChild(nameEl);
    topLine.appendChild(detailEl);
    copy.appendChild(topLine);

    if (opts.task) {
      row.dataset.task = taskIdentity(opts.task);
      const track = doc.createElement("div");
      track.className = "pf-act-progress";
      const fill = doc.createElement("div");
      paintFill(fill, opts.task);
      track.appendChild(fill);
      copy.appendChild(track);
    }

    row.appendChild(copy);

    if (opts.action && opts.secondaryAction) {
      const btnGroup = doc.createElement("div");
      btnGroup.className = "pf-act-row-actions";
      btnGroup.appendChild(
        makeActionBtn(
          doc,
          opts.action.label,
          "pf-kit-btn pf-kit-btn--ghost pf-act-row-btn",
          opts.action.onClick,
          opts.action.testId
        )
      );
      btnGroup.appendChild(
        makeActionBtn(
          doc,
          opts.secondaryAction.label,
          "pf-kit-btn pf-kit-btn--ghost pf-act-row-btn",
          opts.secondaryAction.onClick,
          opts.secondaryAction.testId
        )
      );
      row.appendChild(btnGroup);
    } else if (opts.action) {
      row.appendChild(
        makeActionBtn(
          doc,
          opts.action.label,
          "pf-kit-btn pf-kit-btn--ghost pf-act-row-btn",
          opts.action.onClick,
          opts.action.testId
        )
      );
    } else if (opts.secondaryAction) {
      row.appendChild(
        makeActionBtn(
          doc,
          opts.secondaryAction.label,
          "pf-kit-btn pf-kit-btn--ghost pf-act-row-btn",
          opts.secondaryAction.onClick,
          opts.secondaryAction.testId
        )
      );
    }

    queues.appendChild(row);
  };

  const makeCancelAction = (task: ActivityTaskEntry | undefined) =>
    task && props.onCancelTask
      ? {
          label: isZh ? "取消" : "Cancel",
          testId: `pf-status-cancel-${task.kind}`,
          onClick: () => props.onCancelTask?.(task),
        }
      : undefined;

  // Service 1: Zotero Library Sync
  const syncDetail = syncTask
    ? taskDetail(syncTask)
    : props.syncErrorMessage
      ? props.syncErrorMessage
      : props.paperCount !== null
        ? isZh
          ? `已同步 ${props.paperCount} 篇`
          : `${props.paperCount} papers synced`
        : isZh
          ? "就绪"
          : "Ready";
  renderQueueRow({
    icon: "refresh-cw",
    name: isZh ? "Zotero 同步" : "Zotero Sync",
    detail: syncDetail,
    tone: syncTask ? "busy" : props.syncErrorMessage ? "warn" : "idle",
    task: syncTask,
    action: syncTask
      ? makeCancelAction(syncTask)
      : {
          label: props.syncErrorMessage
            ? isZh
              ? "重试"
              : "Retry"
            : isZh
              ? "同步"
              : "Sync",
          testId: "pf-status-sync-inline",
          onClick: props.onSyncNow,
        },
  });

  // Service 2: OCR Parsing & Local Structure Repair
  const ocrDetail = ocrTask
    ? taskDetail(ocrTask)
    : props.ocrIncompleteCount > 0
      ? isZh
        ? `${props.ocrIncompleteCount} 篇待本地补全`
        : `${props.ocrIncompleteCount} need local repair`
      : props.ocrStatusText || (isZh ? "空闲 · 就绪" : "Idle · Ready");
  renderQueueRow({
    icon: "file-text",
    name: isZh ? "OCR 解析" : "OCR Parsing",
    detail: ocrDetail,
    tone: ocrTask
      ? "busy"
      : props.ocrIncompleteCount > 0
        ? "warn"
        : (props.ocrStatusTone ?? "idle"),
    task: ocrTask,
    action:
      ocrTask && ocrTask.pausable !== false
        ? {
            label: isZh ? "暂停" : "Pause",
            testId: "pf-status-pause-ocr",
            onClick: () => props.onPauseOcr(ocrTask.jobId ?? ""),
          }
        : props.ocrPaused && props.onResumeOcr
          ? {
              label: isZh ? "继续" : "Resume",
              testId: "pf-status-resume-ocr",
              onClick: props.onResumeOcr,
            }
          : props.ocrIncompleteCount > 0
            ? {
                label: isZh ? "本地修复" : "Repair",
                testId: "pf-status-ocr-repair",
                onClick: props.onRepairOcr,
              }
            : {
                label: isZh ? "设置" : "Config",
                onClick: () => props.onOpenSettings("ocr"),
              },
    secondaryAction: makeCancelAction(ocrTask),
  });
  if (ocrTask?.ocrBatch) renderOcrBatchDetails(queues, ocrTask, isZh, props);

  // Service 3: Semantic Vector Indexing
  const embedDetail = embedTask
    ? taskDetail(embedTask)
    : props.embedPaused
      ? isZh
        ? "已暂停（保留断点）"
        : "Paused (resumable)"
      : props.embedStatusText ||
        (isZh ? "就绪 · 等待已解析文献" : "Ready · Waiting for indexed papers");
  renderQueueRow({
    icon: "sparkles",
    name: isZh ? "语义向量" : "Embeddings",
    detail: embedDetail,
    tone: embedTask
      ? "busy"
      : props.embedPaused
        ? "paused"
        : (props.embedStatusTone ?? "idle"),
    task: embedTask,
    action:
      embedTask && embedTask.pausable !== false
        ? {
            label: isZh ? "暂停" : "Pause",
            testId: "pf-status-pause-embed",
            onClick: props.onPauseEmbed,
          }
        : props.embedPaused
          ? {
              label: isZh ? "继续" : "Resume",
              testId: "pf-status-resume-embed-row",
              onClick: props.onResumeEmbed,
            }
          : {
              label: isZh ? "设置" : "Config",
              onClick: () => props.onOpenSettings("memory"),
            },
    secondaryAction: makeCancelAction(embedTask),
  });

  // Extra active tasks (runtime update, heal, index)
  for (const extra of extraTasks) {
    renderQueueRow({
      icon: "wrench",
      name: extra.label,
      detail: taskDetail(extra),
      tone: "busy",
      task: extra,
      action: makeCancelAction(extra),
    });
  }

  container.appendChild(queues);

  // ── 3. Filterable Recent Events & Alerts Feed ──
  if (feed.length > 0) {
    const feedWrap = doc.createElement("div");
    feedWrap.className = "pf-act-feed";

    const feedHead = doc.createElement("div");
    feedHead.className = "pf-act-feed-head";
    const feedTitle = doc.createElement("span");
    feedTitle.className = "pf-act-feed-title";
    feedTitle.textContent = isZh ? "最近活动" : "Recent Activity";
    feedHead.appendChild(feedTitle);

    const feedControls = doc.createElement("div");
    feedControls.className = "pf-act-feed-controls";

    const activeFilter = props.feedFilter ?? "all";
    const hasMixedLevels =
      alertItems.length > 0 && alertItems.length < feed.length;
    if (hasMixedLevels && props.onFeedFilterChange) {
      const seg = doc.createElement("div");
      seg.className = "pf-act-filter-seg";
      const allBtn = makeActionBtn(
        doc,
        isZh ? "全部" : "All",
        `pf-act-filter-btn${activeFilter === "all" ? " is-active" : ""}`,
        () => props.onFeedFilterChange!("all"),
        "pf-status-filter-all"
      );
      allBtn.setAttribute(
        "aria-pressed",
        activeFilter === "all" ? "true" : "false"
      );
      seg.appendChild(allBtn);
      const alertsBtn = makeActionBtn(
        doc,
        isZh ? "仅异常" : "Alerts",
        `pf-act-filter-btn${activeFilter === "alerts" ? " is-active" : ""}`,
        () => props.onFeedFilterChange!("alerts"),
        "pf-status-filter-alerts"
      );
      alertsBtn.setAttribute(
        "aria-pressed",
        activeFilter === "alerts" ? "true" : "false"
      );
      seg.appendChild(alertsBtn);
      feedControls.appendChild(seg);
    }

    feedControls.appendChild(
      makeActionBtn(
        doc,
        isZh ? "清空" : "Clear",
        "pf-kit-btn pf-kit-btn--ghost pf-act-clear-btn",
        props.onClearFeed,
        "pf-status-clear-notices"
      )
    );
    feedHead.appendChild(feedControls);
    feedWrap.appendChild(feedHead);

    const visibleItems = (activeFilter === "alerts" ? alertItems : feed).slice(
      0,
      4
    );
    for (const item of visibleItems) {
      const isAlertRow =
        item.level === "error" ||
        item.level === "warning" ||
        item.level === "warn";
      const row = doc.createElement("div");
      const clsLvl = item.level === "warn" ? "warning" : item.level;
      row.className = `pf-act-feed-row is-${clsLvl}${isAlertRow ? " is-clickable" : ""}`;
      if (isAlertRow) {
        const targetModule = resolveActivityAlertModule(item);
        row.setAttribute("role", "button");
        row.setAttribute("tabindex", "0");
        row.setAttribute("data-alert-module", targetModule);
        row.addEventListener("click", () => props.onOpenSettings(targetModule));
        row.addEventListener("keydown", (e: KeyboardEvent) => {
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            props.onOpenSettings(targetModule);
          }
        });
      }
      const fDot = doc.createElement("span");
      fDot.className = "pf-act-feed-dot";
      const msg = doc.createElement("span");
      msg.className = "pf-act-feed-msg";
      msg.textContent = item.message;
      const age = doc.createElement("span");
      age.className = "pf-act-feed-age pf-tnum";
      age.textContent = formatRelativeAge(item.at, isZh);
      row.appendChild(fDot);
      row.appendChild(msg);
      row.appendChild(age);
      feedWrap.appendChild(row);
    }

    container.appendChild(feedWrap);
  }

  // ── 4. Quick Jump Footer (omitted in compact orb drawer) ──
  if (compact) return;
  const actions = doc.createElement("div");
  actions.className = "pf-status-popover-actions";
  const addFootBtn = (
    icon: PfIconName,
    label: string,
    testId: string,
    onClick: () => void
  ) => {
    const b = doc.createElement("button");
    b.type = "button";
    b.className = "pf-btn pf-btn-secondary pf-act-foot-btn";
    b.setAttribute("data-pf-testid", testId);
    const ic = doc.createElement("span");
    ic.className = "pf-act-foot-icon";
    setPfIcon(ic, icon, 13);
    const tx = doc.createElement("span");
    tx.textContent = label;
    b.appendChild(ic);
    b.appendChild(tx);
    b.addEventListener("click", onClick);
    actions.appendChild(b);
  };
  addFootBtn(
    "refresh-cw",
    isZh ? "立即同步" : "Sync now",
    "pf-status-sync",
    props.onSyncNow
  );
  addFootBtn(
    "panel-right",
    isZh ? "伴读面板" : "Companion",
    "pf-status-companion",
    props.onOpenCompanion
  );
  addFootBtn(
    "book-open",
    isZh ? "文献库" : "Literature Hub",
    "pf-status-hub",
    props.onOpenHub
  );
  addFootBtn(
    "settings",
    isZh ? "插件设置" : "Settings",
    "pf-status-settings",
    () => props.onOpenSettings()
  );
  container.appendChild(actions);
}
