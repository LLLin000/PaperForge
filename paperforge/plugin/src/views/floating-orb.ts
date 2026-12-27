/**
 * PaperForge 2.1.0 — Precision Halo Floating Action Orb.
 *
 * Replaces scattered topbar/sidebar activity buttons and strips with a single
 * 38px frosted-glass action orb encircled by a 42px SVG precision halo ring:
 * - Level 0 (Idle): subtle frosted breathing halo + 6px status dot
 * - Level 0 (Active): dual-tone gradient progress arc + glowing tip dot + tabular %
 * - Completion: restrained 600ms emerald ripple ring (respects reduced motion)
 * - Level 1 (Hover Peek): single-line horizontal pill gliding LEFT of the orb
 * - Level 2 (Click Fan-Out): 3-4 micro-tool buttons staggering UPWARD
 * - Level 3 (Popover): mutually exclusive Fetch (Chrome-only), Queue, or Search popover
 */

import { t } from "../i18n";
import type {
  NativeEmbedHitDto,
  NativeFetchRunDto,
  PaperForgeClient,
} from "../client/paperforge-client";
import {
  renderActivityPopover,
  type ActivityPopoverProps,
  type ActivityTaskEntry,
} from "./activity-popover";
import { setPfIcon, type PfIconName } from "./icons";
import type { LayerStack } from "../uikit/layer-stack";
import {
  LIVE_TRANS_MODES,
  type LiveTransMode,
  type TransPaperStatusState,
} from "./pdf-live-translation";

function buildOrbMcpDeepReadPrompt(paperKey: string, title?: string): string {
  const safeKey = String(paperKey || "").trim();
  const titleHint = title ? ` ("${String(title).trim()}")` : "";
  return `Deep read paper ${safeKey}${titleHint} using PaperForge MCP (paperforge_deep_read / paperforge_paper_board / paperforge_read_paper): run a 3-pass critical appraisal, refine Living Memory facets via paperforge_memory_refine, and record verified reading-log evidence.`;
}

const SVG_NS = "http://www.w3.org/2000/svg";

export const ORB_SVG_SIZE = 42;
export const ORB_RING_CENTER = ORB_SVG_SIZE / 2;
export const ORB_RING_RADIUS = 19;
export const ORB_RING_CIRCUMFERENCE = 2 * Math.PI * ORB_RING_RADIUS;
export const DEFAULT_FALLBACK_COLLECTION = "PaperForge Inbox";

export type OrbContextMode = "library" | "pdf" | "paper_note" | "writing";

export type OrbPopoverId =
  | "fetch"
  | "queue"
  | "search"
  | "translate"
  | "library_ops"
  | "reader_appearance"
  | "paper_ai"
  | "insert_cite";

export type OrbToolId = OrbPopoverId | "open_pdf";

export interface OrbPaperInfo {
  key: string;
  title?: string;
  citekey?: string;
  notePath?: string;
  pdfAvailable?: boolean;
}

export interface OrbReaderAppearanceSnapshot {
  theme: "paper" | "sepia" | "dark";
  fitWidth?: boolean;
  scale?: number;
  setTheme: (theme: "paper" | "sepia" | "dark") => void;
  setFitWidth: () => void;
  resetZoom: () => void;
  openCompanionNote: () => void | Promise<void>;
  surfaceMode?: "pdf" | "reconstruct";
  setSurfaceMode?: (mode: "pdf" | "reconstruct") => void | Promise<void>;
  reconstructLayout?: "zen" | "journal";
  setReconstructLayout?: (layout: "zen" | "journal") => void;
  reconstructLangMode?: "zh" | "bilingual" | "en";
  setReconstructLangMode?: (mode: "zh" | "bilingual" | "en") => void;
  reconstructHasTranslation?: boolean;
}

export interface OrbCitationItem {
  key: string;
  title: string;
  firstAuthor?: string;
  year?: string;
  citekey?: string;
  notePath?: string;
}

export type OrbOpenTarget = "note" | "pdf" | "split";

export interface OrbSearchItem {
  key: string;
  title: string;
  firstAuthor?: string;
  year?: string;
  journal?: string;
  citekey?: string;
  notePath?: string;
  snippet?: string;
  page?: number | null;
  unitId?: string;
  pdfAnchor?: Record<string, unknown>;
  badge?: string;
  hasPdf?: boolean;
}

export interface OrbSearchEngine {
  id: string;
  label: string;
  labelEn?: string;
  placeholder?: string;
  placeholderEn?: string;
  search?: (query: string) => Promise<OrbSearchItem[]> | OrbSearchItem[];
}

export interface OrbToolboxBridge {
  syncZotero?: () => void | Promise<void>;
  backfillEmbeddings?: () => void | Promise<void>;
  openLiteratureBase?: () => void | Promise<void>;
  openHealthCheck?: () => void | Promise<void>;
  openSettings?: () => void;
  getReaderAppearance?: () => OrbReaderAppearanceSnapshot | null;
  getActivePaper?: () => OrbPaperInfo | null;
  copyText?: (text: string) => Promise<boolean> | boolean;
  openCompanionNote?: (paper: OrbPaperInfo) => void | Promise<void>;
  openPaperPdf?: (paper: OrbPaperInfo) => void | Promise<void>;
  runPaperIndexOrOcr?: (paper: OrbPaperInfo) => void | Promise<void>;
  searchCitations?: (
    query: string
  ) => OrbCitationItem[] | Promise<OrbCitationItem[]>;
  insertCitation?: (
    item: OrbCitationItem,
    format: "wikilink" | "citekey"
  ) => Promise<boolean> | boolean;
}

export interface OrbTranslationSnapshot {
  mode: LiveTransMode;
  status: TransPaperStatusState;
  pageCount?: number;
  cacheBytes?: number;
  progressPct?: number;
  stage?: string;
  error?: string;
  missingUnits?: number;
  tasksHit?: number;
  tasksTotal?: number;
  ocrBundleMissing?: boolean;
  hasApiKey: boolean;
  hasTransBin: boolean;
  targetLang: string;
  fontPreset?: string;
  setMode: (mode: LiveTransMode) => void | Promise<void>;
  setPendingTargetMode?: (mode: LiveTransMode) => void;
  startTranslate: (opts?: {
    force?: boolean;
    targetMode?: LiveTransMode;
  }) => void | Promise<void>;
  cancelTranslate: () => void | Promise<void>;
  setTargetLang: (lang: string) => void | Promise<void>;
  setFontPreset?: (preset: string) => void | Promise<void>;
  refreshStatus?: () => void | Promise<void>;
  openSettings: () => void;
}
export type OrbStatusTone =
  "ready" | "active" | "warning" | "error" | "complete";

export interface OrbHaloGeometry {
  clampedPct: number;
  dashArray: number;
  dashOffset: number;
  tipX: number;
  tipY: number;
  showTip: boolean;
}

export interface OrbFetchQueueItem {
  id: string;
  query: string;
  title: string;
  source: string;
  stage: "searching" | "downloading" | "done" | "needs_login" | "failed";
  progress?: number;
  statusText?: string;
  zoteroCollection?: string;
  error?: string;
  manualUrl?: string;
  localPdfPath?: string;
}

export interface FloatingOrbState {
  tasks?: ActivityTaskEntry[];
  paperCount?: number | null;
  hasAttention?: boolean;
  hasError?: boolean;
  isPdfViewActive?: boolean;
  contextMode?: OrbContextMode;
  activeDomainCollection?: string;
  defaultCollection?: string;
}

export interface FloatingOrbOptions {
  container: HTMLElement;
  layerStack?: LayerStack;
  isZh?: boolean | (() => boolean);
  getPaperCount?: () => number | null;
  getTasks?: () => ActivityTaskEntry[];
  hasAttention?: () => boolean;
  hasError?: () => boolean;
  isPdfViewActive?: () => boolean;
  getContextMode?: () => OrbContextMode;
  getToolboxBridge?: () => OrbToolboxBridge | null;
  getActiveDomainCollection?: () => string;
  getDefaultCollection?: () => string;
  getZoteroDataDir?: () => string;
  getClient?: () => PaperForgeClient | null | undefined;
  onOpenSearch?: () => void;
  onMorphSearchActiveChange?: (active: boolean) => void;
  getSearchItems?: () => OrbSearchItem[];
  searchEngines?: OrbSearchEngine[];
  onCopyCitation?: (item: OrbSearchItem) => Promise<boolean> | boolean;
  onOpenPaper?: (
    docId: string,
    opts?: {
      target?: OrbOpenTarget;
      page?: number | null;
      unitId?: string;
      pdfAnchor?: Record<string, unknown>;
    }
  ) => void;
  getTranslationBridge?: () => OrbTranslationSnapshot | null;
  onOpenChrome?: (url?: string) => void;
  onSyncNow?: () => void;
  onPauseAll?: () => void;
  onPauseOcr?: (jobId: string) => void;
  onResumeEmbed?: () => void;
  onRepairOcr?: () => void;
  onOpenCompanion?: () => void;
  onOpenHub?: () => void;
  onOpenSettings?: (moduleId?: string) => void;
  onFetchComplete?: (query: string, res: NativeFetchRunDto) => void;
  onFetchBatchComplete?: (result: {
    resolvedKeys: string[];
    orgFolderId: string | null;
    queries?: string[];
    needsSync?: boolean;
  }) => Promise<void> | void;
  getOrgTree?: () => Promise<{
    folders: Array<{ id: string; name: string; parent_id: string | null }>;
  } | null>;
  getActiveOrgFolderId?: () => string | null;
  getInboxCollectionName?: () => string;
  onSaveDefaultCollection?: (collection: string) => void;
  getActivityProps?: () => Partial<ActivityPopoverProps>;
  onQueuePopoverOpen?: () => void;
}

let orbInstanceSeq = 0;

function tr(key: string, fallback: string): string {
  const val = t(key);
  return val && val !== key ? val : fallback;
}

/**
 * Pure geometry helper for the 42×42 SVG precision halo ring.
 * Arc starts at 12 o'clock (-90deg) and sweeps clockwise.
 */
export function computeOrbHaloGeometry(progressPct: number): OrbHaloGeometry {
  const safe = Number.isFinite(progressPct) ? progressPct : 0;
  const clampedPct = Math.max(0, Math.min(100, safe));
  const dashArray = ORB_RING_CIRCUMFERENCE;
  const dashOffset = dashArray * (1 - clampedPct / 100);
  const angleRad = -Math.PI / 2 + (clampedPct / 100) * Math.PI * 2;
  const tipX = ORB_RING_CENTER + ORB_RING_RADIUS * Math.cos(angleRad);
  const tipY = ORB_RING_CENTER + ORB_RING_RADIUS * Math.sin(angleRad);
  return {
    clampedPct,
    dashArray,
    dashOffset,
    tipX: Number(tipX.toFixed(3)),
    tipY: Number(tipY.toFixed(3)),
    showTip: clampedPct > 0 && clampedPct < 100,
  };
}

/**
 * Extract deduplicated fetch queries from free-form text, multi-line paste,
 * BibTeX (`.bib`), or RIS (`.ris`) payloads.
 */
export function parseFetchInputEntries(raw: string): string[] {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: string) => {
    const clean = val
      .trim()
      .replace(/^[{"]+|[}",]+$/g, "")
      .trim();
    if (!clean) return;
    const norm = clean.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push(clean);
  };

  // BibTeX entries: prefer DOI -> eprint (arXiv) -> PMID -> PMCID -> title
  if (/@[a-zA-Z]+\s*\{/.test(text)) {
    const blocks = text.split(/(?=@[a-zA-Z]+\s*\{)/);
    for (const block of blocks) {
      if (!block.trim()) continue;
      const doiMatch = block.match(/\bdoi\s*=\s*[{"]([^}"]+)[}"]/i);
      if (doiMatch?.[1]) {
        push(doiMatch[1]);
        continue;
      }
      const epMatch = block.match(/\beprint\s*=\s*[{"]([^}"]+)[}"]/i);
      if (epMatch?.[1]) {
        const ep = epMatch[1].trim();
        const isArxiv =
          /^arxiv:/i.test(ep) ||
          /^\d{4}\.\d{4,5}(?:v\d+)?$/i.test(ep) ||
          /^[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?$/i.test(ep) ||
          /\barchiveprefix\s*=\s*[{"']?\s*arxiv\b/i.test(block);
        push(isArxiv && !/^arxiv:/i.test(ep) ? `arXiv:${ep}` : ep);
        continue;
      }
      const pmidMatch = block.match(/\bpmid\s*=\s*[{"]?(\d{4,12})[}"]?/i);
      if (pmidMatch?.[1]) {
        push(`PMID:${pmidMatch[1]}`);
        continue;
      }
      const pmcidMatch = block.match(/\bpmcid\s*=\s*[{"]?(PMC\d+)[}"]?/i);
      if (pmcidMatch?.[1]) {
        push(pmcidMatch[1].toUpperCase());
        continue;
      }
      const titleMatch = block.match(/\btitle\s*=\s*[{"]([^}"]+)[}"]/i);
      if (titleMatch?.[1]) {
        push(titleMatch[1]);
      }
    }
    if (out.length > 0) return out;
  }

  // RIS entries: prefer DO tag, fallback to TI tag
  if (/^(?:TY|DO|TI)\s{1,3}-/m.test(text)) {
    const records = text.split(/^ER\s{1,3}-/m);
    for (const rec of records) {
      const doiMatch = rec.match(/^DO\s{1,3}-\s*(.+)$/m);
      if (doiMatch?.[1]) {
        push(doiMatch[1]);
        continue;
      }
      const tiMatch = rec.match(/^TI\s{1,3}-\s*(.+)$/m);
      if (tiMatch?.[1]) {
        push(tiMatch[1]);
      }
    }
    if (out.length > 0) return out;
  }

  // Multi-line plain text (DOIs, PMIDs, URLs, titles)
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) push(trimmed);
  }
  return out;
}

function summarizeActiveProgress(tasks: ActivityTaskEntry[]): {
  activeCount: number;
  pct: number;
  hasProgress: boolean;
  primary: ActivityTaskEntry | null;
} {
  if (!tasks.length) {
    return { activeCount: 0, pct: 0, hasProgress: false, primary: null };
  }
  let completed = 0;
  let total = 0;
  for (const task of tasks) {
    if (task.total && task.total > 0) {
      total += task.total;
      completed += Math.min(task.total, Math.max(0, task.current ?? 0));
    }
  }
  const hasProgress = total > 0;
  const pct = hasProgress
    ? Math.max(0, Math.min(100, Math.round((completed / total) * 100)))
    : 0;
  return {
    activeCount: tasks.length,
    pct,
    hasProgress,
    primary: tasks[0],
  };
}

const FETCH_SUCCESS_STATUSES = new Set([
  "OK",
  "SUCCESS",
  "DOWNLOADED",
  "SAVED",
  "FETCHED",
  "CACHED",
  "COMPLETED",
  "WRITTEN",
  "FOUND_LOCAL",
]);

export function isFetchSuccessStatus(rawStatus?: string): boolean {
  const s = String(rawStatus ?? "")
    .trim()
    .toUpperCase();
  return (
    s.length > 0 && (s.startsWith("FETCHED_") || FETCH_SUCCESS_STATUSES.has(s))
  );
}

export function classifyFetchOutcome(
  res: NativeFetchRunDto | null,
  opts?: { targetZoteroKey?: string }
): {
  stage: OrbFetchQueueItem["stage"];
  source: string;
  statusTextZh: string;
  statusTextEn: string;
  title?: string;
  manualUrl?: string;
  localPdfPath?: string;
} {
  if (!res) {
    return {
      stage: "failed",
      source: "Chrome",
      statusTextZh: "未连接到抓取服务",
      statusTextEn: "Fetch service unavailable",
    };
  }
  const fetchObj = res.fetch ?? {};
  const rawStatus = String(
    fetchObj.status ?? fetchObj.outcome ?? fetchObj.code ?? ""
  )
    .trim()
    .toUpperCase();
  const rawSource = String(
    fetchObj.source ?? fetchObj.provider ?? fetchObj.channel ?? ""
  ).trim();
  const sourceLabel =
    rawSource || (rawStatus.includes("CHROME") ? "Chrome 机构" : "PMC OA");
  const title =
    typeof fetchObj.title === "string" && fetchObj.title.trim()
      ? fetchObj.title.trim()
      : undefined;
  const errText =
    typeof fetchObj.error === "string" && fetchObj.error.trim()
      ? fetchObj.error.trim()
      : typeof fetchObj.message === "string" && fetchObj.message.trim()
        ? fetchObj.message.trim()
        : "";
  const manualDl =
    fetchObj.manual_download && typeof fetchObj.manual_download === "object"
      ? (fetchObj.manual_download as Record<string, unknown>)
      : null;
  const manualAct =
    fetchObj.manual_action && typeof fetchObj.manual_action === "object"
      ? (fetchObj.manual_action as Record<string, unknown>)
      : null;
  const rawManualUrl = String(
    manualDl?.open_url ??
      manualAct?.url ??
      fetchObj.open_url ??
      fetchObj.manual_url ??
      ""
  ).trim();
  const manualUrl = /^https?:\/\//i.test(rawManualUrl)
    ? rawManualUrl
    : undefined;

  if (rawStatus === "WEBVPN_EXPIRED" || fetchObj.webvpn_expired === true) {
    return {
      stage: "needs_login",
      source: rawSource || "WebVPN",
      statusTextZh: "WebVPN 已过期 · 请重新登录",
      statusTextEn: "WebVPN expired · Sign in again",
      title,
      manualUrl,
    };
  }

  if (rawStatus === "BLOCKED_BY_HOST") {
    return {
      stage: "needs_login",
      source: rawSource || "Chrome 机构",
      statusTextZh: "目标站点拦截 · 请在 Chrome 打开",
      statusTextEn: "Blocked by host · Open in Chrome",
      title,
      manualUrl,
    };
  }

  if (rawStatus === "MANUAL_REQUIRED") {
    return {
      stage: "needs_login",
      source: rawSource || "Chrome 机构",
      statusTextZh: "需手动下载 · 打开 Chrome",
      statusTextEn: "Manual download · Open Chrome",
      title,
      manualUrl,
    };
  }

  if (
    rawStatus === "NEEDS_LOGIN" ||
    rawStatus === "LOGIN_REQUIRED" ||
    rawStatus === "CAPTCHA_REQUIRED" ||
    rawStatus === "CHALLENGE_REQUIRED" ||
    fetchObj.needs_login === true
  ) {
    return {
      stage: "needs_login",
      source: rawSource || "Chrome 机构",
      statusTextZh: "需登录 → 打开 Chrome",
      statusTextEn: "Sign in → Open Chrome",
      title,
      manualUrl,
    };
  }

  if (
    rawStatus === "NOT_ENTITLED" ||
    rawStatus === "PAYWALLED" ||
    rawStatus === "PAYWALL"
  ) {
    return {
      stage: "failed",
      source: sourceLabel,
      statusTextZh: "无机构订阅权限 / 付费墙",
      statusTextEn: "Not entitled / Paywalled",
      title,
      manualUrl,
    };
  }

  if (rawStatus === "RATE_LIMITED" || rawStatus === "TOO_MANY_REQUESTS") {
    return {
      stage: "failed",
      source: sourceLabel,
      statusTextZh: "请求受限 · 请稍后重试",
      statusTextEn: "Rate limited · Retry shortly",
      title,
      manualUrl,
    };
  }

  if (
    rawStatus === "NOT_FOUND" ||
    rawStatus === "NO_PDF" ||
    rawStatus === "UNAVAILABLE"
  ) {
    return {
      stage: "failed",
      source: sourceLabel,
      statusTextZh: "未找到可下载全文",
      statusTextEn: "Full text not found",
      title,
      manualUrl,
    };
  }

  if (
    rawStatus === "FAILED" ||
    rawStatus === "ERROR" ||
    rawStatus === "TIMEOUT" ||
    rawStatus === "NETWORK_ERROR" ||
    fetchObj.ok === false ||
    (rawStatus.length > 0 && !isFetchSuccessStatus(rawStatus))
  ) {
    const zhFallback =
      errText && /[\u4e00-\u9fff]/.test(errText)
        ? errText
        : rawStatus === "TIMEOUT"
          ? "抓取超时 · 请重试"
          : rawStatus === "NETWORK_ERROR"
            ? "网络异常 · 请检查网络或代理"
            : rawStatus
              ? `抓取未通过 (${rawStatus})`
              : "抓取未通过";
    return {
      stage: "failed",
      source: sourceLabel,
      statusTextZh: zhFallback,
      statusTextEn:
        errText || (rawStatus ? `Fetch failed (${rawStatus})` : "Fetch failed"),
      title,
      manualUrl,
    };
  }

  const zoteroStatus = String(res.zotero_status ?? fetchObj.zotero_status ?? "")
    .trim()
    .toLowerCase();
  const assignedFolderId = String(
    res.assigned_folder_id ?? fetchObj.assigned_folder_id ?? ""
  ).trim();
  const localPdfPath =
    typeof res.local_pdf_path === "string" && res.local_pdf_path.trim()
      ? res.local_pdf_path.trim()
      : typeof fetchObj.pdf_path === "string" && fetchObj.pdf_path.trim()
        ? fetchObj.pdf_path.trim()
        : undefined;

  if (res.local_pdf_archived === true) {
    return {
      stage: "done",
      source: sourceLabel,
      statusTextZh: assignedFolderId
        ? "已本地归档并归入项目 · Zotero 离线"
        : "已本地归档 · Zotero 离线",
      statusTextEn: assignedFolderId
        ? "Archived locally & assigned · Zotero offline"
        : "Archived locally · Zotero offline",
      title,
      localPdfPath,
    };
  }

  if (zoteroStatus === "staged_locally" && !opts?.targetZoteroKey) {
    return {
      stage: "done",
      source: sourceLabel,
      statusTextZh: "PDF 已下载（Zotero 未运行，打开 Zotero 后重试导入）",
      statusTextEn: "PDF saved (open Zotero to import)",
      title,
      localPdfPath,
    };
  }

  if (assignedFolderId) {
    return {
      stage: "done",
      source: sourceLabel,
      statusTextZh: "已入库并归入项目",
      statusTextEn: "Saved & assigned to project",
      title,
    };
  }

  return {
    stage: "done",
    source: sourceLabel,
    statusTextZh: res.synced ? "已写回 Zotero · 已入库" : "已写回 Zotero",
    statusTextEn: res.synced ? "Saved to Zotero · Indexed" : "Saved to Zotero",
    title,
  };
}

export class PaperForgeFloatingOrb {
  private _opts: FloatingOrbOptions;
  private _doc: Document;
  private _rootEl: HTMLElement;
  private _orbBtnEl: HTMLButtonElement;
  private _svgEl: SVGSVGElement;
  private _arcEl: SVGCircleElement;
  private _tipEl: SVGCircleElement;
  private _statusDotEl: HTMLElement;
  private _iconSlotEl: HTMLElement;
  private _pctLabelEl: HTMLElement;
  private _hoverPeekEl: HTMLElement;
  private _hoverPeekDotEl: HTMLElement;
  private _hoverPeekTextEl: HTMLElement;
  private _fanoutEl: HTMLElement;
  private _fanoutSignature = "";
  private _fanoutButtons: Array<{
    id: OrbToolId;
    btn: HTMLButtonElement;
  }> = [];
  private _popoverEl: HTMLElement;
  private _gradIdLight: string;
  private _gradIdDark: string;
  private _layerPrefix: string;
  private _previouslyFocusedEl: HTMLElement | null = null;

  private _state: FloatingOrbState = {};
  private _isOpen = false;
  private _isPeeking = false;
  private _isMorphSearch = false;
  private _activePopover: OrbPopoverId | null = null;
  private _lastOrbIconKey = "";
  private _lastPopoverSignature = "";
  private _hadActiveTasks = false;
  private _lastPct = 0;
  private _rippleTimer: ReturnType<typeof setTimeout> | null = null;
  private _closeTimer: ReturnType<typeof setTimeout> | null = null;
  private _morphCloseTimer: ReturnType<typeof setTimeout> | null = null;
  private _morphFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private _searchTimer: ReturnType<typeof setTimeout> | null = null;
  private _destroyed = false;

  // Fetch drawer state
  private _fetchQueue: OrbFetchQueueItem[] = [];
  private _fetchOrgFolders: Array<{
    id: string;
    name: string;
    parent_id: string | null;
  }> = [];
  private _fetchSelectedOrgFolderId = "";
  private _fetchExplicitTargetSet = false;
  private _chromeSessionReady: boolean | null = null;
  private _fetchAvailable: boolean | null = null;
  private _webvpnValid = false;
  private _webvpnExpired = false;
  private _webvpnNeedsLogin = false;
  private _webvpnBase = "";
  private _webvpnLoginWaiting = false;
  private _webvpnLoginError: string | null = null;
  private _fetchMetaLoadedAt = 0;
  private _fetchMetaInFlight = false;
  private _webvpnPollTimer: ReturnType<typeof setInterval> | null = null;
  private _webvpnPollDeadline = 0;
  private _webvpnFocusHandler: (() => void) | null = null;
  private _fetchStatusEventHandler: (() => void) | null = null;
  private _fetchInputEl: HTMLTextAreaElement | null = null;
  private _fetchProjectSelectEl: HTMLSelectElement | null = null;
  private _fetchBatchBarEl: HTMLElement | null = null;
  private _fetchQueueEl: HTMLElement | null = null;
  private _fetchChromeMetaEl: HTMLElement | null = null;
  private _fetchRunningCount = 0;
  private _fetchCancelled = false;
  private _fetchBatchTotal = 0;
  private _fetchBatchDone = 0;

  // Morph search bar state
  private _morphWrapEl: HTMLElement | null = null;
  private _morphEngineBtnEl: HTMLButtonElement | null = null;
  private _morphInputEl: HTMLInputElement | null = null;
  private _morphLatencyEl: HTMLElement | null = null;
  private _morphResultsEl: HTMLElement | null = null;
  private _morphFooterEl: HTMLElement | null = null;
  private _morphEngineIdx = 0;
  private _morphDeepActive = false;
  private _morphRenderedDeep = false;
  private _morphItems: OrbSearchItem[] = [];
  private _morphSelectedIdx = 0;
  private _morphReqSeq = 0;
  private _searchHayCache = new WeakMap<OrbSearchItem, string>();
  private _lastHaloSig = "";
  private _onMorphCaptureKeyDown: ((ev: KeyboardEvent) => void) | null = null;
  private _handledMorphKeyEvents = new WeakSet<Event>();
  private _transHighlightAction = false;
  private _transPendingMode: LiveTransMode | null = null;
  private _citeFormat: "citekey" | "wikilink" = "citekey";
  private _citeInputEl: HTMLInputElement | null = null;
  private _citeResultsEl: HTMLElement | null = null;
  private _citeTimer: ReturnType<typeof setTimeout> | null = null;
  private _copyFeedbackTimers: ReturnType<typeof setTimeout>[] = [];

  private _onDocKeyDown: (ev: KeyboardEvent) => void;
  private _onDocPointerDown: (ev: Event) => void;

  private _el<K extends keyof HTMLElementTagNameMap>(
    parent: HTMLElement | null,
    tag: K,
    cls?: string,
    text?: string,
    tid?: string
  ): HTMLElementTagNameMap[K] {
    const el = this._doc.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    if (tid) el.setAttribute("data-pf-testid", tid);
    parent?.appendChild(el);
    return el;
  }

  private _sv<K extends keyof SVGElementTagNameMap>(
    tag: K,
    attrs: Record<string, string | number>,
    parent?: Element
  ): SVGElementTagNameMap[K] {
    const el = this._doc.createElementNS(
      SVG_NS,
      tag
    ) as SVGElementTagNameMap[K];
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    parent?.appendChild(el);
    return el;
  }

  constructor(opts: FloatingOrbOptions) {
    this._opts = opts;
    this._doc = opts.container.ownerDocument || document;
    orbInstanceSeq += 1;
    this._gradIdLight = `pf-orb-grad-light-${orbInstanceSeq}`;
    this._gradIdDark = `pf-orb-grad-dark-${orbInstanceSeq}`;
    this._layerPrefix = `pf-orb-${orbInstanceSeq}`;

    this._rootEl = this._el(
      opts.container,
      "div",
      "pf-orb-root",
      undefined,
      "floating-orb-root"
    );

    // Hover peek pill (glides LEFT of the orb)
    this._hoverPeekEl = this._el(
      this._rootEl,
      "div",
      "pf-orb-hover-peek",
      undefined,
      "floating-orb-hover-peek"
    );
    this._hoverPeekEl.setAttribute("aria-hidden", "true");
    this._hoverPeekDotEl = this._el(
      this._hoverPeekEl,
      "span",
      "pf-orb-peek-dot"
    );
    this._hoverPeekTextEl = this._el(
      this._hoverPeekEl,
      "span",
      "pf-orb-peek-text pf-tnum"
    );

    // Popover container (glides LEFT of the orb, mutually exclusive)
    this._popoverEl = this._el(
      this._rootEl,
      "div",
      "pf-orb-popover",
      undefined,
      "floating-orb-popover"
    );
    this._popoverEl.hidden = true;

    // Upward staggered Fan-Out menu
    this._fanoutEl = this._el(
      this._rootEl,
      "div",
      "pf-orb-fanout",
      undefined,
      "floating-orb-fanout"
    );
    this._fanoutEl.setAttribute("role", "menu");
    this._fanoutEl.setAttribute("aria-hidden", "true");

    // Anchor wrapper for 42×42 SVG ring + 38×38 frosted orb button
    const anchor = this._el(this._rootEl, "div", "pf-orb-anchor");

    // SVG Precision Halo Ring (42×42)
    this._svgEl = this._sv(
      "svg",
      {
        class: "pf-orb-halo-svg",
        viewBox: `0 0 ${ORB_SVG_SIZE} ${ORB_SVG_SIZE}`,
        width: ORB_SVG_SIZE,
        height: ORB_SVG_SIZE,
        "aria-hidden": "true",
        "data-pf-testid": "floating-orb-halo",
      },
      anchor
    );

    const defs = this._sv("defs", {}, this._svgEl);
    defs.appendChild(
      this._createGradient(this._gradIdLight, "#18181b", "#52525b")
    );
    defs.appendChild(
      this._createGradient(this._gradIdDark, "#f4f4f5", "#a1a1aa")
    );

    const ringBase = {
      cx: ORB_RING_CENTER,
      cy: ORB_RING_CENTER,
      r: ORB_RING_RADIUS,
      fill: "none",
    };
    this._sv("circle", { class: "pf-orb-ripple", ...ringBase }, this._svgEl);
    this._sv("circle", { class: "pf-orb-halo-idle", ...ringBase }, this._svgEl);
    this._sv(
      "circle",
      { class: "pf-orb-halo-track", ...ringBase },
      this._svgEl
    );
    this._arcEl = this._sv(
      "circle",
      {
        class: "pf-orb-halo-arc",
        ...ringBase,
        "stroke-linecap": "round",
        stroke: `url(#${this._gradIdLight})`,
        transform: `rotate(-90 ${ORB_RING_CENTER} ${ORB_RING_CENTER})`,
        "stroke-dasharray": ORB_RING_CIRCUMFERENCE,
        "stroke-dashoffset": ORB_RING_CIRCUMFERENCE,
        "data-pf-testid": "floating-orb-halo-arc",
      },
      this._svgEl
    );
    this._tipEl = this._sv(
      "circle",
      {
        class: "pf-orb-halo-tip",
        r: "2.2",
        cx: ORB_RING_CENTER,
        cy: ORB_RING_CENTER - ORB_RING_RADIUS,
        "data-pf-testid": "floating-orb-halo-tip",
      },
      this._svgEl
    );

    // 38×38 Frosted glass button
    this._orbBtnEl = this._el(
      anchor,
      "button",
      "pf-orb-btn",
      undefined,
      "floating-orb-btn"
    );
    this._orbBtnEl.type = "button";
    this._orbBtnEl.setAttribute("role", "button");
    this._orbBtnEl.setAttribute("aria-expanded", "false");

    this._iconSlotEl = this._el(this._orbBtnEl, "span", "pf-orb-icon");
    setPfIcon(this._iconSlotEl, "sparkles", 15);
    this._pctLabelEl = this._el(
      this._orbBtnEl,
      "span",
      "pf-orb-pct pf-tnum",
      undefined,
      "floating-orb-pct"
    );
    this._statusDotEl = this._el(
      this._orbBtnEl,
      "span",
      "pf-orb-status-dot",
      undefined,
      "floating-orb-status-dot"
    );
    this._statusDotEl.setAttribute("aria-hidden", "true");

    anchor.appendChild(this._orbBtnEl);

    // Pointer hover peek
    anchor.addEventListener("pointerenter", () => {
      this._isPeeking = true;
      this._syncPeekVisibility();
    });
    anchor.addEventListener("pointerleave", () => {
      this._isPeeking = false;
      this._syncPeekVisibility();
    });

    // Click toggles fan-out
    this._orbBtnEl.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.toggleMenu();
    });

    // Global dismiss handlers
    this._onDocKeyDown = (ev: KeyboardEvent) => {
      if (this._destroyed || ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Escape") {
        // When a shared LayerStack is wired, it owns strict LIFO Escape ordering.
        if (this._opts.layerStack) return;
        if (this._isMorphSearch) {
          ev.preventDefault();
          ev.stopPropagation();
          this.closeMorphSearch({ restoreFocus: true });
          return;
        }
        if (this._activePopover) {
          ev.preventDefault();
          ev.stopPropagation();
          this.closePopover({ restoreFocus: true });
          return;
        }
        if (this._isOpen) {
          ev.preventDefault();
          ev.stopPropagation();
          this.closeMenu({ restoreFocus: true });
        }
      } else if (
        this._isOpen &&
        !this._activePopover &&
        !this._isMorphSearch &&
        (ev.key === "ArrowUp" || ev.key === "ArrowDown")
      ) {
        const items = Array.from(
          this._fanoutEl.querySelectorAll<HTMLButtonElement>(
            '[role="menuitem"]'
          )
        );
        if (items.length === 0) return;
        ev.preventDefault();
        const curIdx = items.indexOf(
          this._doc.activeElement as HTMLButtonElement
        );
        const dir = ev.key === "ArrowUp" ? -1 : 1;
        const nextIdx =
          curIdx === -1
            ? dir === -1
              ? items.length - 1
              : 0
            : (curIdx + dir + items.length) % items.length;
        items[nextIdx].focus();
      }
    };

    this._onDocPointerDown = (ev: Event) => {
      if (this._destroyed) return;
      if (!this._isOpen && !this._activePopover && !this._isMorphSearch) return;
      const target = ev.target as Node | null;
      if (target && this._rootEl.contains(target)) return;
      if (this._isMorphSearch) this.closeMorphSearch();
      this.closePopover();
      this.closeMenu();
    };

    this._doc.addEventListener("keydown", this._onDocKeyDown);
    this._doc.addEventListener("pointerdown", this._onDocPointerDown);

    opts.container.appendChild(this._rootEl);
    this._rebuildFanout();
    this.update();
  }

  private _isZh(): boolean {
    if (typeof this._opts.isZh === "function") return this._opts.isZh();
    if (typeof this._opts.isZh === "boolean") return this._opts.isZh;
    return true;
  }

  private _isDarkTheme(): boolean {
    const body = this._doc.body;
    const root = this._doc.documentElement;
    return (
      body?.classList.contains("theme-dark") ||
      root?.classList.contains("theme-dark") ||
      root?.getAttribute("data-pf-theme") === "dark" ||
      false
    );
  }

  private _createGradient(
    id: string,
    c1: string,
    c2: string
  ): SVGLinearGradientElement {
    const grad = this._sv("linearGradient", {
      id,
      x1: "0%",
      y1: "0%",
      x2: "100%",
      y2: "100%",
    });
    this._sv("stop", { offset: "0%", "stop-color": c1 }, grad);
    this._sv("stop", { offset: "100%", "stop-color": c2 }, grad);
    return grad;
  }

  private _effectiveTasks(): ActivityTaskEntry[] {
    const base = this._state.tasks ?? this._opts.getTasks?.() ?? [];
    if (this._fetchRunningCount > 0) {
      const doneCount = this._fetchQueue.filter(
        (i) => i.stage === "done" || i.stage === "failed"
      ).length;
      const total = this._fetchQueue.length || this._fetchRunningCount;
      const zh = this._isZh();
      return [
        ...base,
        {
          kind: "index",
          label: zh ? "正在抓取文献" : "Fetching papers",
          phase: zh ? "Chrome 抓取" : "Chrome fetch",
          current: doneCount,
          total,
        },
      ];
    }
    return base;
  }

  private _effectivePaperCount(): number | null {
    if (typeof this._state.paperCount !== "undefined") {
      return this._state.paperCount;
    }
    return this._opts.getPaperCount?.() ?? null;
  }

  private _effectiveHasAttention(): boolean {
    const queueNeedsLogin = this._fetchQueue.some(
      (q) => q.stage === "needs_login"
    );
    return Boolean(
      queueNeedsLogin ||
      this._state.hasAttention ||
      this._opts.hasAttention?.() ||
      false
    );
  }

  private _effectiveHasError(): boolean {
    const queueFailed = this._fetchQueue.some((q) => q.stage === "failed");
    return Boolean(
      queueFailed || this._state.hasError || this._opts.hasError?.() || false
    );
  }

  private _effectiveIsPdfView(): boolean {
    const mode = this._effectiveContextMode();
    if (mode !== null) return mode === "pdf";
    if (typeof this._state.isPdfViewActive === "boolean") {
      return this._state.isPdfViewActive;
    }
    return this._opts.isPdfViewActive?.() ?? false;
  }

  private _effectiveContextMode(): OrbContextMode | null {
    if (this._state.contextMode) return this._state.contextMode;
    return this._opts.getContextMode?.() ?? null;
  }

  getContextMode(): OrbContextMode {
    return (
      this._effectiveContextMode() ??
      (this._effectiveIsPdfView() ? "pdf" : "writing")
    );
  }

  private _resolveInboxCollectionName(): string {
    const configured = this._opts.getInboxCollectionName?.()?.trim();
    return configured || "pf-inbox";
  }

  getElement(): HTMLElement {
    return this._rootEl;
  }

  isOpen(): boolean {
    return this._isOpen;
  }

  isMorphSearchOpen(): boolean {
    return this._isMorphSearch;
  }

  toggleMorphSearch(): void {
    if (this._isMorphSearch) this.closeMorphSearch();
    else this.openMorphSearch();
  }

  private _capturePreviousFocus(): void {
    const active = this._doc.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== this._doc.body &&
      !this._rootEl.contains(active)
    ) {
      this._previouslyFocusedEl = active;
    }
  }

  private _restorePreviousFocus(): void {
    const prev = this._previouslyFocusedEl;
    this._previouslyFocusedEl = null;
    if (prev && prev.isConnected && typeof prev.focus === "function") {
      try {
        prev.focus({ preventScroll: true });
      } catch {
        prev.focus();
      }
    }
  }

  openMorphSearch(initialQuery?: string): void {
    if (this._destroyed) return;
    this._capturePreviousFocus();
    if (this._morphCloseTimer) {
      clearTimeout(this._morphCloseTimer);
      this._morphCloseTimer = null;
    }
    // Dismiss fan-out menu & any open popover immediately so morph takes the slot cleanly
    this._isOpen = false;
    this._isPeeking = false;
    this._activePopover = null;
    this._opts.layerStack?.unregister(`${this._layerPrefix}:popover`);
    this._opts.layerStack?.unregister(`${this._layerPrefix}:fanout`);
    this._rootEl.classList.remove("has-popover");
    this._fanoutEl.setAttribute("aria-hidden", "true");
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    this._popoverEl.hidden = true;
    this._popoverEl.classList.remove(
      "is-closing",
      "pf-orb-capsule-popover",
      "pf-orb-trans-popover",
      "pf-orb-toolbox-popover"
    );
    this._popoverEl.removeAttribute("data-popover");
    this._popoverEl.textContent = "";

    this._ensureMorphDom();
    this._isMorphSearch = true;
    this._opts.layerStack?.register(`${this._layerPrefix}:morph`, () => {
      this.closeMorphSearch({ restoreFocus: true });
    });
    this._attachMorphCaptureKeyDown();
    this._morphSelectedIdx = 0;
    this._rootEl.classList.add("is-morph-search");
    this._rootEl.classList.remove("is-morph-closing");
    if (this._morphWrapEl) this._morphWrapEl.hidden = false;
    this._syncMorphEngineUi();
    this._syncPeekVisibility();
    this.update();

    if (this._morphInputEl) {
      if (typeof initialQuery === "string") {
        this._morphInputEl.value = initialQuery;
      }
      this._morphWrapEl
        ?.querySelector(".pf-orb-morph-clear")
        ?.classList.toggle("pf-is-hidden", !this._morphInputEl.value);
      this._morphInputEl.focus();
      if (this._morphInputEl.value) this._morphInputEl.select?.();
      void this._runMorphSearch(this._morphInputEl.value.trim());
    }
  }

  closeMorphSearch(opts?: { restoreFocus?: boolean }): void {
    if (this._destroyed) return;
    const wasOpen = this._isMorphSearch;
    this._isMorphSearch = false;
    this._opts.layerStack?.unregister(`${this._layerPrefix}:morph`);
    this._detachMorphCaptureKeyDown();
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = null;
    }
    this._morphReqSeq += 1;
    if (this._morphCloseTimer) {
      clearTimeout(this._morphCloseTimer);
      this._morphCloseTimer = null;
    }
    if (opts?.restoreFocus) {
      this._restorePreviousFocus();
    } else if (wasOpen) {
      this._previouslyFocusedEl = null;
    }
    const finalize = () => {
      this._morphCloseTimer = null;
      if (this._destroyed || this._isMorphSearch) return;
      this._rootEl.classList.remove("is-morph-search", "is-morph-closing");
      if (this._morphWrapEl) this._morphWrapEl.hidden = true;
      this._syncPeekVisibility();
    };
    const reduceMotion =
      this._doc.body?.classList.contains("pf-reduce-motion") ||
      this._doc.documentElement?.classList.contains("pf-reduce-motion");
    if (!wasOpen || reduceMotion || !this._morphWrapEl) {
      finalize();
      return;
    }
    this._rootEl.classList.add("is-morph-closing");
    this._morphCloseTimer = setTimeout(finalize, 75);
  }

  getActivePopover(): OrbPopoverId | null {
    return this._activePopover;
  }

  triggerCompleteRipple(): void {
    if (this._destroyed) return;
    if (this._rippleTimer) {
      clearTimeout(this._rippleTimer);
      this._rippleTimer = null;
    }
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    this._rootEl.classList.remove("is-complete-ripple");
    // Force reflow restart only when supported cleanly
    void this._rootEl.getAttribute("data-pf-testid");
    this._rootEl.classList.add("is-complete-ripple");
    this._rippleTimer = setTimeout(() => {
      this._rippleTimer = null;
      this._rootEl.classList.remove("is-complete-ripple");
    }, 600);
  }

  update(patch?: Partial<FloatingOrbState>): void {
    if (this._destroyed) return;
    if (patch) {
      this._state = { ...this._state, ...patch };
    }
    if (this._opts.getContextMode && patch?.contextMode === undefined) {
      delete this._state.contextMode;
      delete this._state.isPdfViewActive;
    }

    const tasks = this._effectiveTasks();
    const { activeCount, pct, hasProgress, primary } =
      summarizeActiveProgress(tasks);
    const hasError = this._effectiveHasError();
    const hasAttention = this._effectiveHasAttention();
    const zh = this._isZh();

    // Completion transition detection: active (<100) -> idle or 100%
    if (
      (this._hadActiveTasks && activeCount === 0) ||
      (this._hadActiveTasks && hasProgress && pct >= 100 && this._lastPct < 100)
    ) {
      this.triggerCompleteRipple();
    }
    this._hadActiveTasks = activeCount > 0 && !(hasProgress && pct >= 100);
    this._lastPct = pct;

    // Status tone
    let tone: OrbStatusTone = "ready";
    if (hasError) tone = "error";
    else if (hasAttention) tone = "warning";
    else if (activeCount > 0) tone = "active";

    // SVG Precision Halo Ring geometry (dirty-checked to avoid redundant SVG DOM writes)
    const isDark = this._isDarkTheme();
    const geom = computeOrbHaloGeometry(
      activeCount > 0 && hasProgress ? pct : 0
    );
    const haloSig = `${tone}|${activeCount > 0}|${!hasProgress}|${isDark}|${geom.clampedPct}|${this._isOpen}`;
    if (haloSig !== this._lastHaloSig) {
      this._lastHaloSig = haloSig;
      this._rootEl.setAttribute("data-tone", tone);
      this._statusDotEl.setAttribute("data-tone", tone);
      this._rootEl.classList.toggle("is-busy", activeCount > 0);
      this._rootEl.classList.toggle(
        "is-indeterminate",
        activeCount > 0 && !hasProgress
      );
      this._arcEl.setAttribute(
        "stroke",
        isDark ? `url(#${this._gradIdDark})` : `url(#${this._gradIdLight})`
      );
      this._arcEl.setAttribute("stroke-dasharray", String(geom.dashArray));
      this._arcEl.setAttribute("stroke-dashoffset", String(geom.dashOffset));
      this._tipEl.setAttribute("cx", String(geom.tipX));
      this._tipEl.setAttribute("cy", String(geom.tipY));
      this._tipEl.classList.toggle("is-visible", geom.showTip);
    }

    // Orb center icon vs tabular percentage vs × when open
    if (this._isOpen) {
      this._rootEl.classList.add("is-open");
      if (this._lastOrbIconKey !== "x") {
        setPfIcon(this._iconSlotEl, "x", 15);
        this._lastOrbIconKey = "x";
      }
      if (this._pctLabelEl.textContent !== "") {
        this._pctLabelEl.textContent = "";
      }
      this._pctLabelEl.classList.remove("is-visible");
    } else if (activeCount > 0 && hasProgress) {
      this._rootEl.classList.remove("is-open");
      const nextPct = `${geom.clampedPct}%`;
      if (this._pctLabelEl.textContent !== nextPct) {
        this._pctLabelEl.textContent = nextPct;
      }
      this._pctLabelEl.classList.add("is-visible");
    } else {
      this._rootEl.classList.remove("is-open");
      if (this._lastOrbIconKey !== "sparkles") {
        setPfIcon(this._iconSlotEl, "sparkles", 15);
        this._lastOrbIconKey = "sparkles";
      }
      if (this._pctLabelEl.textContent !== "") {
        this._pctLabelEl.textContent = "";
      }
      this._pctLabelEl.classList.remove("is-visible");
    }

    // Hover peek text & aria-label
    const count = this._effectivePaperCount();
    let summary: string;
    if (activeCount > 0 && primary) {
      const counts =
        primary.total && primary.total > 0
          ? ` · ${primary.current ?? 0}/${primary.total}${zh ? " 篇" : ""}`
          : "";
      const pctSuffix = hasProgress ? ` · ${geom.clampedPct}%` : "";
      summary = `${primary.label}${counts}${pctSuffix}`;
    } else if (hasError) {
      summary = zh ? "有任务异常 · 点击查看" : "Task error · Click to inspect";
    } else if (hasAttention) {
      const needsLoginCount = this._fetchQueue.filter(
        (q) => q.stage === "needs_login"
      ).length;
      summary =
        needsLoginCount > 0
          ? zh
            ? `${needsLoginCount} 篇需登录`
            : `${needsLoginCount} need sign-in`
          : zh
            ? "有待处理项"
            : "Needs attention";
    } else if (count !== null && count >= 0) {
      summary = zh
        ? `${tr("orb_status_ready", "就绪")} · ${count} 篇文献`
        : `${tr("orb_status_ready", "Ready")} · ${count} papers`;
    } else {
      summary = tr("orb_status_ready", zh ? "就绪" : "Ready");
    }

    this._hoverPeekDotEl.setAttribute("data-tone", tone);
    this._hoverPeekTextEl.textContent = summary;
    this._orbBtnEl.setAttribute(
      "aria-label",
      `${zh ? "PaperForge 行动球" : "PaperForge action orb"}: ${summary}`
    );
    this._orbBtnEl.setAttribute("aria-expanded", String(this._isOpen));

    this._rebuildFanout();
    this._syncPeekVisibility();

    if (this._activePopover === "queue") {
      const sig = this._computeQueuePopoverSignature();
      if (sig !== this._lastPopoverSignature) {
        this._renderQueuePopover();
      }
    } else if (this._activePopover === "translate") {
      const sig = this._computeTranslatePopoverSignature();
      if (sig !== this._lastPopoverSignature) {
        this._renderTranslatePopover();
      }
    } else if (this._activePopover === "reader_appearance") {
      const sig = this._computeReaderAppearancePopoverSignature();
      if (sig !== this._lastPopoverSignature) {
        this._renderReaderAppearancePopover();
      }
    } else if (this._activePopover === "paper_ai") {
      const sig = this._computePaperAiPopoverSignature();
      if (sig !== this._lastPopoverSignature) {
        this._renderPaperAiPopover();
      }
    }
  }

  private _syncPeekVisibility(): void {
    const show =
      this._isPeeking &&
      !this._isOpen &&
      !this._activePopover &&
      !this._isMorphSearch;
    this._hoverPeekEl.classList.toggle("is-peeking", show);
    this._hoverPeekEl.setAttribute("aria-hidden", String(!show));
  }

  toggleMenu(): void {
    if (this._isMorphSearch) {
      this.closeMorphSearch();
      return;
    }
    if (this._isOpen) {
      this.closePopover();
      this.closeMenu();
    } else {
      this.openMenu();
    }
  }

  openMenu(): void {
    if (this._destroyed) return;
    this._capturePreviousFocus();
    this._isOpen = true;
    this._isPeeking = false;
    this._fanoutEl.setAttribute("aria-hidden", "false");
    this._opts.layerStack?.register(`${this._layerPrefix}:fanout`, () => {
      this.closeMenu({ restoreFocus: true });
    });
    this.update();
  }

  closeMenu(opts?: { restoreFocus?: boolean }): void {
    if (this._destroyed) return;
    this._isOpen = false;
    this._opts.layerStack?.unregister(`${this._layerPrefix}:fanout`);
    this._fanoutEl.setAttribute("aria-hidden", "true");
    if (opts?.restoreFocus) {
      this._restorePreviousFocus();
    }
    this.update();
  }

  togglePopover(id: OrbPopoverId): void {
    if (this._destroyed) return;
    if (this._activePopover === id && !this._popoverEl.hidden) {
      this.closePopover();
      return;
    }
    this.openPopover(id);
  }

  openTool(
    tool: "fetch" | "queue" | "search",
    opts?: { orgFolderId?: string | null }
  ): void {
    if (this._destroyed) return;
    if (tool === "search") {
      this.openMorphSearch();
      return;
    }
    if (tool === "fetch") {
      if (opts && "orgFolderId" in opts) {
        this._fetchSelectedOrgFolderId = (opts.orgFolderId || "").trim();
        this._fetchExplicitTargetSet = true;
      } else {
        this._fetchSelectedOrgFolderId = (
          this._opts.getActiveOrgFolderId?.() || ""
        ).trim();
        this._fetchExplicitTargetSet = true;
      }
      this.openPopover("fetch");
      return;
    }
    this.openPopover("queue");
  }

  openPopover(id: OrbPopoverId): void {
    if (this._destroyed) return;
    if (id === "search") {
      this.openMorphSearch();
      return;
    }
    this._capturePreviousFocus();
    if (this._isMorphSearch) {
      this._isMorphSearch = false;
      this._opts.layerStack?.unregister(`${this._layerPrefix}:morph`);
      this._rootEl.classList.remove("is-morph-search", "is-morph-closing");
      if (this._morphWrapEl) this._morphWrapEl.hidden = true;
    }
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    this._isOpen = true;
    this._isPeeking = false;
    this._activePopover = id;
    this._opts.layerStack?.register(`${this._layerPrefix}:fanout`, () => {
      this.closeMenu({ restoreFocus: true });
    });
    this._opts.layerStack?.register(`${this._layerPrefix}:popover`, () => {
      this.closePopover({ restoreFocus: true });
    });
    this._lastPopoverSignature = "";
    this._fanoutEl.setAttribute("aria-hidden", "false");
    this._popoverEl.hidden = false;
    this._popoverEl.classList.remove("is-closing");
    this._popoverEl.setAttribute("data-popover", id);

    const isCapsule =
      id === "translate" ||
      id === "library_ops" ||
      id === "reader_appearance" ||
      id === "paper_ai";
    const isToolbox =
      id === "library_ops" ||
      id === "reader_appearance" ||
      id === "paper_ai" ||
      id === "insert_cite";
    this._popoverEl.classList.toggle("pf-orb-capsule-popover", isCapsule);
    this._popoverEl.classList.toggle(
      "pf-orb-trans-popover",
      id === "translate"
    );
    this._popoverEl.classList.toggle(
      "pf-orb-toolbox-popover",
      isToolbox && !isCapsule
    );
    this._popoverEl.classList.toggle("pf-orb-queue-popover", id === "queue");
    this._rootEl.classList.add("has-popover");
    if (id === "translate") {
      this._transHighlightAction = false;
      this._transPendingMode = null;
    }
    this._syncPeekVisibility();
    this.update();

    // Anchor 34px capsule directly on the clicked tool circle's vertical axis
    if (isCapsule) {
      const idx = this._fanoutButtons.findIndex((b) => b.id === id);
      const bottomPx = 52 + Math.max(0, idx) * 42;
      this._popoverEl.style.setProperty("--pf-orb-cap-bottom", `${bottomPx}px`);
    } else {
      this._popoverEl.style.removeProperty("--pf-orb-cap-bottom");
    }

    if (id === "fetch") {
      if (this._fetchExplicitTargetSet) {
        this._fetchExplicitTargetSet = false;
      } else {
        this._fetchSelectedOrgFolderId = (
          this._opts.getActiveOrgFolderId?.() || ""
        ).trim();
      }
      this._renderFetchPopover();
      void this._loadFetchMetadata();
      this._fetchInputEl?.focus();
    } else if (id === "queue") {
      this._opts.onQueuePopoverOpen?.();
    } else if (id === "translate") {
      const snap = this._opts.getTranslationBridge?.() ?? null;
      if (snap && (!snap.hasApiKey || snap.status === "none")) {
        void snap.refreshStatus?.();
      }
    } else if (id === "library_ops") {
      this._renderLibraryOpsPopover();
    } else if (id === "insert_cite") {
      this._renderInsertCitePopover();
      this._citeInputEl?.focus();
    }
  }

  closePopover(opts?: { restoreFocus?: boolean }): void {
    if (this._destroyed) return;
    const hadPopover = this._activePopover !== null;
    this._activePopover = null;
    this._opts.layerStack?.unregister(`${this._layerPrefix}:popover`);
    this._lastPopoverSignature = "";
    this._transHighlightAction = false;
    this._transPendingMode = null;
    this._rootEl.classList.remove("has-popover");
    this._fetchInputEl = null;
    this._fetchProjectSelectEl = null;
    this._fetchBatchBarEl = null;
    this._fetchQueueEl = null;
    this._fetchChromeMetaEl = null;
    this._citeInputEl = null;
    this._citeResultsEl = null;
    this._syncFanoutState();
    this._syncPeekVisibility();
    if (opts?.restoreFocus && !this._isOpen) {
      this._restorePreviousFocus();
    }

    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }

    const finalize = () => {
      this._closeTimer = null;
      if (this._destroyed || this._activePopover !== null) return;
      this._popoverEl.hidden = true;
      this._popoverEl.classList.remove(
        "is-closing",
        "pf-orb-capsule-popover",
        "pf-orb-trans-popover",
        "pf-orb-toolbox-popover",
        "pf-orb-queue-popover"
      );
      this._popoverEl.removeAttribute("data-popover");
      this._popoverEl.style.removeProperty("--pf-orb-cap-bottom");
      this._popoverEl.textContent = "";
    };

    const reduceMotion =
      this._doc.body?.classList.contains("pf-reduce-motion") ||
      this._doc.documentElement?.classList.contains("pf-reduce-motion");
    if (!hadPopover || reduceMotion) {
      finalize();
      return;
    }

    this._popoverEl.classList.add("is-closing");
    this._closeTimer = setTimeout(finalize, 185);
  }

  private _syncFanoutState(): void {
    const maxIdx = String(Math.max(0, this._fanoutButtons.length - 1));
    const trans = this._opts.getTranslationBridge?.() ?? null;
    if (
      this._fanoutEl.style.getPropertyValue("--pf-orb-stagger-max") !== maxIdx
    ) {
      this._fanoutEl.style.setProperty("--pf-orb-stagger-max", maxIdx);
    }
    for (const entry of this._fanoutButtons) {
      if (entry.btn.style.getPropertyValue("--pf-orb-stagger-max") !== maxIdx) {
        entry.btn.style.setProperty("--pf-orb-stagger-max", maxIdx);
      }
      entry.btn.classList.toggle("is-active", this._activePopover === entry.id);
      if (entry.id === "translate") {
        const st = trans?.status;
        entry.btn.classList.toggle("has-ready-dot", st === "done");
        entry.btn.classList.toggle(
          "is-translating",
          st === "queued" || st === "translating"
        );
      }
    }
  }

  private _rebuildFanout(): void {
    const zh = this._isZh();
    const ctxMode = this._effectiveContextMode();
    const showTranslate = this._effectiveIsPdfView();
    const searchTool = {
      id: "search" as const,
      icon: "search" as PfIconName,
      label: tr("orb_tool_search", zh ? "检索" : "Search"),
      hint: "Alt+K",
      onClick: () => {
        this.openMorphSearch();
      },
    };
    const fetchTool = {
      id: "fetch" as const,
      icon: "arrow-up-right" as PfIconName,
      label: tr("orb_tool_fetch", zh ? "抓文献" : "Fetch"),
      onClick: () => this.togglePopover("fetch"),
    };
    const queueTool = {
      id: "queue" as const,
      icon: "refresh-cw" as PfIconName,
      label: tr("orb_tool_queue", zh ? "同步队列" : "Queue"),
      onClick: () => this.togglePopover("queue"),
    };
    const translateTool = {
      id: "translate" as const,
      icon: "layers" as PfIconName,
      label: tr("orb_tool_translate", zh ? "翻译" : "Translate"),
      onClick: () => this.togglePopover("translate"),
    };

    const tools: Array<{
      id: OrbToolId;
      icon: PfIconName;
      label: string;
      hint?: string;
      onClick: () => void;
    }> = [];

    if (ctxMode === null) {
      // Legacy fallback for callers without getContextMode()
      tools.push(searchTool, fetchTool, queueTool);
      if (showTranslate) tools.push(translateTool);
    } else {
      // Fixed universal base (bottom 2 slots for muscle memory)
      tools.push(searchTool, queueTool);
      if (ctxMode === "library") {
        tools.push(fetchTool, {
          id: "library_ops",
          icon: "sliders",
          label: zh ? "库维护" : "Library Ops",
          onClick: () => this.togglePopover("library_ops"),
        });
      } else if (ctxMode === "pdf") {
        tools.push(
          translateTool,
          {
            id: "reader_appearance",
            icon: "eye",
            label: zh ? "纸面与阅读" : "Appearance",
            onClick: () => this.togglePopover("reader_appearance"),
          },
          {
            id: "paper_ai",
            icon: "sparkles",
            label: zh ? "本篇 AI" : "Paper AI",
            onClick: () => this.togglePopover("paper_ai"),
          }
        );
      } else if (ctxMode === "paper_note") {
        tools.push(
          {
            id: "open_pdf",
            icon: "book-open",
            label: zh ? "打开原文 PDF" : "Open PDF",
            onClick: () => {
              const bridge = this._opts.getToolboxBridge?.();
              const paper = bridge?.getActivePaper?.();
              this.closePopover();
              this.closeMenu();
              if (paper && bridge?.openPaperPdf) {
                void bridge.openPaperPdf(paper);
              }
            },
          },
          {
            id: "paper_ai",
            icon: "sparkles",
            label: zh ? "引用与 AI" : "Cite & AI",
            onClick: () => this.togglePopover("paper_ai"),
          }
        );
      } else {
        // "writing" / default
        tools.push(fetchTool, {
          id: "insert_cite",
          icon: "quote",
          label: zh ? "插入引用" : "Insert Cite",
          onClick: () => this.togglePopover("insert_cite"),
        });
      }
    }

    if (
      this._activePopover &&
      !tools.some((tool) => tool.id === this._activePopover)
    ) {
      this.closePopover();
    }

    const signature = `${zh ? "zh" : "en"}|${ctxMode ?? "legacy"}|${showTranslate ? "1" : "0"}|${tools
      .map((tool) => `${tool.id}:${tool.label}:${tool.hint ?? ""}`)
      .join("|")}`;

    if (
      signature === this._fanoutSignature &&
      this._fanoutButtons.length === tools.length &&
      this._fanoutEl.childElementCount === tools.length
    ) {
      this._syncFanoutState();
      return;
    }

    this._fanoutSignature = signature;
    this._fanoutButtons = [];
    this._fanoutEl.textContent = "";
    const maxIdx = String(Math.max(0, tools.length - 1));
    this._fanoutEl.style.setProperty("--pf-orb-stagger-max", maxIdx);

    tools.forEach((tool, idx) => {
      const btn = this._el(
        this._fanoutEl,
        "button",
        `pf-orb-tool-btn${this._activePopover === tool.id ? " is-active" : ""}`,
        undefined,
        `floating-orb-tool-${tool.id}`
      );
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      btn.setAttribute("aria-label", tool.label);
      btn.style.setProperty("--pf-orb-stagger-idx", String(idx));
      btn.style.setProperty("--pf-orb-stagger-max", maxIdx);
      this._el(
        btn,
        "span",
        "pf-orb-tool-tip",
        tool.hint ? `${tool.label} ${tool.hint}` : tool.label
      );
      const circle = this._el(btn, "span", "pf-orb-tool-circle");
      setPfIcon(circle, tool.icon, 14);
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        tool.onClick();
      });
      this._fanoutButtons.push({ id: tool.id, btn });
    });
  }

  private _stopWebvpnLoginWatch(): void {
    if (this._webvpnPollTimer) {
      clearInterval(this._webvpnPollTimer);
      this._webvpnPollTimer = null;
    }
    if (this._webvpnFocusHandler && typeof window !== "undefined") {
      window.removeEventListener("focus", this._webvpnFocusHandler);
      this._webvpnFocusHandler = null;
    }
    this._webvpnPollDeadline = 0;
  }

  private _ensureFetchStatusEventBridge(): void {
    if (this._fetchStatusEventHandler || typeof window === "undefined") return;
    const handler = () => {
      if (this._destroyed) return;
      this._fetchMetaLoadedAt = 0;
      void this._loadFetchMetadata(true);
    };
    this._fetchStatusEventHandler = handler;
    window.addEventListener("paperforge:fetch-status-changed", handler);
  }

  private _startWebvpnLoginWatch(): void {
    this._stopWebvpnLoginWatch();
    this._webvpnLoginWaiting = true;
    this._webvpnPollDeadline = Date.now() + 180_000;
    this._syncFetchMetaDom();
    const tick = () => {
      if (this._destroyed || Date.now() > this._webvpnPollDeadline) {
        this._webvpnLoginWaiting = false;
        this._stopWebvpnLoginWatch();
        this._syncFetchMetaDom();
        return;
      }
      void this._loadFetchMetadata(true);
    };
    this._webvpnPollTimer = setInterval(tick, 3000);
    if (typeof window !== "undefined") {
      const onFocus = () => tick();
      this._webvpnFocusHandler = onFocus;
      window.addEventListener("focus", onFocus);
    }
  }

  private async _loadFetchMetadata(force = false): Promise<void> {
    this._ensureFetchStatusEventBridge();
    if (this._fetchMetaInFlight) return;
    const client = this._opts.getClient?.();
    const clientAny = client as
      | (PaperForgeClient & {
          nativeFetchDiagnostics?: () => Promise<Record<
            string,
            unknown
          > | null>;
          orgTree?: () => Promise<{
            folders: Array<{
              id: string;
              name: string;
              parent_id: string | null;
            }>;
          } | null>;
        })
      | null
      | undefined;

    this._fetchMetaInFlight = true;
    try {
      const orgTreePromise =
        typeof this._opts.getOrgTree === "function"
          ? this._opts.getOrgTree().catch(() => null)
          : typeof clientAny?.orgTree === "function"
            ? clientAny.orgTree().catch(() => null)
            : Promise.resolve(null);

      const cacheFresh =
        !force &&
        this._fetchMetaLoadedAt > 0 &&
        Date.now() - this._fetchMetaLoadedAt < 30_000;
      if (cacheFresh) {
        const tree = await orgTreePromise;
        if (this._destroyed) return;
        if (tree && Array.isArray(tree.folders)) {
          this._fetchOrgFolders = tree.folders;
        }
        this._syncFetchMetaDom();
        return;
      }

      if (!client) {
        this._fetchAvailable = false;
        this._chromeSessionReady = false;
        const tree = await orgTreePromise;
        if (this._destroyed) return;
        if (tree && Array.isArray(tree.folders)) {
          this._fetchOrgFolders = tree.folders;
        }
        this._syncFetchMetaDom();
        return;
      }

      const [status, diag, tree] = await Promise.all([
        typeof client.nativeFetchStatus === "function"
          ? client.nativeFetchStatus()
          : Promise.resolve(null),
        typeof clientAny?.nativeFetchDiagnostics === "function"
          ? clientAny.nativeFetchDiagnostics().catch(() => null)
          : Promise.resolve(null),
        orgTreePromise,
      ]);
      if (this._destroyed) return;

      const stRec =
        status && typeof status === "object"
          ? (status as Record<string, unknown>)
          : null;
      const diagRec =
        diag && typeof diag === "object"
          ? (diag as unknown as Record<string, unknown>)
          : null;
      const diagDetails =
        diagRec &&
        typeof diagRec.details === "object" &&
        diagRec.details !== null
          ? (diagRec.details as Record<string, unknown>)
          : null;

      if (stRec || diagRec) {
        this._fetchAvailable =
          typeof diagRec?.available === "boolean"
            ? diagRec.available
            : stRec?.available === true;
        this._chromeSessionReady =
          typeof diagRec?.chrome_ready === "boolean"
            ? diagRec.chrome_ready
            : stRec?.chrome_session_ready === true;
        const webvpnBase = String(
          diagRec?.webvpn_base ?? stRec?.webvpn_base ?? ""
        ).trim();
        this._webvpnBase = webvpnBase;
        const webvpnState = String(
          diagRec?.webvpn_state ??
            diagDetails?.webvpn_state ??
            stRec?.webvpn_state ??
            ""
        )
          .trim()
          .toLowerCase();
        const isUnconfigured =
          webvpnState === "unconfigured" ||
          webvpnState === "none" ||
          webvpnState === "disabled";
        const isMissing = webvpnState === "missing";
        const isValidNow =
          diagRec?.webvpn_valid === true || stRec?.webvpn_valid === true;
        this._webvpnValid = isValidNow;
        if (isValidNow) this._webvpnLoginError = null;
        this._webvpnExpired =
          !isValidNow &&
          !isUnconfigured &&
          !isMissing &&
          (stRec?.webvpn_expired === true ||
            diagRec?.webvpn_expired === true ||
            webvpnState === "expired");
        this._webvpnNeedsLogin =
          !isValidNow &&
          !isUnconfigured &&
          (this._webvpnExpired || isMissing || webvpnBase.length > 0);
        this._fetchMetaLoadedAt = Date.now();
        if (isValidNow && this._webvpnLoginWaiting) {
          this._webvpnLoginWaiting = false;
          this._stopWebvpnLoginWatch();
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("paperforge:fetch-status-changed")
            );
          }
        }
      } else {
        this._fetchAvailable = false;
        this._chromeSessionReady = false;
        this._webvpnValid = false;
        this._webvpnExpired = false;
        this._webvpnNeedsLogin = false;
      }

      if (tree && Array.isArray(tree.folders)) {
        this._fetchOrgFolders = tree.folders;
      }
      this._syncFetchMetaDom();
    } finally {
      this._fetchMetaInFlight = false;
    }
  }

  private _syncFetchMetaDom(): void {
    const zh = this._isZh();
    if (this._fetchChromeMetaEl) {
      this._fetchChromeMetaEl.textContent = "";
      if (this._webvpnLoginWaiting) {
        const badge = this._el(
          this._fetchChromeMetaEl,
          "span",
          "pf-orb-webvpn-badge is-warning",
          undefined,
          "floating-orb-webvpn-waiting"
        );
        this._el(badge, "span", "pf-orb-chrome-dot").setAttribute(
          "data-tone",
          "idle"
        );
        this._el(
          badge,
          "span",
          "",
          zh ? "等待 Chrome 登录…" : "Waiting for Chrome sign-in…"
        );
      } else if (this._webvpnExpired || this._webvpnNeedsLogin) {
        const expired = this._webvpnExpired;
        const errTxt = this._webvpnLoginError;
        const badge = this._el(
          this._fetchChromeMetaEl,
          "span",
          `pf-orb-webvpn-badge ${errTxt ? "is-error" : expired ? "is-warning" : "is-idle"}`,
          undefined,
          expired
            ? "floating-orb-webvpn-expired"
            : "floating-orb-webvpn-missing"
        );
        this._el(badge, "span", "pf-orb-chrome-dot").setAttribute(
          "data-tone",
          errTxt ? "error" : expired ? "warning" : "idle"
        );
        const msgEl = this._el(
          badge,
          "span",
          errTxt ? "pf-orb-webvpn-error" : "",
          errTxt ||
            (expired
              ? zh
                ? "WebVPN 已过期"
                : "WebVPN expired"
              : zh
                ? "WebVPN 未登录"
                : "WebVPN sign-in"),
          errTxt ? "floating-orb-webvpn-error" : undefined
        );
        if (errTxt) msgEl.title = errTxt;
        const loginBtn = this._el(
          badge,
          "button",
          "pf-orb-inline-link pf-orb-webvpn-login-btn",
          zh ? "一键登录" : "Sign in",
          "floating-orb-webvpn-login"
        );
        loginBtn.type = "button";
        loginBtn.title = this._webvpnBase
          ? zh
            ? `打开 WebVPN 登录 (${this._webvpnBase})`
            : `Sign in to WebVPN (${this._webvpnBase})`
          : zh
            ? "打开 WebVPN 登录"
            : "Sign in to WebVPN";
        loginBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const c = this._opts.getClient?.() as
            | (PaperForgeClient & {
                nativeFetchLogin?: (
                  kind?: "webvpn" | "publisher"
                ) => Promise<{ launched?: boolean; error?: string } | null>;
              })
            | null
            | undefined;
          if (typeof c?.nativeFetchLogin === "function") {
            const fail = (msg?: string) => {
              if (this._destroyed) return;
              this._webvpnLoginWaiting = false;
              this._stopWebvpnLoginWatch();
              this._webvpnLoginError =
                (msg || "").trim() ||
                (zh
                  ? "无法启动 WebVPN 登录窗口"
                  : "Failed to launch WebVPN sign-in");
              this._syncFetchMetaDom();
            };
            this._webvpnLoginError = null;
            this._startWebvpnLoginWatch();
            void c
              .nativeFetchLogin("webvpn")
              .then((res) => {
                if (!res?.launched) fail(res?.error);
              })
              .catch((e) =>
                fail(e instanceof Error ? e.message : String(e || ""))
              );
          } else if (this._opts.onOpenChrome) {
            this._opts.onOpenChrome();
          } else {
            this._opts.onOpenSettings?.("fetch");
          }
        });
      } else {
        const [tone, lz, le] =
          this._fetchAvailable === false
            ? ["warning", "抓取组件未安装", "Fetch not installed"]
            : this._webvpnValid
              ? ["ready", "WebVPN 有效", "WebVPN active"]
              : this._chromeSessionReady
                ? ["ready", "Chrome 会话就绪", "Chrome ready"]
                : this._chromeSessionReady === false
                  ? ["warning", "Chrome 需登录", "Chrome sign-in"]
                  : ["idle", "检测 Chrome…", "Checking Chrome…"];
        this._el(
          this._fetchChromeMetaEl,
          "span",
          "pf-orb-chrome-dot"
        ).setAttribute("data-tone", tone);
        this._el(this._fetchChromeMetaEl, "span", "", zh ? lz : le);
      }
    }

    const sel = this._fetchProjectSelectEl;
    if (sel) {
      const desired = this._fetchSelectedOrgFolderId;
      sel.textContent = "";
      const inboxOpt = this._el(
        sel,
        "option",
        "",
        zh ? "暂存收件箱（Inbox）" : "Save to Inbox (Unassigned)"
      );
      inboxOpt.value = "";

      const folders = this._fetchOrgFolders;
      const validIds = new Set(folders.map((f) => f.id));
      const byParent = new Map<
        string | null,
        Array<{ id: string; name: string; parent_id: string | null }>
      >();
      for (const f of folders) {
        const pid =
          f.parent_id && validIds.has(f.parent_id) ? f.parent_id : null;
        if (!byParent.has(pid)) byParent.set(pid, []);
        byParent.get(pid)!.push(f);
      }
      const visited = new Set<string>();
      const appendNodes = (parentId: string | null, depth: number) => {
        for (const f of byParent.get(parentId) ?? []) {
          if (visited.has(f.id)) continue;
          visited.add(f.id);
          const prefix = depth > 0 ? `${"  ".repeat(depth)}└ ` : "";
          const opt = this._el(sel, "option", "", `${prefix}${f.name}`);
          opt.value = f.id;
          appendNodes(f.id, depth + 1);
        }
      };
      appendNodes(null, 0);

      if (desired && visited.has(desired)) {
        sel.value = desired;
      } else if (folders.length > 0) {
        sel.value = "";
        this._fetchSelectedOrgFolderId = "";
      } else {
        sel.value = "";
      }
    }
  }

  private _renderFetchPopover(): void {
    const zh = this._isZh();
    this._popoverEl.textContent = "";
    this._popoverEl.setAttribute(
      "data-pf-testid",
      "floating-orb-fetch-popover"
    );

    const card = this._el(
      this._popoverEl,
      "div",
      "pf-orb-drawer pf-orb-fetch-drawer"
    );
    const header = this._el(card, "div", "pf-orb-drawer-header");
    this._el(
      header,
      "span",
      "pf-orb-drawer-title",
      tr("orb_fetch_title", zh ? "抓文献" : "Fetch Papers")
    );
    this._fetchChromeMetaEl = this._el(
      header,
      "span",
      "pf-orb-chrome-status",
      undefined,
      "floating-orb-chrome-status"
    );

    const inputWrap = this._el(card, "div", "pf-orb-fetch-input-row");
    const input = this._el(
      inputWrap,
      "textarea",
      "pf-orb-fetch-input",
      undefined,
      "floating-orb-fetch-input"
    );
    input.rows = 2;
    input.placeholder = tr(
      "orb_fetch_placeholder",
      zh
        ? "粘贴 DOI、PMID、标题、链接或拖入 .bib…"
        : "Paste DOI, PMID, title, URL, or drop .bib…"
    );
    this._fetchInputEl = input;

    const submitBtn = this._el(
      inputWrap,
      "button",
      "pf-orb-fetch-submit",
      tr("orb_fetch_submit", zh ? "抓取" : "Fetch"),
      "floating-orb-fetch-submit"
    );
    submitBtn.type = "button";

    const triggerSubmit = () => {
      const entries = parseFetchInputEntries(input.value);
      if (!entries.length) return;
      input.value = "";
      void this._dispatchFetchEntries(entries);
    };

    submitBtn.addEventListener("click", triggerSubmit);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        triggerSubmit();
      }
    });
    inputWrap.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      inputWrap.classList.add("is-dragover");
    });
    inputWrap.addEventListener("dragleave", () =>
      inputWrap.classList.remove("is-dragover")
    );
    inputWrap.addEventListener("drop", (ev) => {
      ev.preventDefault();
      inputWrap.classList.remove("is-dragover");
      const file = ev.dataTransfer?.files?.[0];
      if (file && typeof file.text === "function") {
        void file.text().then((content) => {
          const entries = parseFetchInputEntries(content);
          if (entries.length) void this._dispatchFetchEntries(entries);
        });
      }
    });

    const colRow = this._el(card, "div", "pf-orb-fetch-col-row");
    this._el(
      colRow,
      "label",
      "pf-orb-fetch-col-label",
      tr("orb_fetch_project_label", zh ? "归入项目" : "Assign to Project")
    );
    const projSelect = this._el(
      colRow,
      "select",
      "pf-orb-fetch-col-select",
      undefined,
      "floating-orb-fetch-project"
    );
    projSelect.addEventListener("change", () => {
      this._fetchSelectedOrgFolderId = projSelect.value;
    });
    this._fetchProjectSelectEl = projSelect;

    const inboxName = this._resolveInboxCollectionName();
    this._el(
      card,
      "div",
      "pf-orb-fetch-hint",
      zh
        ? `默认写回 Zotero「${inboxName}」收件夹（与项目树解耦）`
        : `Writes to Zotero "${inboxName}" inbox (decoupled from project tree)`,
      "floating-orb-fetch-hint"
    );

    this._fetchBatchBarEl = this._el(
      card,
      "div",
      "pf-orb-fetch-batch-bar",
      undefined,
      "floating-orb-fetch-batch-bar"
    );
    this._fetchBatchBarEl.hidden = true;

    this._fetchQueueEl = this._el(
      card,
      "div",
      "pf-orb-fetch-queue",
      undefined,
      "floating-orb-fetch-queue"
    );

    this._syncFetchMetaDom();
    this._renderFetchQueueRows();
  }

  private _renderFetchBatchBar(): void {
    const bar = this._fetchBatchBarEl;
    if (!bar) return;
    const zh = this._isZh();
    bar.textContent = "";

    if (this._fetchRunningCount > 0) {
      bar.hidden = false;
      const total = Math.max(1, this._fetchBatchTotal, this._fetchRunningCount);
      const current = Math.min(this._fetchBatchDone + 1, total);
      this._el(
        bar,
        "span",
        "pf-orb-fetch-batch-count pf-tnum",
        zh ? `正在抓取 ${current} / ${total}` : `Fetching ${current} / ${total}`
      );
      const actions = this._el(bar, "div", "pf-orb-fetch-batch-actions");
      const cancelBtn = this._el(
        actions,
        "button",
        "pf-orb-inline-link pf-orb-fetch-cancel-btn",
        zh ? "停止" : "Stop",
        "floating-orb-fetch-cancel"
      );
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._fetchCancelled = true;
        let cancelledQueued = 0;
        for (const it of this._fetchQueue) {
          if (it.stage === "searching") {
            it.stage = "failed";
            it.statusText = zh ? "已取消" : "Cancelled";
            cancelledQueued += 1;
          }
        }
        if (cancelledQueued > 0) {
          this._fetchRunningCount = Math.max(
            0,
            this._fetchRunningCount - cancelledQueued
          );
        }
        this._renderFetchQueueRows();
        this.update();
      });
      return;
    }

    const failedItems = this._fetchQueue.filter((it) => it.stage === "failed");
    const doneItems = this._fetchQueue.filter((it) => it.stage === "done");
    if (failedItems.length === 0 && doneItems.length === 0) {
      bar.hidden = true;
      return;
    }

    bar.hidden = false;
    this._el(
      bar,
      "span",
      "pf-orb-fetch-batch-count pf-tnum",
      zh
        ? `完成 ${doneItems.length}${failedItems.length > 0 ? ` · 失败 ${failedItems.length}` : ""}`
        : `Done ${doneItems.length}${failedItems.length > 0 ? ` · Failed ${failedItems.length}` : ""}`
    );
    const actions = this._el(bar, "div", "pf-orb-fetch-batch-actions");
    if (failedItems.length > 0) {
      const retryBtn = this._el(
        actions,
        "button",
        "pf-orb-inline-link",
        zh
          ? `重试失败项 (${failedItems.length})`
          : `Retry failed (${failedItems.length})`,
        "floating-orb-fetch-retry-failed"
      );
      retryBtn.type = "button";
      retryBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const queries = failedItems.map((it) => it.query);
        const failedIds = new Set(failedItems.map((it) => it.id));
        this._fetchQueue = this._fetchQueue.filter(
          (it) => !failedIds.has(it.id)
        );
        void this._dispatchFetchEntries(queries);
      });
    }
    if (doneItems.length > 0) {
      const clearBtn = this._el(
        actions,
        "button",
        "pf-orb-inline-link",
        zh ? "清空已完成" : "Clear done",
        "floating-orb-fetch-clear-done"
      );
      clearBtn.type = "button";
      clearBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._fetchQueue = this._fetchQueue.filter((it) => it.stage !== "done");
        this._renderFetchQueueRows();
      });
    }
  }

  private _renderFetchQueueRows(): void {
    this._renderFetchBatchBar();
    const queueEl = this._fetchQueueEl;
    if (!queueEl) return;
    const zh = this._isZh();
    queueEl.textContent = "";

    if (!this._fetchQueue.length) {
      const inboxName = this._resolveInboxCollectionName();
      this._el(
        queueEl,
        "div",
        "pf-orb-empty",
        zh
          ? `输入 DOI / PMID / 标题即可通过 Chrome 抓取至 Zotero「${inboxName}」`
          : `Enter DOI, PMID, or title to fetch via Chrome into Zotero "${inboxName}"`
      );
      return;
    }

    const stageLabels: Record<
      OrbFetchQueueItem["stage"],
      [string, string, string]
    > = {
      searching: ["active", "检索中", "Searching"],
      downloading: ["active", "下载中", "Downloading"],
      done: ["ready", "已写回 Zotero · 已入库", "Saved to Zotero · Indexed"],
      needs_login: ["warning", "需登录", "Sign in required"],
      failed: ["error", "抓取失败", "Failed"],
    };

    for (const item of this._fetchQueue) {
      const [tone, lz, le] = stageLabels[item.stage];
      const row = this._el(queueEl, "div", "pf-orb-fetch-row");
      row.setAttribute("data-stage", item.stage);

      const line1 = this._el(row, "div", "pf-orb-fetch-row-top");
      this._el(line1, "span", "pf-orb-fetch-row-title", item.title).title =
        item.query;
      this._el(line1, "span", "pf-orb-fetch-row-source", item.source);

      const line2 = this._el(row, "div", "pf-orb-fetch-row-meta");
      this._el(line2, "span", "pf-orb-row-dot").setAttribute("data-tone", tone);
      const stageEl = this._el(
        line2,
        "span",
        "pf-orb-fetch-row-stage pf-tnum",
        item.statusText || (zh ? lz : le)
      );
      if (item.localPdfPath) stageEl.title = item.localPdfPath;

      if (
        (item.stage === "needs_login" ||
          (item.stage === "failed" && Boolean(item.manualUrl))) &&
        this._opts.onOpenChrome
      ) {
        const chromeBtn = this._el(
          line2,
          "button",
          "pf-orb-inline-link",
          item.manualUrl
            ? zh
              ? "打开原文"
              : "Open paper"
            : zh
              ? "打开 Chrome"
              : "Open Chrome"
        );
        chromeBtn.type = "button";
        if (item.manualUrl) chromeBtn.title = item.manualUrl;
        chromeBtn.addEventListener("click", () => {
          if (item.manualUrl) {
            this._opts.onOpenChrome?.(item.manualUrl);
          } else {
            this._opts.onOpenChrome?.();
          }
        });
      }
    }
  }

  private async _dispatchFetchEntries(entries: string[]): Promise<void> {
    const zh = this._isZh();
    const inboxCollection = this._resolveInboxCollectionName();
    const rawTargetProject =
      this._fetchProjectSelectEl?.value ?? this._fetchSelectedOrgFolderId ?? "";
    const targetProjectId = rawTargetProject.trim() || null;
    const client = this._opts.getClient?.();

    const items: OrbFetchQueueItem[] = entries.map((q, idx) => ({
      id: `fetch-${Date.now()}-${idx}`,
      query: q,
      title: q,
      source: "Chrome",
      stage: "searching",
      statusText: zh ? "检索中…" : "Searching…",
      zoteroCollection: inboxCollection,
    }));

    this._fetchCancelled = false;
    this._fetchBatchTotal = items.length;
    this._fetchBatchDone = 0;
    this._fetchQueue = [...items, ...this._fetchQueue].slice(0, 20);
    this._fetchRunningCount += items.length;
    this._renderFetchQueueRows();
    this.update();

    const resolvedKeys: string[] = [];
    const succeededItems: Array<{ query: string; res: NativeFetchRunDto }> = [];

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (this._destroyed) break;
      if (this._fetchCancelled) {
        for (let j = i; j < items.length; j += 1) {
          if (items[j].stage === "searching") {
            items[j].stage = "failed";
            items[j].statusText = zh ? "已取消" : "Cancelled";
            this._fetchRunningCount = Math.max(0, this._fetchRunningCount - 1);
          }
        }
        this._renderFetchQueueRows();
        this.update();
        break;
      }

      item.stage = "downloading";
      item.statusText = zh ? "下载中…" : "Downloading…";
      this._renderFetchQueueRows();

      let res: NativeFetchRunDto | null = null;
      if (client && typeof client.nativeFetchRun === "function") {
        res = await client.nativeFetchRun(item.query, {
          zoteroCollection: inboxCollection,
          autoSync: false,
          orgFolderId: targetProjectId || undefined,
        });
      }
      if (this._destroyed) break;

      const classified = classifyFetchOutcome(res);
      item.stage = classified.stage;
      item.source = classified.source;
      item.manualUrl = classified.manualUrl;
      item.localPdfPath = classified.localPdfPath;
      if (classified.title) item.title = classified.title;
      item.statusText = zh ? classified.statusTextZh : classified.statusTextEn;

      this._fetchBatchDone += 1;
      this._fetchRunningCount = Math.max(0, this._fetchRunningCount - 1);
      if (res && classified.stage === "done") {
        const isConn =
          String(res.zotero_status ?? "").toLowerCase() ===
          "attached_connector";
        const fallbackKey = isConn
          ? ""
          : String(res.fetch?.zotero_key ?? res.fetch?.item_key ?? "").trim();
        const key = String(res.resolved_zotero_key ?? fallbackKey).trim();
        if (
          key &&
          !/^item-[0-9a-f-]{8,}$/i.test(key) &&
          !resolvedKeys.includes(key)
        ) {
          resolvedKeys.push(key);
        }
        succeededItems.push({ query: item.query, res });
      }
      this._renderFetchQueueRows();
      this.update();
    }

    if (!this._destroyed && succeededItems.length > 0) {
      if (typeof this._opts.onFetchBatchComplete === "function") {
        await this._opts.onFetchBatchComplete({
          resolvedKeys,
          orgFolderId: targetProjectId,
          queries: succeededItems.map((s) => s.query),
          needsSync: true,
        });
      } else if (typeof this._opts.onFetchComplete === "function") {
        const last = succeededItems[succeededItems.length - 1];
        this._opts.onFetchComplete(last.query, last.res);
      }
    }
  }

  private _computeQueuePopoverSignature(): string {
    const zh = this._isZh();
    const extra = this._opts.getActivityProps?.() ?? {};
    const tasks = this._effectiveTasks();
    const taskSig = tasks
      .map(
        (t) =>
          `${t.kind}:${t.jobId ?? t.key ?? ""}:${t.phase ?? ""}:${t.current ?? ""}:${t.total ?? ""}:${t.label ?? ""}`
      )
      .join(",");
    const feed = Array.isArray(extra.feed) ? extra.feed : [];
    const feedHead = feed[0]
      ? `${feed[0].id}:${feed[0].level}:${feed[0].at}:${feed[0].message}`
      : "";
    return `queue|${zh ? "zh" : "en"}|${this._effectivePaperCount() ?? ""}|${extra.syncErrorMessage ?? ""}|${extra.ocrIncompleteCount ?? 0}|${extra.ocrStatusText ?? ""}|${extra.ocrStatusTone ?? ""}|${extra.ocrPaused ? "1" : "0"}|${extra.embedPaused ? "1" : "0"}|${extra.embedStatusText ?? ""}|${extra.embedStatusTone ?? ""}|${extra.feedFilter ?? ""}|${feed.length}:${feedHead}|${taskSig}`;
  }

  private _computeTranslatePopoverSignature(): string {
    const zh = this._isZh();
    const snap = this._opts.getTranslationBridge?.() ?? null;
    if (!snap) return `translate|${zh ? "zh" : "en"}|none`;
    const pct = Math.max(0, Math.min(100, Math.round(snap.progressPct ?? 0)));
    return `translate|${zh ? "zh" : "en"}|${snap.status}|${snap.mode}|${pct}|${snap.hasApiKey ? "1" : "0"}|${snap.hasTransBin ? "1" : "0"}|${snap.cacheBytes ?? 0}|${snap.pageCount ?? 0}|${snap.stage ?? ""}|${snap.error ?? ""}|${snap.targetLang ?? ""}|${snap.fontPreset ?? ""}|${this._transHighlightAction ? "1" : "0"}|${this._transPendingMode ?? ""}|${snap.missingUnits ?? 0}|${snap.tasksHit ?? 0}|${snap.tasksTotal ?? 0}|${snap.ocrBundleMissing ? "1" : "0"}`;
  }

  private _computeReaderAppearancePopoverSignature(): string {
    const zh = this._isZh();
    const snap =
      this._opts.getToolboxBridge?.()?.getReaderAppearance?.() ?? null;
    if (!snap) return `reader_appearance|${zh ? "zh" : "en"}|none`;
    return `reader_appearance|${zh ? "zh" : "en"}|${snap.theme}|${Math.round((snap.scale ?? 0) * 100)}|${snap.surfaceMode ?? "pdf"}|${snap.reconstructLayout ?? ""}|${snap.reconstructLangMode ?? ""}|${snap.reconstructHasTranslation ? "1" : "0"}`;
  }

  private _computePaperAiPopoverSignature(): string {
    const zh = this._isZh();
    const ctxMode = this.getContextMode();
    const paper = this._opts.getToolboxBridge?.()?.getActivePaper?.() ?? null;
    if (!paper || !paper.key) {
      return `paper_ai|${zh ? "zh" : "en"}|${ctxMode}|none`;
    }
    return `paper_ai|${zh ? "zh" : "en"}|${ctxMode}|${paper.key}|${paper.title ?? ""}|${paper.citekey ?? ""}`;
  }

  private _renderQueuePopover(): void {
    this._lastPopoverSignature = this._computeQueuePopoverSignature();
    const zh = this._isZh();
    this._popoverEl.textContent = "";
    this._popoverEl.setAttribute(
      "data-pf-testid",
      "floating-orb-queue-popover"
    );

    const wrap = this._doc.createElement("div");
    wrap.className = "pf-orb-drawer pf-orb-queue-drawer";
    this._popoverEl.appendChild(wrap);

    const extra = this._opts.getActivityProps?.() ?? {};
    renderActivityPopover(wrap, {
      isZh: zh,
      paperCount: this._effectivePaperCount(),
      tasks: this._effectiveTasks(),
      syncErrorMessage: extra.syncErrorMessage ?? null,
      ocrIncompleteCount: extra.ocrIncompleteCount ?? 0,
      embedPaused: extra.embedPaused ?? false,
      feed: extra.feed ?? [],
      onPauseAll: extra.onPauseAll ?? (() => this._opts.onPauseAll?.()),
      onPauseEmbed: extra.onPauseEmbed ?? (() => {}),
      onResumeEmbed:
        extra.onResumeEmbed ?? (() => this._opts.onResumeEmbed?.()),
      onPauseOcr:
        extra.onPauseOcr ?? ((jobId) => this._opts.onPauseOcr?.(jobId)),
      onRepairOcr: extra.onRepairOcr ?? (() => this._opts.onRepairOcr?.()),
      onSyncNow: extra.onSyncNow ?? (() => this._opts.onSyncNow?.()),
      onClearFeed: extra.onClearFeed ?? (() => {}),
      onOpenCompanion:
        extra.onOpenCompanion ?? (() => this._opts.onOpenCompanion?.()),
      onOpenHub: extra.onOpenHub ?? (() => this._opts.onOpenHub?.()),
      onOpenSettings:
        extra.onOpenSettings ?? ((mod) => this._opts.onOpenSettings?.(mod)),
      ...extra,
      compact: true,
    });
  }

  /**
   * Handle Morph Search keyboard shortcuts from either Obsidian's keymap Scope
   * (highest priority, pre-empts global `Ctrl+Enter` / `Alt+Enter` hotkeys) or
   * the document capture-phase fallback. Returns true when the event was claimed.
   */
  handleMorphKey(ev: KeyboardEvent): boolean {
    if (this._handledMorphKeyEvents.has(ev)) return true;
    if (!this._isMorphSearch || this._destroyed) return false;
    if (ev.isComposing || ev.keyCode === 229) return false;
    const target = ev.target as Node | null;
    const inMorph =
      this._doc.activeElement === this._morphInputEl ||
      (target !== null && Boolean(this._morphWrapEl?.contains(target)));
    if (!inMorph) return false;

    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      if (!this._morphItems.length) return false;
      this._handledMorphKeyEvents.add(ev);
      ev.preventDefault();
      ev.stopImmediatePropagation?.();
      const dir = ev.key === "ArrowDown" ? 1 : -1;
      this._morphSelectedIdx =
        (this._morphSelectedIdx + dir + this._morphItems.length) %
        this._morphItems.length;
      this._syncMorphSelection();
      return true;
    }
    if (ev.key === "Enter") {
      if (!this._morphItems.length) return false;
      this._handledMorphKeyEvents.add(ev);
      ev.preventDefault();
      ev.stopImmediatePropagation?.();
      const item =
        this._morphItems[this._morphSelectedIdx] ?? this._morphItems[0];
      this._activateMorphItem(item, ev);
      return true;
    }
    if (ev.key === "Escape") {
      this._handledMorphKeyEvents.add(ev);
      ev.preventDefault();
      ev.stopImmediatePropagation?.();
      this.closeMorphSearch({ restoreFocus: true });
      return true;
    }
    return false;
  }

  private _attachMorphCaptureKeyDown(): void {
    if (this._onMorphCaptureKeyDown) return;
    const handler = (ev: KeyboardEvent) => {
      this.handleMorphKey(ev);
    };
    this._onMorphCaptureKeyDown = handler;
    this._doc.addEventListener("keydown", handler, { capture: true });
    this._opts.onMorphSearchActiveChange?.(true);
  }

  private _detachMorphCaptureKeyDown(): void {
    if (!this._onMorphCaptureKeyDown) return;
    this._doc.removeEventListener("keydown", this._onMorphCaptureKeyDown, {
      capture: true,
    });
    this._onMorphCaptureKeyDown = null;
    this._opts.onMorphSearchActiveChange?.(false);
  }

  private _getSearchEngines(): OrbSearchEngine[] {
    if (this._opts.searchEngines && this._opts.searchEngines.length > 0) {
      return this._opts.searchEngines;
    }
    return [
      {
        id: "library",
        label: "库内",
        labelEn: "Library",
        placeholder: "空格多词搜索 · 输 @ 深度搜正文…",
        placeholderEn: "Space for multi-term · @ for deep text…",
      },
      {
        id: "deep",
        label: "@ 深度",
        labelEn: "@ Deep",
        placeholder: "深度检索正文、摘要与图注…",
        placeholderEn: "Deep search full text, abstracts & captions…",
      },
    ];
  }

  private _syncMorphEngineUi(): void {
    const zh = this._isZh();
    const engines = this._getSearchEngines();
    if (this._morphEngineIdx >= engines.length) this._morphEngineIdx = 0;
    const eng = engines[this._morphEngineIdx];
    const rawVal = this._morphInputEl?.value.trim() ?? "";
    const deepOverride = rawVal.startsWith("@");
    const isDeep = deepOverride || eng.id === "deep";
    this._morphDeepActive = isDeep;
    if (this._morphEngineBtnEl) {
      this._morphEngineBtnEl.textContent = deepOverride
        ? zh
          ? "@ 深度"
          : "@ Deep"
        : zh
          ? eng.label
          : eng.labelEn || eng.label;
      this._morphEngineBtnEl.classList.toggle("is-deep", isDeep);
      this._morphEngineBtnEl.title = isDeep
        ? zh
          ? "深度证据检索（直达正文片段与页码）"
          : "Deep evidence search (jumps to snippet & PDF page)"
        : engines.length > 1
          ? zh
            ? `点击切换检索范围（当前：${eng.label}）`
            : `Click to switch engine (${eng.labelEn || eng.label})`
          : zh
            ? "库内检索（输 @ 切换深度检索）"
            : "Library search (prefix @ for deep text)";
    }
    if (this._morphInputEl) {
      this._morphInputEl.placeholder = zh
        ? eng.placeholder || "空格多词搜索 · 输 @ 深度搜正文…"
        : eng.placeholderEn || "Space for multi-term · @ for deep text…";
    }
  }

  private _morphFooterHint(customText?: string): void {
    if (!this._morphFooterEl) return;
    const zh = this._isZh();
    this._morphFooterEl.textContent =
      customText ??
      (zh
        ? "↵ 笔记 · Ctrl↵ PDF · Alt↵ 分栏 · Shift↵ 引文 · @ 深度检索 · Esc"
        : "↵ Note · Ctrl↵ PDF · Alt↵ Split · Shift↵ Cite · @ Deep · Esc");
  }

  private _ensureMorphDom(): void {
    if (this._morphWrapEl) return;
    const wrap = this._el(
      this._rootEl,
      "div",
      "pf-orb-morph-wrap",
      undefined,
      "floating-orb-morph-wrap"
    );
    wrap.hidden = true;

    const bar = this._el(
      wrap,
      "div",
      "pf-orb-morph-bar",
      undefined,
      "floating-orb-morph-bar"
    );
    setPfIcon(this._el(bar, "span", "pf-orb-morph-icon"), "search", 14);

    const engBtn = this._el(
      bar,
      "button",
      "pf-orb-morph-engine",
      undefined,
      "floating-orb-morph-engine"
    );
    engBtn.type = "button";
    engBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const engines = this._getSearchEngines();
      if (engines.length > 1) {
        this._morphEngineIdx = (this._morphEngineIdx + 1) % engines.length;
        this._syncMorphEngineUi();
        void this._runMorphSearch(this._morphInputEl?.value.trim() || "");
      }
      this._morphInputEl?.focus();
    });
    this._morphEngineBtnEl = engBtn;

    const input = this._el(
      bar,
      "input",
      "pf-orb-morph-input",
      undefined,
      "floating-orb-morph-input"
    );
    input.type = "text";
    input.setAttribute("autocomplete", "off");
    input.setAttribute("spellcheck", "false");
    this._morphInputEl = input;

    this._morphLatencyEl = this._el(
      bar,
      "span",
      "pf-orb-morph-latency pf-tnum"
    );

    const clearBtn = this._el(
      bar,
      "button",
      "pf-orb-morph-clear pf-is-hidden",
      this._isZh() ? "清空" : "Clear",
      "floating-orb-morph-clear"
    );
    clearBtn.type = "button";
    clearBtn.setAttribute(
      "aria-label",
      this._isZh() ? "清空搜索" : "Clear search"
    );
    clearBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      input.value = "";
      clearBtn.classList.add("pf-is-hidden");
      this._morphSelectedIdx = 0;
      this._syncMorphEngineUi();
      void this._runMorphSearch("");
      input.focus();
    });

    const closeBtn = this._el(
      bar,
      "button",
      "pf-orb-morph-close",
      undefined,
      "floating-orb-morph-close"
    );
    closeBtn.type = "button";
    closeBtn.setAttribute(
      "aria-label",
      this._isZh() ? "关闭搜索 (Esc)" : "Close search (Esc)"
    );
    closeBtn.title = this._isZh() ? "关闭 (Esc)" : "Close (Esc)";
    setPfIcon(closeBtn, "x", 13);
    closeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.closeMorphSearch({ restoreFocus: true });
    });

    input.addEventListener("input", () => {
      if (this._searchTimer) clearTimeout(this._searchTimer);
      const q = input.value.trim();
      clearBtn.classList.toggle("pf-is-hidden", !input.value);
      this._syncMorphEngineUi();
      this._morphSelectedIdx = 0;
      if (!q) {
        void this._runMorphSearch("");
        return;
      }
      const engines = this._getSearchEngines();
      const eng = engines[this._morphEngineIdx] ?? engines[0];
      const isDeepQuery = q.startsWith("@") || eng?.id === "deep";
      const cleanDeepQuery = q.replace(/^@+\s*/, "").trim();
      if (isDeepQuery && cleanDeepQuery && !this._morphRenderedDeep) {
        this._renderMorphDeepLoading();
      }
      const debounceMs = isDeepQuery ? 180 : 60;
      this._searchTimer = setTimeout(
        () => void this._runMorphSearch(q),
        debounceMs
      );
    });

    const results = this._el(
      wrap,
      "div",
      "pf-orb-morph-results",
      undefined,
      "floating-orb-morph-results"
    );
    results.setAttribute("role", "listbox");
    this._morphResultsEl = results;

    this._morphWrapEl = wrap;
    this._syncMorphEngineUi();
  }

  private _renderMorphDeepLoading(): void {
    const resultsEl = this._morphResultsEl;
    if (!resultsEl) return;
    const zh = this._isZh();
    this._morphItems = [];
    this._morphSelectedIdx = 0;
    this._morphRenderedDeep = true;
    resultsEl.textContent = "";
    const list = this._el(resultsEl, "div", "pf-orb-morph-list");
    this._el(
      list,
      "div",
      "pf-orb-empty",
      zh ? "深度检索中…" : "Searching fulltext…",
      "floating-orb-morph-deep-loading"
    );
    this._morphFooterEl = this._el(resultsEl, "div", "pf-orb-morph-footer");
    this._morphFooterHint();
  }

  private _filterLocalSearchItems(query: string): OrbSearchItem[] {
    const all = this._opts.getSearchItems?.() ?? [];
    if (!query) return all.slice(0, 8);
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const scored: Array<{ item: OrbSearchItem; score: number }> = [];
    for (const item of all) {
      let hay = this._searchHayCache.get(item);
      if (hay === undefined) {
        hay =
          `${item.title} ${item.firstAuthor ?? ""} ${item.year ?? ""} ${item.journal ?? ""} ${item.citekey ?? ""} ${item.key}`.toLowerCase();
        this._searchHayCache.set(item, hay);
      }
      if (terms.every((t) => hay.includes(t))) {
        const titleHit = item.title.toLowerCase().includes(terms[0]) ? 2 : 1;
        scored.push({ item, score: titleHit });
      }
    }
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map((x) => x.item);
  }

  private async _runMorphSearch(query: string): Promise<void> {
    const resultsEl = this._morphResultsEl;
    if (!resultsEl) return;
    const reqId = ++this._morphReqSeq;
    const engines = this._getSearchEngines();
    const eng = engines[this._morphEngineIdx] ?? engines[0];
    const deepOverride = query.startsWith("@");
    const isDeep = deepOverride || eng.id === "deep";
    const cleanQuery = query.replace(/^@+\s*/, "").trim();
    this._morphDeepActive = isDeep;

    if (this._morphLatencyEl) this._morphLatencyEl.textContent = "";

    // Custom pluggable engine (e.g. future PubMed / OpenAlex / Fetch)
    if (eng.search && !deepOverride) {
      const customItems = await eng.search(query);
      if (this._destroyed || reqId !== this._morphReqSeq) return;
      this._renderMorphResults(customItems.slice(0, 8), query, false);
      return;
    }

    if (isDeep) {
      if (!cleanQuery) {
        this._renderMorphResults([], "@", true);
        return;
      }
      const client = this._opts.getClient?.();
      if (!client || typeof client.nativeEmbedSearch !== "function") {
        this._renderMorphResults([], cleanQuery, true);
        return;
      }
      if (!this._morphRenderedDeep) {
        this._renderMorphDeepLoading();
      }
      let res: Awaited<
        ReturnType<PaperForgeClient["nativeEmbedSearch"]>
      > | null = null;
      try {
        res = await client.nativeEmbedSearch(cleanQuery, {
          mode: "hybrid",
          limit: 10,
        });
      } catch {
        res = null;
      }
      if (this._destroyed || reqId !== this._morphReqSeq) return;
      if (this._morphLatencyEl) {
        if (res && typeof res.duration_ms === "number") {
          this._morphLatencyEl.textContent = `${res.duration_ms.toFixed(1)} ms`;
        } else if (res && typeof res.duration_us === "number") {
          this._morphLatencyEl.textContent = `${(res.duration_us / 1000).toFixed(1)} ms`;
        } else {
          this._morphLatencyEl.textContent = "";
        }
      }
      const deepHits: NativeEmbedHitDto[] = res?.hits ?? [];
      const byKey = new Map(
        (this._opts.getSearchItems?.() ?? []).map((it) => [it.key, it])
      );
      const mappedDeep: OrbSearchItem[] = deepHits.map((hit) =>
        this._mapEmbedHitToSearchItem(hit, byKey)
      );
      this._renderMorphResults(mappedDeep, cleanQuery, true);
      return;
    }

    const localItems = this._filterLocalSearchItems(query);
    if (!query) {
      this._renderMorphResults(localItems, "", false);
      return;
    }
    if (localItems.length > 0) {
      this._renderMorphResults(localItems, query, false);
    }

    const client = this._opts.getClient?.();
    if (!client || typeof client.nativeEmbedSearch !== "function") {
      if (!localItems.length) this._renderMorphResults([], query, false);
      return;
    }

    let res: Awaited<ReturnType<PaperForgeClient["nativeEmbedSearch"]>> | null =
      null;
    try {
      res = await client.nativeEmbedSearch(query, {
        mode: "hybrid",
        limit: 8,
      });
    } catch {
      res = null;
    }
    if (this._destroyed || reqId !== this._morphReqSeq) return;

    if (this._morphLatencyEl) {
      if (res && typeof res.duration_ms === "number") {
        this._morphLatencyEl.textContent = `${res.duration_ms.toFixed(1)} ms`;
      } else if (res && typeof res.duration_us === "number") {
        this._morphLatencyEl.textContent = `${(res.duration_us / 1000).toFixed(1)} ms`;
      } else {
        this._morphLatencyEl.textContent = "";
      }
    }

    const hits: NativeEmbedHitDto[] = res?.hits ?? [];
    if (!hits.length) {
      this._renderMorphResults(localItems, query, false);
      return;
    }

    const byKey = new Map(
      (this._opts.getSearchItems?.() ?? []).map((it) => [it.key, it])
    );
    const mapped: OrbSearchItem[] = hits.map((hit) =>
      this._mapEmbedHitToSearchItem(hit, byKey)
    );
    this._renderMorphResults(mapped, query, false);
  }

  private _mapEmbedHitToSearchItem(
    hit: NativeEmbedHitDto,
    byKey: Map<string, OrbSearchItem>
  ): OrbSearchItem {
    const metaObj = hit.metadata ?? {};
    const docId = String(hit.doc_id ?? "");
    const local = byKey.get(docId);
    const rawText = typeof hit.text === "string" ? hit.text : "";
    const pdfAnchor =
      typeof hit.page === "number" && hit.page > 0
        ? {
            page: hit.page,
            anchor_id: hit.unit_id || hit.block_id || "",
            block_id: hit.block_id ?? "",
          }
        : undefined;
    return {
      key: docId,
      title:
        (typeof metaObj.title === "string" && metaObj.title.trim()) ||
        local?.title ||
        docId,
      firstAuthor:
        local?.firstAuthor ||
        (typeof metaObj.first_author === "string"
          ? metaObj.first_author
          : undefined),
      year:
        local?.year ||
        (metaObj.year != null ? String(metaObj.year) : undefined),
      journal:
        local?.journal ||
        (typeof metaObj.journal === "string" ? metaObj.journal : undefined),
      citekey: local?.citekey,
      notePath: local?.notePath,
      snippet: rawText.slice(0, 180),
      page: hit.page ?? null,
      unitId: hit.unit_id,
      pdfAnchor,
      badge:
        typeof hit.page === "number" && hit.page > 0
          ? `p.${hit.page}`
          : local?.year || undefined,
    };
  }

  private _renderMorphResults(
    items: OrbSearchItem[],
    query: string,
    isDeep = false
  ): void {
    const resultsEl = this._morphResultsEl;
    if (!resultsEl) return;
    const zh = this._isZh();
    this._morphRenderedDeep = isDeep;
    this._morphItems = items;
    if (this._morphSelectedIdx >= items.length) this._morphSelectedIdx = 0;

    resultsEl.textContent = "";
    const list = this._el(resultsEl, "div", "pf-orb-morph-list");
    if (!items.length) {
      this._el(
        list,
        "div",
        "pf-orb-empty",
        isDeep
          ? query === "@" || !query
            ? zh
              ? "输入正文关键词，直接语义检索证据片段与页码"
              : "Type keywords to search full-text evidence snippets & pages"
            : zh
              ? "未找到匹配的正文片段（如刚导入文献，请先运行解析与向量索引）"
              : "No matching text snippets (run OCR & vector indexing if not yet indexed)"
          : query
            ? zh
              ? "无匹配结果"
              : "No matches"
            : zh
              ? "输入关键词以检索库内论文与正文"
              : "Type to search library papers and text"
      );
    } else {
      items.forEach((item, idx) => {
        const btn = this._el(
          list,
          "button",
          `pf-orb-morph-hit${idx === this._morphSelectedIdx ? " is-selected" : ""}`,
          undefined,
          `floating-orb-morph-hit-${item.key}`
        );
        btn.type = "button";
        btn.setAttribute("role", "option");
        btn.setAttribute(
          "aria-selected",
          String(idx === this._morphSelectedIdx)
        );
        const top = this._el(btn, "div", "pf-orb-search-hit-top");
        this._el(top, "span", "pf-orb-search-hit-title", item.title);
        const badgeText =
          item.badge ||
          (typeof item.page === "number" && item.page > 0
            ? `p.${item.page}`
            : item.year || "");
        if (badgeText) {
          this._el(top, "span", "pf-orb-morph-badge pf-tnum", badgeText);
        }
        const metaLine = [item.firstAuthor, item.year, item.journal]
          .filter(Boolean)
          .join(" · ");
        if (metaLine) {
          this._el(btn, "div", "pf-orb-morph-meta", metaLine);
        }
        if (item.snippet) {
          this._el(
            btn,
            "div",
            isDeep ? "pf-orb-morph-snippet" : "pf-orb-search-hit-snippet",
            item.snippet
          );
        }
        btn.addEventListener("pointerenter", () => {
          this._morphSelectedIdx = idx;
          this._syncMorphSelection();
        });
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this._activateMorphItem(item, ev);
        });
      });
    }

    this._morphFooterEl = this._el(resultsEl, "div", "pf-orb-morph-footer");
    this._morphFooterHint();
  }

  private _syncMorphSelection(): void {
    const list =
      this._morphResultsEl?.querySelectorAll<HTMLButtonElement>(
        ".pf-orb-morph-hit"
      );
    if (!list) return;
    list.forEach((btn, idx) => {
      const sel = idx === this._morphSelectedIdx;
      btn.classList.toggle("is-selected", sel);
      btn.setAttribute("aria-selected", String(sel));
      if (sel) btn.scrollIntoView?.({ block: "nearest" });
    });
  }

  private _activateMorphItem(
    item: OrbSearchItem,
    ev: {
      shiftKey?: boolean;
      altKey?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
    }
  ): void {
    const zh = this._isZh();
    if (ev.shiftKey) {
      const cite = `[@${item.citekey || item.key}]`;
      const copyFn =
        this._opts.onCopyCitation ??
        ((it: OrbSearchItem) => {
          const b = this._opts.getToolboxBridge?.();
          if (b?.copyText) return b.copyText(`[@${it.citekey || it.key}]`);
          if (
            typeof navigator !== "undefined" &&
            navigator.clipboard?.writeText
          ) {
            return navigator.clipboard.writeText(cite).then(
              () => true,
              () => false
            );
          }
          return false;
        });
      void Promise.resolve(copyFn(item)).then((ok) => {
        if (this._destroyed || !ok) return;
        this._morphFooterHint(zh ? `已复制 ${cite}` : `Copied ${cite}`);
        if (this._morphFeedbackTimer) clearTimeout(this._morphFeedbackTimer);
        this._morphFeedbackTimer = setTimeout(() => {
          this._morphFeedbackTimer = null;
          if (!this._destroyed) this._morphFooterHint();
        }, 1200);
      });
      return;
    }

    const target: OrbOpenTarget = ev.altKey
      ? "split"
      : ev.ctrlKey ||
          ev.metaKey ||
          (this._morphDeepActive && item.page && item.page > 0)
        ? "pdf"
        : "note";
    this._opts.onOpenPaper?.(item.key, {
      target,
      page: item.page ?? null,
      unitId: item.unitId,
      pdfAnchor: item.pdfAnchor,
    });
    this.closeMorphSearch();
  }

  private _capBtn(
    parent: HTMLElement,
    opts: {
      icon?: PfIconName;
      label?: string;
      tip: string;
      cls?: string;
      testid?: string;
      active?: boolean;
      onClick: (btn: HTMLButtonElement, labelEl: HTMLElement | null) => void;
    }
  ): HTMLButtonElement {
    const btn = this._el(
      parent,
      "button",
      `pf-orb-cap-btn${opts.active ? " is-active" : ""}${opts.cls ? ` ${opts.cls}` : ""}`,
      undefined,
      opts.testid
    );
    btn.type = "button";
    btn.setAttribute("data-tip", opts.tip);
    if (opts.icon) {
      setPfIcon(this._el(btn, "span", "pf-orb-cap-ic"), opts.icon, 13);
    }
    const labelEl = opts.label
      ? this._el(btn, "span", "pf-orb-cap-label", opts.label)
      : null;
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      opts.onClick(btn, labelEl);
    });
    return btn;
  }

  private _renderTranslatePopover(): void {
    this._lastPopoverSignature = this._computeTranslatePopoverSignature();
    const zh = this._isZh();
    this._popoverEl.textContent = "";
    this._popoverEl.setAttribute(
      "data-pf-testid",
      "floating-orb-translate-popover"
    );
    const cap = this._el(
      this._popoverEl,
      "div",
      "pf-orb-capsule pf-orb-trans-capsule"
    );
    const snap = this._opts.getTranslationBridge?.() ?? null;
    if (!snap) {
      this._el(
        cap,
        "span",
        "pf-orb-cap-muted",
        zh ? "打开 PDF 后可用" : "Open a PDF"
      );
      return;
    }

    const pct = Math.max(0, Math.min(100, Math.round(snap.progressPct ?? 0)));
    const st = snap.status;
    const cb = snap.cacheBytes;
    const sz =
      !cb || cb <= 0
        ? ""
        : cb < 1024
          ? `${cb} B`
          : cb < 1048576
            ? `${(cb / 1024).toFixed(1)} KB`
            : `${(cb / 1048576).toFixed(1)} MB`;
    const mu = snap.missingUnits ?? 0;
    const ocrMissing = Boolean(snap.ocrBundleMissing);
    const badgeMap = {
      done: `${zh ? "已译" : "Ready"}${sz ? ` · ${sz}` : ""}`,
      queued: `${zh ? "翻译中" : "Translating"} ${pct}%`,
      translating: `${zh ? "翻译中" : "Translating"} ${pct}%`,
      stale: ocrMissing
        ? zh
          ? "缺文本包"
          : "No OCR"
        : mu > 0
          ? `${zh ? "缺段" : "Partial"} ${snap.tasksHit ?? 0}/${snap.tasksTotal ?? 0}`
          : zh
            ? "过期"
            : "Stale",
      failed: zh ? "失败" : "Failed",
      none: `${zh ? "未翻译" : "Untranslated"}${snap.pageCount ? ` · ${snap.pageCount}${zh ? " 页" : "p"}` : ""}`,
    };
    const needsSetup = !snap.hasTransBin || !snap.hasApiKey;
    const detailTip = !snap.hasTransBin
      ? zh
        ? "未检测到 PaperForge-trans 组件"
        : "PaperForge-trans not found"
      : !snap.hasApiKey
        ? zh
          ? "尚未配置翻译服务密钥"
          : "API key not configured"
        : st === "done"
          ? zh
            ? `已译${sz ? ` · ${sz} 缓存` : ""} · 按住 Alt 预览原文`
            : `Ready${sz ? ` · ${sz} cache` : ""} · Hold Alt to peek original`
          : st === "queued" || st === "translating"
            ? `${snap.stage || (zh ? "正在排版翻译…" : "Translating…")} (${pct}%)`
            : st === "stale"
              ? ocrMissing
                ? zh
                  ? "缺少 OCR 文本包，需重新生成"
                  : "OCR bundle missing — regenerate needed"
                : mu > 0
                  ? zh
                    ? `译文缓存不完整（命中 ${snap.tasksHit ?? 0}/${snap.tasksTotal ?? 0}，缺 ${mu} 段），点击继续补全`
                    : `Incomplete cache (${snap.tasksHit ?? 0}/${snap.tasksTotal ?? 0}, ${mu} missing) — resume`
                  : zh
                    ? "原 PDF 已更新，建议重新翻译"
                    : "Source PDF updated — re-translate"
              : st === "failed"
                ? snap.error || (zh ? "上次翻译失败" : "Translation failed")
                : zh
                  ? `${badgeMap.none} · 仅存 ~40 KB 缓存，不生成重复 PDF`
                  : `${badgeMap.none} · ~40 KB cache, no duplicate PDF`;

    // Mode segment icons
    const seg = this._el(
      cap,
      "div",
      "pf-orb-trans-seg pf-orb-cap-seg",
      undefined,
      "orb-trans-mode-toggle"
    );
    seg.setAttribute("role", "tablist");
    for (const m of LIVE_TRANS_MODES) {
      const tip = `${zh ? m.tooltipZh : m.tooltipEn}${st !== "done" && m.id !== "original" ? ` · ${detailTip}` : ""}`;
      const isAct = snap.mode === m.id;
      const btn = this._capBtn(seg, {
        icon: m.icon,
        tip,
        cls: "pf-orb-trans-mode-btn",
        testid: `orb-trans-mode-${m.id}`,
        active: isAct,
        onClick: () => {
          if (m.id === "original" || st === "done") {
            this._transHighlightAction = false;
            this._transPendingMode = null;
            void snap.setMode(m.id);
          } else {
            this._transPendingMode = m.id;
            snap.setPendingTargetMode?.(m.id);
            this._transHighlightAction = true;
            this._renderTranslatePopover();
          }
        },
      });
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(isAct));
    }

    this._el(cap, "span", "pf-orb-cap-sep");

    // Compact action strip (monochrome calm status + essential button)
    const strip = this._el(
      cap,
      "div",
      `pf-orb-cap-strip${this._transHighlightAction && st !== "done" ? " is-highlighted" : ""}`,
      undefined,
      "orb-trans-action-strip"
    );
    const badge = this._el(
      strip,
      "span",
      "pf-orb-trans-badge pf-tnum",
      badgeMap[st],
      "orb-trans-status-badge"
    );
    badge.setAttribute("data-status", st);
    badge.setAttribute("data-tip", detailTip);

    if (st === "queued" || st === "translating") {
      this._capBtn(strip, {
        icon: "x",
        label: zh ? "取消" : "Cancel",
        tip: detailTip,
        cls: "pf-orb-trans-action-btn is-ghost",
        testid: "orb-trans-cancel-btn",
        onClick: () => void snap.cancelTranslate(),
      });
      return;
    }

    if (st === "done") {
      const sel = this._el(
        strip,
        "select",
        "pf-orb-trans-lang-select",
        undefined,
        "orb-trans-lang-select"
      );
      sel.setAttribute("aria-label", zh ? "目标语言" : "Target language");
      for (const [v, l] of [
        ["zh", "zh"],
        ["en", "en"],
        ["ja", "ja"],
      ] as const) {
        this._el(sel, "option", "", l).value = v;
      }
      sel.value = snap.targetLang || "zh";
      sel.addEventListener("change", () => void snap.setTargetLang(sel.value));
      if (snap.setFontPreset) {
        const fSel = this._el(
          strip,
          "select",
          "pf-orb-trans-font-select",
          undefined,
          "orb-trans-font-select"
        );
        const fTip = zh
          ? "切换中文排版字体 · 零 API 费实时重排"
          : "Switch CJK font preset · zero-API instant re-typeset";
        fSel.title = fTip;
        fSel.setAttribute("aria-label", zh ? "排版字体" : "Font preset");
        for (const [v, lz, le] of [
          ["medium_serif", "中宋", "Zhong"],
          ["editorial_serif", "思源", "Noto"],
          ["classic_song", "宋体", "Song"],
          ["modern_sans", "等线", "Sans"],
        ] as const) {
          this._el(fSel, "option", "", zh ? lz : le).value = v;
        }
        fSel.value = snap.fontPreset || "medium_serif";
        fSel.addEventListener(
          "change",
          () => void snap.setFontPreset?.(fSel.value)
        );
      }
      this._capBtn(strip, {
        icon: "refresh-cw",
        tip: zh ? "重新翻译" : "Re-translate",
        cls: "pf-orb-trans-icon-btn",
        testid: "orb-trans-retranslate-btn",
        onClick: () => void snap.startTranslate({ force: true }),
      });
      this._capBtn(strip, {
        icon: "settings",
        tip: zh ? "翻译设置" : "Translation settings",
        cls: "pf-orb-trans-icon-btn",
        testid: "orb-trans-settings-btn",
        onClick: () => snap.openSettings(),
      });
      return;
    }

    const isPartial = st === "stale" && mu > 0 && !ocrMissing;
    const force = st === "stale" && !isPartial;
    this._capBtn(strip, {
      label: needsSetup
        ? zh
          ? "去设置"
          : "Settings"
        : isPartial
          ? zh
            ? "补全"
            : "Resume"
          : force
            ? zh
              ? "重译"
              : "Redo"
            : st === "failed"
              ? zh
                ? "重试"
                : "Retry"
              : zh
                ? "开始翻译"
                : "Translate",
      tip: detailTip,
      cls: "pf-orb-trans-action-btn is-primary",
      testid: needsSetup ? "orb-trans-settings-btn" : "orb-trans-start-btn",
      onClick: needsSetup
        ? () => snap.openSettings()
        : () => {
            this._transHighlightAction = false;
            const pending = this._transPendingMode;
            this._transPendingMode = null;
            if (pending === "side_by_side") {
              snap.setPendingTargetMode?.(pending);
              void snap.startTranslate({ force, targetMode: pending });
            } else {
              void snap.startTranslate({ force });
            }
          },
    });
  }

  private async _copyWithFeedback(
    text: string,
    labelEl: HTMLElement | null,
    originalLabel: string
  ): Promise<void> {
    const bridge = this._opts.getToolboxBridge?.();
    let ok = false;
    if (bridge?.copyText) {
      ok = Boolean(await bridge.copyText(text));
    } else if (
      typeof navigator !== "undefined" &&
      navigator.clipboard?.writeText
    ) {
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!ok || !labelEl || this._destroyed) return;
    labelEl.textContent = this._isZh() ? "已复制" : "Copied";
    const timer = setTimeout(() => {
      if (!this._destroyed) labelEl.textContent = originalLabel;
      this._copyFeedbackTimers = this._copyFeedbackTimers.filter(
        (t) => t !== timer
      );
    }, 1400);
    this._copyFeedbackTimers.push(timer);
  }

  private _renderLibraryOpsPopover(): void {
    const zh = this._isZh();
    const bridge = this._opts.getToolboxBridge?.();
    this._popoverEl.textContent = "";
    this._popoverEl.setAttribute(
      "data-pf-testid",
      "floating-orb-library_ops-popover"
    );
    const cap = this._el(this._popoverEl, "div", "pf-orb-capsule");
    const runAndClose = (fn?: () => void | Promise<void>) => {
      this.closePopover();
      this.closeMenu();
      void fn?.();
    };
    this._capBtn(cap, {
      icon: "refresh-cw",
      label: zh ? "同步" : "Sync",
      tip: zh ? "增量同步 Zotero 文献库" : "Sync Zotero Library",
      testid: "orb-lib-sync",
      onClick: () => runAndClose(bridge?.syncZotero ?? this._opts.onSyncNow),
    });
    this._el(cap, "span", "pf-orb-cap-sep");
    this._capBtn(cap, {
      icon: "database",
      label: zh ? "补全向量" : "Embed",
      tip: zh ? "补全缺失的语义向量索引" : "Backfill missing embeddings",
      testid: "orb-lib-backfill",
      onClick: () => runAndClose(bridge?.backfillEmbeddings),
    });
    this._el(cap, "span", "pf-orb-cap-sep");
    this._capBtn(cap, {
      icon: "stethoscope",
      tip: zh ? "重建索引健康检查" : "Index Health Check",
      testid: "orb-lib-health",
      onClick: () => runAndClose(bridge?.openHealthCheck),
    });
    this._capBtn(cap, {
      icon: "book-open",
      tip: zh ? "打开文献库总表" : "Open Literature Base",
      testid: "orb-lib-open-base",
      onClick: () =>
        runAndClose(bridge?.openLiteratureBase ?? this._opts.onOpenHub),
    });
    this._capBtn(cap, {
      icon: "settings",
      tip: zh ? "打开 PaperForge 设置" : "Open PaperForge Settings",
      testid: "orb-lib-settings",
      onClick: () =>
        runAndClose(
          bridge?.openSettings ?? (() => this._opts.onOpenSettings?.())
        ),
    });
  }

  private _renderReaderAppearancePopover(): void {
    this._lastPopoverSignature =
      this._computeReaderAppearancePopoverSignature();
    const zh = this._isZh();
    const snap =
      this._opts.getToolboxBridge?.()?.getReaderAppearance?.() ?? null;
    this._popoverEl.textContent = "";
    this._popoverEl.setAttribute(
      "data-pf-testid",
      "floating-orb-reader_appearance-popover"
    );
    const cap = this._el(this._popoverEl, "div", "pf-orb-capsule");
    if (!snap) {
      this._el(
        cap,
        "span",
        "pf-orb-cap-muted",
        zh ? "打开 PDF 后可用" : "Open a PDF"
      );
      return;
    }

    const isReconstruct = snap.surfaceMode === "reconstruct";
    const addSeg = <T extends string>(
      tid: string,
      cur: T,
      items: ReadonlyArray<readonly [T, string, string, string, string]>,
      onPick: (id: T) => void | Promise<void>
    ) => {
      const seg = this._el(cap, "div", "pf-orb-cap-seg", undefined, tid);
      seg.setAttribute("role", "tablist");
      for (const [id, lz, le, tz, te] of items) {
        const active = cur === id;
        const b = this._capBtn(seg, {
          label: zh ? lz : le,
          tip: zh ? tz : te,
          testid: `${tid === "orb-reader-surface-toggle" ? "orb-surface" : tid.replace("-toggle", "")}-${id}`,
          active,
          onClick: () => {
            void Promise.resolve(onPick(id)).then(() => {
              if (
                !this._destroyed &&
                this._activePopover === "reader_appearance"
              ) {
                this._renderReaderAppearancePopover();
              }
            });
          },
        });
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(active));
      }
      this._el(cap, "span", "pf-orb-cap-sep");
    };

    if (snap.setSurfaceMode) {
      addSeg(
        "orb-reader-surface-toggle",
        snap.surfaceMode ?? "pdf",
        [
          [
            "pdf",
            "原位 PDF",
            "PDF",
            "原位 PDF 阅读与批注",
            "Original / Translated PDF",
          ],
          [
            "reconstruct",
            "重构阅读",
            "Reflow",
            "自适应流式 HTML 重构阅读",
            "Reflowable HTML Reader",
          ],
        ],
        (id) => snap.setSurfaceMode?.(id)
      );
    }

    if (isReconstruct) {
      if (snap.setReconstructLayout) {
        addSeg(
          "orb-reconstruct-layout-toggle",
          snap.reconstructLayout ?? "zen",
          [
            [
              "zen",
              "专注",
              "Zen",
              "单栏专注版式",
              "Single-column focus layout",
            ],
            [
              "journal",
              "期刊双栏",
              "2-Col",
              "自适应期刊双栏版式",
              "Two-column journal layout",
            ],
          ],
          (id) => snap.setReconstructLayout?.(id)
        );
      }
      if (snap.setReconstructLangMode) {
        addSeg(
          "orb-reconstruct-lang-toggle",
          snap.reconstructLangMode ?? "zh",
          [
            ["zh", "中文", "ZH", "切换为中文模式", "Chinese mode"],
            ["bilingual", "双语", "Bi", "切换为双语模式", "Bilingual mode"],
            ["en", "原文", "EN", "切换为原文模式", "Original mode"],
          ],
          (id) => snap.setReconstructLangMode?.(id)
        );
      }
      this._capBtn(cap, {
        icon: "columns-2",
        tip: zh ? "分栏打开关联笔记" : "Split Companion Note",
        testid: "orb-reader-open-note",
        onClick: () => {
          this.closePopover();
          this.closeMenu();
          void snap.openCompanionNote();
        },
      });
      return;
    }

    const themeRow = this._el(cap, "div", "pf-orb-cap-swatches");
    themeRow.setAttribute("role", "radiogroup");
    themeRow.setAttribute("aria-label", zh ? "纸面主题" : "Paper theme");
    const themes: Array<{
      id: "paper" | "sepia" | "dark";
      tip: string;
    }> = [
      {
        id: "paper",
        tip: zh ? "纸白 · 标准白底阅读" : "Paper · Crisp white background",
      },
      {
        id: "sepia",
        tip: zh ? "暖纸 Sepia · 柔和护眼" : "Sepia · Warm low-glare paper",
      },
      {
        id: "dark",
        tip: zh
          ? "Oklab 暗色护眼 · 保留彩图与 MRI"
          : "Oklab Dark · Preserves color figures & MRI",
      },
    ];
    for (const item of themes) {
      const active = snap.theme === item.id;
      const btn = this._el(
        themeRow,
        "button",
        `pf-orb-cap-swatch-btn${active ? " is-active" : ""}`,
        undefined,
        `orb-theme-${item.id}`
      );
      btn.type = "button";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", String(active));
      btn.setAttribute("aria-label", item.tip);
      btn.setAttribute("data-tip", item.tip);
      this._el(btn, "span", "pf-orb-cap-swatch").setAttribute(
        "data-theme",
        item.id
      );
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        snap.setTheme(item.id);
        this._renderReaderAppearancePopover();
      });
    }

    this._el(cap, "span", "pf-orb-cap-sep");
    this._capBtn(cap, {
      icon: "maximize-2",
      tip: zh ? "适应页宽" : "Fit Width",
      testid: "orb-reader-fit-width",
      onClick: () => {
        snap.setFitWidth();
        this.closePopover();
        this.closeMenu();
      },
    });
    this._capBtn(cap, {
      label: "100%",
      tip: zh
        ? `重置为 100% 缩放${snap.scale ? `（当前 ${Math.round(snap.scale * 100)}%）` : ""}`
        : `Reset zoom to 100%${snap.scale ? ` (current ${Math.round(snap.scale * 100)}%)` : ""}`,
      cls: "pf-tnum",
      testid: "orb-reader-zoom-reset",
      onClick: () => {
        snap.resetZoom();
        this.closePopover();
        this.closeMenu();
      },
    });
    this._capBtn(cap, {
      icon: "columns-2",
      tip: zh ? "分栏打开关联笔记" : "Split Companion Note",
      testid: "orb-reader-open-note",
      onClick: () => {
        this.closePopover();
        this.closeMenu();
        void snap.openCompanionNote();
      },
    });
  }

  private _renderPaperAiPopover(): void {
    this._lastPopoverSignature = this._computePaperAiPopoverSignature();
    const zh = this._isZh();
    const ctxMode = this.getContextMode();
    const bridge = this._opts.getToolboxBridge?.();
    const paper = bridge?.getActivePaper?.() ?? null;
    this._popoverEl.textContent = "";
    this._popoverEl.setAttribute(
      "data-pf-testid",
      "floating-orb-paper_ai-popover"
    );
    const cap = this._el(this._popoverEl, "div", "pf-orb-capsule");
    if (!paper || !paper.key) {
      this._el(
        cap,
        "span",
        "pf-orb-cap-muted",
        zh ? "未检测到当前论文" : "No active paper"
      );
      return;
    }

    const paperTitle = paper.title || paper.key;
    cap.setAttribute("data-pf-paper-title", paperTitle);
    const mcpLabel = zh ? "AI 精读" : "AI Read";
    this._capBtn(cap, {
      icon: "sparkles",
      label: mcpLabel,
      tip: zh
        ? `复制 MCP 精读指令 · ${paperTitle}`
        : `Copy MCP deep-read prompt · ${paperTitle}`,
      testid: "orb-paper-copy-mcp",
      onClick: (_btn, el) => {
        const prompt = buildOrbMcpDeepReadPrompt(paper.key, paper.title);
        void this._copyWithFeedback(prompt, el, mcpLabel);
      },
    });
    this._el(cap, "span", "pf-orb-cap-sep");
    this._capBtn(cap, {
      icon: "refresh-cw",
      label: zh ? "索引" : "Index",
      tip:
        ctxMode === "paper_note"
          ? zh
            ? `刷新本篇索引 · ${paperTitle}`
            : `Refresh index · ${paperTitle}`
          : zh
            ? `本篇 OCR / 重建索引 · ${paperTitle}`
            : `OCR / Re-index · ${paperTitle}`,
      testid: "orb-paper-reindex",
      onClick: () => {
        this.closePopover();
        this.closeMenu();
        void bridge?.runPaperIndexOrOcr?.(paper);
      },
    });
    const citeToken = `[@${paper.citekey || paper.key}]`;
    const citeLabel = zh ? "引用" : "Cite";
    this._capBtn(cap, {
      icon: "quote",
      label: citeLabel,
      tip: zh ? `复制引用 ${citeToken}` : `Copy ${citeToken}`,
      testid: "orb-paper-copy-cite",
      onClick: (_btn, el) => {
        void this._copyWithFeedback(citeToken, el, citeLabel);
      },
    });
    if (ctxMode === "paper_note") {
      this._capBtn(cap, {
        icon: "book-open",
        label: zh ? "原文" : "PDF",
        testid: "orb-paper-open-pdf",
        tip: zh ? "打开原文 PDF" : "Open PDF",
        onClick: () => {
          this.closePopover();
          this.closeMenu();
          void bridge?.openPaperPdf?.(paper);
        },
      });
    } else {
      this._capBtn(cap, {
        icon: "file-text",
        label: zh ? "笔记" : "Note",
        tip: zh ? "打开关联笔记" : "Open Companion Note",
        testid: "orb-paper-open-note",
        onClick: () => {
          this.closePopover();
          this.closeMenu();
          void bridge?.openCompanionNote?.(paper);
        },
      });
    }
  }

  private _renderInsertCitePopover(): void {
    const zh = this._isZh();
    this._popoverEl.textContent = "";
    this._popoverEl.setAttribute(
      "data-pf-testid",
      "floating-orb-insert_cite-popover"
    );
    const card = this._el(
      this._popoverEl,
      "div",
      "pf-orb-drawer pf-orb-toolbox-drawer"
    );
    const header = this._el(card, "div", "pf-orb-drawer-header");
    this._el(
      header,
      "span",
      "pf-orb-drawer-title",
      zh ? "插入引用" : "Insert Citation"
    );
    const fmtWrap = this._el(header, "div", "pf-orb-cite-fmt-toggle");
    for (const [fmt, label] of [
      ["citekey", "[@key]"],
      ["wikilink", "[[Note]]"],
    ] as const) {
      const b = this._el(
        fmtWrap,
        "button",
        `pf-orb-cite-fmt-btn${this._citeFormat === fmt ? " is-active" : ""}`,
        label,
        `orb-cite-fmt-${fmt}`
      );
      b.type = "button";
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._citeFormat = fmt;
        fmtWrap
          .querySelectorAll(".pf-orb-cite-fmt-btn")
          .forEach((node) => node.classList.remove("is-active"));
        b.classList.add("is-active");
      });
    }

    const inputRow = this._el(card, "div", "pf-orb-search-input-row");
    setPfIcon(this._el(inputRow, "span", "pf-orb-search-icon"), "search", 14);
    const input = this._el(
      inputRow,
      "input",
      "pf-orb-search-input",
      undefined,
      "orb-cite-search-input"
    );
    input.type = "search";
    input.placeholder = zh
      ? "搜索标题、作者、年份或 citekey…"
      : "Filter title, author, year, or citekey…";
    this._citeInputEl = input;

    const results = this._el(
      card,
      "div",
      "pf-orb-search-results",
      undefined,
      "orb-cite-results"
    );
    this._citeResultsEl = results;
    input.addEventListener("input", () => {
      if (this._citeTimer) clearTimeout(this._citeTimer);
      const q = input.value.trim();
      this._citeTimer = setTimeout(() => void this._runCitationSearch(q), 50);
    });
    void this._runCitationSearch("");
  }

  private async _runCitationSearch(query: string): Promise<void> {
    const zh = this._isZh();
    const resultsEl = this._citeResultsEl;
    const bridge = this._opts.getToolboxBridge?.();
    if (!resultsEl) return;
    if (!bridge?.searchCitations) {
      resultsEl.textContent = "";
      this._el(
        resultsEl,
        "div",
        "pf-orb-empty",
        zh ? "文献快照尚未就绪" : "Library snapshot unavailable"
      );
      return;
    }
    const items = await bridge.searchCitations(query);
    if (this._destroyed || !this._citeResultsEl) return;
    resultsEl.textContent = "";
    if (!items.length) {
      this._el(
        resultsEl,
        "div",
        "pf-orb-empty",
        zh ? "无匹配文献" : "No matching papers"
      );
      return;
    }
    for (const item of items.slice(0, 8)) {
      const btn = this._el(
        resultsEl,
        "button",
        "pf-orb-search-hit",
        undefined,
        `orb-cite-item-${item.key}`
      );
      btn.type = "button";
      const top = this._el(btn, "div", "pf-orb-search-hit-top");
      this._el(top, "span", "pf-orb-search-hit-title", item.title || item.key);
      this._el(top, "span", "pf-orb-search-hit-page pf-tnum", item.year || "");
      const metaParts = [
        item.firstAuthor,
        item.citekey ? `@${item.citekey}` : `@${item.key}`,
      ].filter(Boolean);
      this._el(btn, "div", "pf-orb-search-hit-snippet", metaParts.join(" · "));
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void (async () => {
          await bridge.insertCitation?.(item, this._citeFormat);
          this.closePopover();
          this.closeMenu();
        })();
      });
    }
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this._rippleTimer) {
      clearTimeout(this._rippleTimer);
      this._rippleTimer = null;
    }
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    if (this._morphCloseTimer) {
      clearTimeout(this._morphCloseTimer);
      this._morphCloseTimer = null;
    }
    if (this._morphFeedbackTimer) {
      clearTimeout(this._morphFeedbackTimer);
      this._morphFeedbackTimer = null;
    }
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = null;
    }
    if (this._citeTimer) {
      clearTimeout(this._citeTimer);
      this._citeTimer = null;
    }
    for (const t of this._copyFeedbackTimers) clearTimeout(t);
    this._copyFeedbackTimers = [];
    this._stopWebvpnLoginWatch();
    if (this._fetchStatusEventHandler && typeof window !== "undefined") {
      window.removeEventListener(
        "paperforge:fetch-status-changed",
        this._fetchStatusEventHandler
      );
      this._fetchStatusEventHandler = null;
    }
    this._opts.layerStack?.unregister(`${this._layerPrefix}:morph`);
    this._opts.layerStack?.unregister(`${this._layerPrefix}:popover`);
    this._opts.layerStack?.unregister(`${this._layerPrefix}:fanout`);
    this._previouslyFocusedEl = null;
    this._detachMorphCaptureKeyDown();
    this._doc.removeEventListener("keydown", this._onDocKeyDown);
    this._doc.removeEventListener("pointerdown", this._onDocPointerDown);
    this._rootEl.remove();
  }
}
