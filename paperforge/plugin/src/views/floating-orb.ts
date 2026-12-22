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
  ZoteroCollectionInfoDto,
} from "../client/paperforge-client";
import {
  renderActivityPopover,
  type ActivityPopoverProps,
  type ActivityTaskEntry,
} from "./activity-popover";
import { setPfIcon, type PfIconName } from "./icons";

const SVG_NS = "http://www.w3.org/2000/svg";

export const ORB_SVG_SIZE = 42;
export const ORB_RING_CENTER = ORB_SVG_SIZE / 2;
export const ORB_RING_RADIUS = 19;
export const ORB_RING_CIRCUMFERENCE = 2 * Math.PI * ORB_RING_RADIUS;
export const DEFAULT_FALLBACK_COLLECTION = "PaperForge Inbox";

export type OrbPopoverId = "fetch" | "queue" | "search";
export type OrbStatusTone =
  | "ready"
  | "active"
  | "warning"
  | "error"
  | "complete";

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
}

export interface FloatingOrbState {
  tasks?: ActivityTaskEntry[];
  paperCount?: number | null;
  hasAttention?: boolean;
  hasError?: boolean;
  isPdfViewActive?: boolean;
  activeDomainCollection?: string;
  defaultCollection?: string;
}

export interface FloatingOrbOptions {
  container: HTMLElement;
  isZh?: boolean | (() => boolean);
  getPaperCount?: () => number | null;
  getTasks?: () => ActivityTaskEntry[];
  hasAttention?: () => boolean;
  hasError?: () => boolean;
  isPdfViewActive?: () => boolean;
  getActiveDomainCollection?: () => string;
  getDefaultCollection?: () => string;
  getZoteroDataDir?: () => string;
  getClient?: () => PaperForgeClient | null | undefined;
  onOpenSearch?: () => void;
  onOpenPaper?: (
    docId: string,
    opts?: {
      page?: number | null;
      unitId?: string;
      pdfAnchor?: Record<string, unknown>;
    }
  ) => void;
  onToggleBilingual?: () => void;
  onOpenChrome?: () => void;
  onSyncNow?: () => void;
  onPauseAll?: () => void;
  onPauseOcr?: (jobId: string) => void;
  onResumeEmbed?: () => void;
  onRepairOcr?: () => void;
  onOpenCompanion?: () => void;
  onOpenHub?: () => void;
  onOpenSettings?: (moduleId?: string) => void;
  onFetchComplete?: (query: string, res: NativeFetchRunDto) => void;
  onSaveDefaultCollection?: (collection: string) => void;
  getActivityProps?: () => Partial<ActivityPopoverProps>;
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

  // BibTeX entries: prefer DOI per record, fallback to title
  if (/@[a-zA-Z]+\s*\{/.test(text)) {
    const blocks = text.split(/(?=@[a-zA-Z]+\s*\{)/);
    for (const block of blocks) {
      if (!block.trim()) continue;
      const doiMatch = block.match(/\bdoi\s*=\s*[{"]([^}"]+)[}"]/i);
      if (doiMatch?.[1]) {
        push(doiMatch[1]);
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

function classifyFetchOutcome(res: NativeFetchRunDto | null): {
  stage: OrbFetchQueueItem["stage"];
  source: string;
  statusTextZh: string;
  statusTextEn: string;
  title?: string;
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
  ).toUpperCase();
  const rawSource = String(
    fetchObj.source ?? fetchObj.provider ?? fetchObj.channel ?? ""
  ).trim();
  const sourceLabel =
    rawSource || (rawStatus.includes("CHROME") ? "Chrome 机构" : "PMC OA");
  const title =
    typeof fetchObj.title === "string" && fetchObj.title.trim()
      ? fetchObj.title.trim()
      : undefined;

  if (
    rawStatus === "NEEDS_LOGIN" ||
    rawStatus === "LOGIN_REQUIRED" ||
    rawStatus === "BLOCKED_BY_HOST" ||
    fetchObj.needs_login === true
  ) {
    return {
      stage: "needs_login",
      source: rawSource || "Chrome 机构",
      statusTextZh: "需登录 → 打开 Chrome",
      statusTextEn: "Sign in → Open Chrome",
      title,
    };
  }

  if (
    rawStatus === "FAILED" ||
    rawStatus === "ERROR" ||
    rawStatus === "PAYWALL" ||
    rawStatus === "NOT_FOUND" ||
    fetchObj.ok === false
  ) {
    const errText =
      typeof fetchObj.error === "string" && fetchObj.error.trim()
        ? fetchObj.error.trim()
        : "";
    return {
      stage: "failed",
      source: sourceLabel,
      statusTextZh: errText || "抓取未通过",
      statusTextEn: errText || "Fetch failed",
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
  private _idleHaloEl: SVGCircleElement;
  private _trackEl: SVGCircleElement;
  private _arcEl: SVGCircleElement;
  private _tipEl: SVGCircleElement;
  private _rippleEl: SVGCircleElement;
  private _statusDotEl: HTMLElement;
  private _iconSlotEl: HTMLElement;
  private _pctLabelEl: HTMLElement;
  private _hoverPeekEl: HTMLElement;
  private _hoverPeekDotEl: HTMLElement;
  private _hoverPeekTextEl: HTMLElement;
  private _fanoutEl: HTMLElement;
  private _fanoutSignature = "";
  private _fanoutButtons: Array<{
    id: "search" | "fetch" | "queue" | "bilingual";
    btn: HTMLButtonElement;
  }> = [];
  private _popoverEl: HTMLElement;
  private _gradIdLight: string;
  private _gradIdDark: string;

  private _state: FloatingOrbState = {};
  private _isOpen = false;
  private _isPeeking = false;
  private _activePopover: OrbPopoverId | null = null;
  private _hadActiveTasks = false;
  private _lastPct = 0;
  private _rippleTimer: ReturnType<typeof setTimeout> | null = null;
  private _searchTimer: ReturnType<typeof setTimeout> | null = null;
  private _destroyed = false;

  // Fetch drawer state
  private _fetchQueue: OrbFetchQueueItem[] = [];
  private _fetchCollections: ZoteroCollectionInfoDto[] = [];
  private _fetchSelectedCollection = "";
  private _chromeSessionReady: boolean | null = null;
  private _fetchAvailable: boolean | null = null;
  private _fetchMetaLoaded = false;
  private _fetchMetaInFlight = false;
  private _fetchInputEl: HTMLTextAreaElement | null = null;
  private _fetchCollectionSelectEl: HTMLSelectElement | null = null;
  private _fetchQueueEl: HTMLElement | null = null;
  private _fetchChromeMetaEl: HTMLElement | null = null;
  private _fetchRunningCount = 0;

  // Search drawer state
  private _searchInputEl: HTMLInputElement | null = null;
  private _searchMetaEl: HTMLElement | null = null;
  private _searchResultsEl: HTMLElement | null = null;

  private _onDocKeyDown: (ev: KeyboardEvent) => void;
  private _onDocPointerDown: (ev: Event) => void;

  constructor(opts: FloatingOrbOptions) {
    this._opts = opts;
    this._doc = opts.container.ownerDocument || document;
    orbInstanceSeq += 1;
    this._gradIdLight = `pf-orb-grad-light-${orbInstanceSeq}`;
    this._gradIdDark = `pf-orb-grad-dark-${orbInstanceSeq}`;

    // Root container
    this._rootEl = this._doc.createElement("div");
    this._rootEl.className = "pf-orb-root";
    this._rootEl.setAttribute("data-pf-testid", "floating-orb-root");

    // Hover peek pill (glides LEFT of the orb)
    this._hoverPeekEl = this._doc.createElement("div");
    this._hoverPeekEl.className = "pf-orb-hover-peek";
    this._hoverPeekEl.setAttribute("data-pf-testid", "floating-orb-hover-peek");
    this._hoverPeekEl.setAttribute("aria-hidden", "true");
    this._hoverPeekDotEl = this._doc.createElement("span");
    this._hoverPeekDotEl.className = "pf-orb-peek-dot";
    this._hoverPeekTextEl = this._doc.createElement("span");
    this._hoverPeekTextEl.className = "pf-orb-peek-text pf-tnum";
    this._hoverPeekEl.appendChild(this._hoverPeekDotEl);
    this._hoverPeekEl.appendChild(this._hoverPeekTextEl);
    this._rootEl.appendChild(this._hoverPeekEl);

    // Popover container (glides LEFT of the orb, mutually exclusive)
    this._popoverEl = this._doc.createElement("div");
    this._popoverEl.className = "pf-orb-popover";
    this._popoverEl.setAttribute("data-pf-testid", "floating-orb-popover");
    this._popoverEl.hidden = true;
    this._rootEl.appendChild(this._popoverEl);

    // Upward staggered Fan-Out menu
    this._fanoutEl = this._doc.createElement("div");
    this._fanoutEl.className = "pf-orb-fanout";
    this._fanoutEl.setAttribute("role", "menu");
    this._fanoutEl.setAttribute("data-pf-testid", "floating-orb-fanout");
    this._fanoutEl.setAttribute("aria-hidden", "true");
    this._rootEl.appendChild(this._fanoutEl);

    // Anchor wrapper for 42×42 SVG ring + 38×38 frosted orb button
    const anchor = this._doc.createElement("div");
    anchor.className = "pf-orb-anchor";
    this._rootEl.appendChild(anchor);

    // SVG Precision Halo Ring (42×42)
    this._svgEl = this._doc.createElementNS(SVG_NS, "svg") as SVGSVGElement;
    this._svgEl.setAttribute("class", "pf-orb-halo-svg");
    this._svgEl.setAttribute("viewBox", `0 0 ${ORB_SVG_SIZE} ${ORB_SVG_SIZE}`);
    this._svgEl.setAttribute("width", String(ORB_SVG_SIZE));
    this._svgEl.setAttribute("height", String(ORB_SVG_SIZE));
    this._svgEl.setAttribute("aria-hidden", "true");
    this._svgEl.setAttribute("data-pf-testid", "floating-orb-halo");

    const defs = this._doc.createElementNS(SVG_NS, "defs");
    defs.appendChild(
      this._createGradient(this._gradIdLight, "#7c5cff", "#a78bfa")
    );
    defs.appendChild(
      this._createGradient(this._gradIdDark, "#9378ff", "#c4b5fd")
    );
    this._svgEl.appendChild(defs);

    // Completion ripple ring (600ms emerald pulse)
    this._rippleEl = this._createCircle("pf-orb-ripple", ORB_RING_RADIUS);
    this._rippleEl.setAttribute("fill", "none");
    this._svgEl.appendChild(this._rippleEl);

    // Idle ultra-subtle breathing halo
    this._idleHaloEl = this._createCircle("pf-orb-halo-idle", ORB_RING_RADIUS);
    this._idleHaloEl.setAttribute("fill", "none");
    this._svgEl.appendChild(this._idleHaloEl);

    // Track ring
    this._trackEl = this._createCircle("pf-orb-halo-track", ORB_RING_RADIUS);
    this._trackEl.setAttribute("fill", "none");
    this._svgEl.appendChild(this._trackEl);

    // Dual-tone rounded gradient progress arc
    this._arcEl = this._createCircle("pf-orb-halo-arc", ORB_RING_RADIUS);
    this._arcEl.setAttribute("fill", "none");
    this._arcEl.setAttribute("stroke-linecap", "round");
    this._arcEl.setAttribute("stroke", `url(#${this._gradIdLight})`);
    this._arcEl.setAttribute(
      "transform",
      `rotate(-90 ${ORB_RING_CENTER} ${ORB_RING_CENTER})`
    );
    this._arcEl.setAttribute(
      "stroke-dasharray",
      String(ORB_RING_CIRCUMFERENCE)
    );
    this._arcEl.setAttribute(
      "stroke-dashoffset",
      String(ORB_RING_CIRCUMFERENCE)
    );
    this._arcEl.setAttribute("data-pf-testid", "floating-orb-halo-arc");
    this._svgEl.appendChild(this._arcEl);

    // Glowing tip dot positioned along arc angle
    this._tipEl = this._doc.createElementNS(
      SVG_NS,
      "circle"
    ) as SVGCircleElement;
    this._tipEl.setAttribute("class", "pf-orb-halo-tip");
    this._tipEl.setAttribute("r", "2.2");
    this._tipEl.setAttribute("cx", String(ORB_RING_CENTER));
    this._tipEl.setAttribute("cy", String(ORB_RING_CENTER - ORB_RING_RADIUS));
    this._tipEl.setAttribute("data-pf-testid", "floating-orb-halo-tip");
    this._svgEl.appendChild(this._tipEl);

    anchor.appendChild(this._svgEl);

    // 38×38 Frosted glass button
    this._orbBtnEl = this._doc.createElement("button");
    this._orbBtnEl.type = "button";
    this._orbBtnEl.className = "pf-orb-btn";
    this._orbBtnEl.setAttribute("role", "button");
    this._orbBtnEl.setAttribute("aria-expanded", "false");
    this._orbBtnEl.setAttribute("data-pf-testid", "floating-orb-btn");

    this._iconSlotEl = this._doc.createElement("span");
    this._iconSlotEl.className = "pf-orb-icon";
    setPfIcon(this._iconSlotEl, "sparkles", 15);
    this._orbBtnEl.appendChild(this._iconSlotEl);

    this._pctLabelEl = this._doc.createElement("span");
    this._pctLabelEl.className = "pf-orb-pct pf-tnum";
    this._pctLabelEl.setAttribute("data-pf-testid", "floating-orb-pct");
    this._orbBtnEl.appendChild(this._pctLabelEl);

    this._statusDotEl = this._doc.createElement("span");
    this._statusDotEl.className = "pf-orb-status-dot";
    this._statusDotEl.setAttribute("data-pf-testid", "floating-orb-status-dot");
    this._statusDotEl.setAttribute("aria-hidden", "true");
    this._orbBtnEl.appendChild(this._statusDotEl);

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
      if (this._destroyed) return;
      if (ev.key === "Escape") {
        if (this._activePopover) {
          ev.preventDefault();
          ev.stopPropagation();
          this.closePopover();
          this._orbBtnEl.focus();
          return;
        }
        if (this._isOpen) {
          ev.preventDefault();
          ev.stopPropagation();
          this.closeMenu();
          this._orbBtnEl.focus();
        }
      } else if (
        this._isOpen &&
        !this._activePopover &&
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
      if (!this._isOpen && !this._activePopover) return;
      const target = ev.target as Node | null;
      if (target && this._rootEl.contains(target)) return;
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
    const grad = this._doc.createElementNS(
      SVG_NS,
      "linearGradient"
    ) as SVGLinearGradientElement;
    grad.setAttribute("id", id);
    grad.setAttribute("x1", "0%");
    grad.setAttribute("y1", "0%");
    grad.setAttribute("x2", "100%");
    grad.setAttribute("y2", "100%");
    const stop1 = this._doc.createElementNS(SVG_NS, "stop");
    stop1.setAttribute("offset", "0%");
    stop1.setAttribute("stop-color", c1);
    const stop2 = this._doc.createElementNS(SVG_NS, "stop");
    stop2.setAttribute("offset", "100%");
    stop2.setAttribute("stop-color", c2);
    grad.appendChild(stop1);
    grad.appendChild(stop2);
    return grad;
  }

  private _createCircle(cls: string, r: number): SVGCircleElement {
    const c = this._doc.createElementNS(SVG_NS, "circle") as SVGCircleElement;
    c.setAttribute("class", cls);
    c.setAttribute("cx", String(ORB_RING_CENTER));
    c.setAttribute("cy", String(ORB_RING_CENTER));
    c.setAttribute("r", String(r));
    return c;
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
    if (typeof this._state.isPdfViewActive === "boolean") {
      return this._state.isPdfViewActive;
    }
    return this._opts.isPdfViewActive?.() ?? false;
  }

  private _resolveDefaultCollection(): string {
    const active =
      this._state.activeDomainCollection?.trim() ||
      this._opts.getActiveDomainCollection?.()?.trim();
    if (active) return active;
    const saved =
      this._state.defaultCollection?.trim() ||
      this._opts.getDefaultCollection?.()?.trim();
    if (saved) return saved;
    return DEFAULT_FALLBACK_COLLECTION;
  }

  getElement(): HTMLElement {
    return this._rootEl;
  }

  isOpen(): boolean {
    return this._isOpen;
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

    this._rootEl.setAttribute("data-tone", tone);
    this._statusDotEl.setAttribute("data-tone", tone);
    this._rootEl.classList.toggle("is-busy", activeCount > 0);
    this._rootEl.classList.toggle(
      "is-indeterminate",
      activeCount > 0 && !hasProgress
    );

    // SVG Precision Halo Ring geometry
    const geom = computeOrbHaloGeometry(
      activeCount > 0 && hasProgress ? pct : 0
    );
    this._arcEl.setAttribute(
      "stroke",
      this._isDarkTheme()
        ? `url(#${this._gradIdDark})`
        : `url(#${this._gradIdLight})`
    );
    this._arcEl.setAttribute("stroke-dasharray", String(geom.dashArray));
    this._arcEl.setAttribute("stroke-dashoffset", String(geom.dashOffset));
    this._tipEl.setAttribute("cx", String(geom.tipX));
    this._tipEl.setAttribute("cy", String(geom.tipY));
    this._tipEl.classList.toggle("is-visible", geom.showTip);

    // Orb center icon vs tabular percentage vs × when open
    if (this._isOpen) {
      this._rootEl.classList.add("is-open");
      setPfIcon(this._iconSlotEl, "x", 15);
      this._pctLabelEl.textContent = "";
      this._pctLabelEl.classList.remove("is-visible");
    } else if (activeCount > 0 && hasProgress) {
      this._rootEl.classList.remove("is-open");
      this._pctLabelEl.textContent = `${geom.clampedPct}%`;
      this._pctLabelEl.classList.add("is-visible");
    } else {
      this._rootEl.classList.remove("is-open");
      setPfIcon(this._iconSlotEl, "sparkles", 15);
      this._pctLabelEl.textContent = "";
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
      this._renderQueuePopover();
    }
  }

  private _syncPeekVisibility(): void {
    const show = this._isPeeking && !this._isOpen && !this._activePopover;
    this._hoverPeekEl.classList.toggle("is-peeking", show);
    this._hoverPeekEl.setAttribute("aria-hidden", String(!show));
  }

  toggleMenu(): void {
    if (this._isOpen) {
      this.closePopover();
      this.closeMenu();
    } else {
      this.openMenu();
    }
  }

  openMenu(): void {
    if (this._destroyed) return;
    this._isOpen = true;
    this._isPeeking = false;
    this._fanoutEl.setAttribute("aria-hidden", "false");
    this.update();
  }

  closeMenu(): void {
    if (this._destroyed) return;
    this._isOpen = false;
    this._fanoutEl.setAttribute("aria-hidden", "true");
    this.update();
  }

  openPopover(id: OrbPopoverId): void {
    if (this._destroyed) return;
    this._isOpen = true;
    this._isPeeking = false;
    this._activePopover = id;
    this._fanoutEl.setAttribute("aria-hidden", "false");
    this._popoverEl.hidden = false;
    this._popoverEl.setAttribute("data-popover", id);
    this._rootEl.classList.add("has-popover");
    this._syncPeekVisibility();
    this.update();

    if (id === "fetch") {
      this._renderFetchPopover();
      void this._loadFetchMetadata();
      this._fetchInputEl?.focus();
    } else if (id === "queue") {
      this._renderQueuePopover();
    } else if (id === "search") {
      this._renderSearchPopover();
      this._searchInputEl?.focus();
    }
  }

  closePopover(): void {
    if (this._destroyed) return;
    this._activePopover = null;
    this._popoverEl.hidden = true;
    this._popoverEl.removeAttribute("data-popover");
    this._popoverEl.textContent = "";
    this._rootEl.classList.remove("has-popover");
    this._fetchInputEl = null;
    this._fetchCollectionSelectEl = null;
    this._fetchQueueEl = null;
    this._fetchChromeMetaEl = null;
    this._searchInputEl = null;
    this._searchMetaEl = null;
    this._searchResultsEl = null;
    this._syncFanoutState();
    this._syncPeekVisibility();
  }

  private _syncFanoutState(): void {
    const maxIdx = String(Math.max(0, this._fanoutButtons.length - 1));
    this._fanoutEl.style.setProperty("--pf-orb-stagger-max", maxIdx);
    for (const entry of this._fanoutButtons) {
      entry.btn.style.setProperty("--pf-orb-stagger-max", maxIdx);
      entry.btn.classList.toggle("is-active", this._activePopover === entry.id);
    }
  }

  private _rebuildFanout(): void {
    const zh = this._isZh();
    const showBilingual = this._effectiveIsPdfView();
    const tools: Array<{
      id: "search" | "fetch" | "queue" | "bilingual";
      icon: PfIconName;
      label: string;
      hint?: string;
      onClick: () => void;
    }> = [
      {
        id: "search",
        icon: "search",
        label: tr("orb_tool_search", zh ? "检索" : "Search"),
        hint: "⌘K",
        onClick: () => {
          if (this._opts.onOpenSearch) {
            this.closePopover();
            this.closeMenu();
            this._opts.onOpenSearch();
          } else {
            this.openPopover("search");
          }
        },
      },
      {
        id: "fetch",
        icon: "arrow-up-right",
        label: tr("orb_tool_fetch", zh ? "抓文献" : "Fetch"),
        onClick: () => this.openPopover("fetch"),
      },
      {
        id: "queue",
        icon: "refresh-cw",
        label: tr("orb_tool_queue", zh ? "同步队列" : "Queue"),
        onClick: () => this.openPopover("queue"),
      },
    ];

    if (showBilingual) {
      tools.push({
        id: "bilingual",
        icon: "columns-2",
        label: tr("orb_tool_bilingual", zh ? "双语切换" : "Bilingual"),
        onClick: () => {
          this.closePopover();
          this.closeMenu();
          this._opts.onToggleBilingual?.();
        },
      });
    }

    const signature = `${zh ? "zh" : "en"}|${showBilingual ? "1" : "0"}|${tools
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
      const btn = this._doc.createElement("button");
      btn.type = "button";
      btn.className = "pf-orb-tool-btn";
      btn.setAttribute("role", "menuitem");
      btn.setAttribute("data-pf-testid", `floating-orb-tool-${tool.id}`);
      btn.setAttribute("aria-label", tool.label);
      btn.style.setProperty("--pf-orb-stagger-idx", String(idx));
      btn.style.setProperty("--pf-orb-stagger-max", maxIdx);
      if (this._activePopover === tool.id) {
        btn.classList.add("is-active");
      }

      const tip = this._doc.createElement("span");
      tip.className = "pf-orb-tool-tip";
      tip.textContent = tool.hint ? `${tool.label} ${tool.hint}` : tool.label;
      btn.appendChild(tip);

      const circle = this._doc.createElement("span");
      circle.className = "pf-orb-tool-circle";
      setPfIcon(circle, tool.icon, 14);
      btn.appendChild(circle);

      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        tool.onClick();
      });

      this._fanoutEl.appendChild(btn);
      this._fanoutButtons.push({ id: tool.id, btn });
    });
  }

  private async _loadFetchMetadata(): Promise<void> {
    if (this._fetchMetaLoaded) {
      this._syncFetchMetaDom();
      return;
    }
    if (this._fetchMetaInFlight) return;
    const client = this._opts.getClient?.();
    if (!client) {
      this._fetchAvailable = false;
      this._chromeSessionReady = false;
      this._syncFetchMetaDom();
      return;
    }

    this._fetchMetaInFlight = true;
    try {
      const zoteroDir = this._opts.getZoteroDataDir?.()?.trim() || undefined;
      const [status, cols] = await Promise.all([
        typeof client.nativeFetchStatus === "function"
          ? client.nativeFetchStatus()
          : Promise.resolve(null),
        typeof client.nativeZoteroCollections === "function"
          ? client.nativeZoteroCollections(zoteroDir)
          : Promise.resolve(null),
      ]);
      if (this._destroyed) return;

      if (status) {
        this._fetchAvailable = status.available;
        this._chromeSessionReady = status.chrome_session_ready === true;
      } else {
        this._fetchAvailable = false;
        this._chromeSessionReady = false;
      }

      if (cols && Array.isArray(cols.collections)) {
        this._fetchCollections = cols.collections;
      }
      if (!this._fetchSelectedCollection) {
        this._fetchSelectedCollection = this._resolveDefaultCollection();
      }
      // Only latch permanently once status & non-empty collections actually loaded,
      // so cold-start races retry cleanly on the next popover open.
      if (
        status &&
        cols &&
        Array.isArray(cols.collections) &&
        cols.collections.length > 0
      ) {
        this._fetchMetaLoaded = true;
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
      const dot = this._doc.createElement("span");
      dot.className = "pf-orb-chrome-dot";
      const label = this._doc.createElement("span");
      if (this._fetchAvailable === false) {
        dot.setAttribute("data-tone", "warning");
        label.textContent = zh ? "抓取组件未安装" : "Fetch not installed";
      } else if (this._chromeSessionReady) {
        dot.setAttribute("data-tone", "ready");
        label.textContent = zh ? "Chrome 会话就绪" : "Chrome ready";
      } else if (this._chromeSessionReady === false) {
        dot.setAttribute("data-tone", "warning");
        label.textContent = zh ? "Chrome 需登录" : "Chrome sign-in";
      } else {
        dot.setAttribute("data-tone", "idle");
        label.textContent = zh ? "检测 Chrome…" : "Checking Chrome…";
      }
      this._fetchChromeMetaEl.appendChild(dot);
      this._fetchChromeMetaEl.appendChild(label);
    }

    const sel = this._fetchCollectionSelectEl;
    if (sel) {
      const desired =
        this._fetchSelectedCollection || this._resolveDefaultCollection();
      sel.textContent = "";
      const names = new Set<string>();
      const addOpt = (val: string, text: string) => {
        if (!val || names.has(val)) return;
        names.add(val);
        const opt = this._doc.createElement("option");
        opt.value = val;
        opt.textContent = text;
        sel.appendChild(opt);
      };

      // Pre-selected target comes first if not present in Zotero snapshot yet
      for (const c of this._fetchCollections) {
        const display = c.path || c.name;
        const cnt =
          c.item_count ??
          (c as { paper_count?: number; count?: number }).paper_count ??
          (c as { count?: number }).count;
        addOpt(
          display,
          typeof cnt === "number" ? `${display} (${cnt})` : display
        );
      }
      if (!names.has(desired)) {
        addOpt(desired, desired);
      }
      if (!names.has(DEFAULT_FALLBACK_COLLECTION)) {
        addOpt(DEFAULT_FALLBACK_COLLECTION, DEFAULT_FALLBACK_COLLECTION);
      }
      sel.value = desired;
      this._fetchSelectedCollection = sel.value;
    }
  }

  private _renderFetchPopover(): void {
    const zh = this._isZh();
    this._popoverEl.textContent = "";
    this._popoverEl.setAttribute(
      "data-pf-testid",
      "floating-orb-fetch-popover"
    );

    const card = this._doc.createElement("div");
    card.className = "pf-orb-drawer pf-orb-fetch-drawer";
    this._popoverEl.appendChild(card);

    // Header
    const header = this._doc.createElement("div");
    header.className = "pf-orb-drawer-header";
    const title = this._doc.createElement("span");
    title.className = "pf-orb-drawer-title";
    title.textContent = tr("orb_fetch_title", zh ? "抓文献" : "Fetch Papers");
    header.appendChild(title);

    this._fetchChromeMetaEl = this._doc.createElement("span");
    this._fetchChromeMetaEl.className = "pf-orb-chrome-status";
    this._fetchChromeMetaEl.setAttribute(
      "data-pf-testid",
      "floating-orb-chrome-status"
    );
    header.appendChild(this._fetchChromeMetaEl);
    card.appendChild(header);

    // Smart single input (supports multi-line batch paste + .bib/.ris file drop)
    const inputWrap = this._doc.createElement("div");
    inputWrap.className = "pf-orb-fetch-input-row";
    const input = this._doc.createElement("textarea");
    input.className = "pf-orb-fetch-input";
    input.rows = 1;
    input.placeholder = tr(
      "orb_fetch_placeholder",
      zh
        ? "粘贴 DOI、PMID、标题、链接或拖入 .bib…"
        : "Paste DOI, PMID, title, URL, or drop .bib…"
    );
    input.setAttribute("data-pf-testid", "floating-orb-fetch-input");
    this._fetchInputEl = input;

    const submitBtn = this._doc.createElement("button");
    submitBtn.type = "button";
    submitBtn.className = "pf-orb-fetch-submit";
    submitBtn.textContent = tr("orb_fetch_submit", zh ? "抓取" : "Fetch");
    submitBtn.setAttribute("data-pf-testid", "floating-orb-fetch-submit");

    const triggerSubmit = () => {
      const raw = input.value;
      const entries = parseFetchInputEntries(raw);
      if (entries.length === 0) return;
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

    // Drag-and-drop .bib / .ris / .txt files
    inputWrap.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      inputWrap.classList.add("is-dragover");
    });
    inputWrap.addEventListener("dragleave", () => {
      inputWrap.classList.remove("is-dragover");
    });
    inputWrap.addEventListener("drop", (ev) => {
      ev.preventDefault();
      inputWrap.classList.remove("is-dragover");
      const files = ev.dataTransfer?.files;
      if (!files || files.length === 0) return;
      const file = files[0];
      if (typeof file.text === "function") {
        void file.text().then((content) => {
          const entries = parseFetchInputEntries(content);
          if (entries.length > 0) {
            void this._dispatchFetchEntries(entries);
          }
        });
      }
    });

    inputWrap.appendChild(input);
    inputWrap.appendChild(submitBtn);
    card.appendChild(inputWrap);

    // 1-line Zotero target collection selector
    const colRow = this._doc.createElement("div");
    colRow.className = "pf-orb-fetch-col-row";
    const colLabel = this._doc.createElement("label");
    colLabel.className = "pf-orb-fetch-col-label";
    colLabel.textContent = tr(
      "orb_fetch_collection_label",
      zh ? "写回 Zotero 集合" : "Save to Zotero"
    );
    const colSelect = this._doc.createElement("select");
    colSelect.className = "pf-orb-fetch-col-select";
    colSelect.setAttribute("data-pf-testid", "floating-orb-fetch-collection");
    colSelect.addEventListener("change", () => {
      this._fetchSelectedCollection = colSelect.value;
      this._opts.onSaveDefaultCollection?.(colSelect.value);
    });
    this._fetchCollectionSelectEl = colSelect;
    colRow.appendChild(colLabel);
    colRow.appendChild(colSelect);
    card.appendChild(colRow);

    // Queue list (hairline-divided compact rows)
    const queueEl = this._doc.createElement("div");
    queueEl.className = "pf-orb-fetch-queue";
    queueEl.setAttribute("data-pf-testid", "floating-orb-fetch-queue");
    this._fetchQueueEl = queueEl;
    card.appendChild(queueEl);

    if (!this._fetchSelectedCollection) {
      this._fetchSelectedCollection = this._resolveDefaultCollection();
    }
    this._syncFetchMetaDom();
    this._renderFetchQueueRows();
  }

  private _renderFetchQueueRows(): void {
    const queueEl = this._fetchQueueEl;
    if (!queueEl) return;
    const zh = this._isZh();
    queueEl.textContent = "";

    if (this._fetchQueue.length === 0) {
      const empty = this._doc.createElement("div");
      empty.className = "pf-orb-empty";
      empty.textContent = zh
        ? "输入 DOI / PMID / 标题即可通过 Chrome 抓取并写回 Zotero"
        : "Enter DOI, PMID, or title to fetch via Chrome into Zotero";
      queueEl.appendChild(empty);
      return;
    }

    for (const item of this._fetchQueue) {
      const row = this._doc.createElement("div");
      row.className = "pf-orb-fetch-row";
      row.setAttribute("data-stage", item.stage);

      const line1 = this._doc.createElement("div");
      line1.className = "pf-orb-fetch-row-top";
      const titleEl = this._doc.createElement("span");
      titleEl.className = "pf-orb-fetch-row-title";
      titleEl.textContent = item.title;
      titleEl.title = item.query;
      const srcEl = this._doc.createElement("span");
      srcEl.className = "pf-orb-fetch-row-source";
      srcEl.textContent = item.source;
      line1.appendChild(titleEl);
      line1.appendChild(srcEl);
      row.appendChild(line1);

      const line2 = this._doc.createElement("div");
      line2.className = "pf-orb-fetch-row-meta";
      const dot = this._doc.createElement("span");
      dot.className = "pf-orb-row-dot";
      dot.setAttribute(
        "data-tone",
        item.stage === "done"
          ? "ready"
          : item.stage === "needs_login"
            ? "warning"
            : item.stage === "failed"
              ? "error"
              : "active"
      );
      const statusSpan = this._doc.createElement("span");
      statusSpan.className = "pf-orb-fetch-row-stage pf-tnum";
      statusSpan.textContent =
        item.statusText ||
        (item.stage === "searching"
          ? zh
            ? "检索中"
            : "Searching"
          : item.stage === "downloading"
            ? zh
              ? "下载中"
              : "Downloading"
            : item.stage === "done"
              ? zh
                ? "已写回 Zotero · 已入库"
                : "Saved to Zotero · Indexed"
              : item.stage === "needs_login"
                ? zh
                  ? "需登录"
                  : "Sign in required"
                : zh
                  ? "抓取失败"
                  : "Failed");
      line2.appendChild(dot);
      line2.appendChild(statusSpan);

      if (item.stage === "needs_login" && this._opts.onOpenChrome) {
        const chromeBtn = this._doc.createElement("button");
        chromeBtn.type = "button";
        chromeBtn.className = "pf-orb-inline-link";
        chromeBtn.textContent = zh ? "打开 Chrome" : "Open Chrome";
        chromeBtn.addEventListener("click", () => this._opts.onOpenChrome?.());
        line2.appendChild(chromeBtn);
      }

      row.appendChild(line2);
      queueEl.appendChild(row);
    }
  }

  private async _dispatchFetchEntries(entries: string[]): Promise<void> {
    const zh = this._isZh();
    const targetCollection =
      this._fetchCollectionSelectEl?.value ||
      this._fetchSelectedCollection ||
      this._resolveDefaultCollection();
    const client = this._opts.getClient?.();

    const items: OrbFetchQueueItem[] = entries.map((q, idx) => ({
      id: `fetch-${Date.now()}-${idx}`,
      query: q,
      title: q,
      source: "Chrome",
      stage: "searching",
      statusText: zh ? "检索中…" : "Searching…",
      zoteroCollection: targetCollection,
    }));

    this._fetchQueue = [...items, ...this._fetchQueue].slice(0, 20);
    this._fetchRunningCount += items.length;
    this._renderFetchQueueRows();
    this.update();

    for (const item of items) {
      if (this._destroyed) break;
      item.stage = "downloading";
      item.statusText = zh ? "下载中…" : "Downloading…";
      this._renderFetchQueueRows();

      let res: NativeFetchRunDto | null = null;
      if (client && typeof client.nativeFetchRun === "function") {
        res = await client.nativeFetchRun(item.query, {
          zoteroCollection: targetCollection,
          autoSync: true,
        });
      }
      if (this._destroyed) break;

      const classified = classifyFetchOutcome(res);
      item.stage = classified.stage;
      item.source = classified.source;
      if (classified.title) item.title = classified.title;
      item.statusText = zh ? classified.statusTextZh : classified.statusTextEn;

      this._fetchRunningCount = Math.max(0, this._fetchRunningCount - 1);
      if (res && classified.stage === "done") {
        this._opts.onFetchComplete?.(item.query, res);
      }
      this._renderFetchQueueRows();
      this.update();
    }
  }

  private _renderQueuePopover(): void {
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
    });
  }

  private _renderSearchPopover(): void {
    const zh = this._isZh();
    this._popoverEl.textContent = "";
    this._popoverEl.setAttribute(
      "data-pf-testid",
      "floating-orb-search-popover"
    );

    const card = this._doc.createElement("div");
    card.className = "pf-orb-drawer pf-orb-search-drawer";
    this._popoverEl.appendChild(card);

    const inputRow = this._doc.createElement("div");
    inputRow.className = "pf-orb-search-input-row";
    const iconEl = this._doc.createElement("span");
    iconEl.className = "pf-orb-search-icon";
    setPfIcon(iconEl, "search", 14);
    const input = this._doc.createElement("input");
    input.type = "search";
    input.className = "pf-orb-search-input";
    input.placeholder = tr(
      "orb_search_placeholder",
      zh ? "检索全文、图表或结论…" : "Search papers, figures, or quotes…"
    );
    input.setAttribute("data-pf-testid", "floating-orb-search-input");
    this._searchInputEl = input;

    const meta = this._doc.createElement("span");
    meta.className = "pf-orb-search-meta pf-tnum";
    this._searchMetaEl = meta;

    inputRow.appendChild(iconEl);
    inputRow.appendChild(input);
    inputRow.appendChild(meta);
    card.appendChild(inputRow);

    const results = this._doc.createElement("div");
    results.className = "pf-orb-search-results";
    results.setAttribute("data-pf-testid", "floating-orb-search-results");
    this._searchResultsEl = results;
    card.appendChild(results);

    input.addEventListener("input", () => {
      if (this._searchTimer) clearTimeout(this._searchTimer);
      const q = input.value.trim();
      if (!q) {
        results.textContent = "";
        meta.textContent = "";
        return;
      }
      this._searchTimer = setTimeout(() => {
        void this._runInlineSearch(q);
      }, 60);
    });
  }

  private async _runInlineSearch(query: string): Promise<void> {
    const zh = this._isZh();
    const client = this._opts.getClient?.();
    const resultsEl = this._searchResultsEl;
    const metaEl = this._searchMetaEl;
    if (
      !resultsEl ||
      !client ||
      typeof client.nativeEmbedSearch !== "function"
    ) {
      return;
    }

    const res = await client.nativeEmbedSearch(query, {
      mode: "hybrid",
      limit: 8,
    });
    if (this._destroyed || !this._searchResultsEl) return;

    if (metaEl) {
      if (res && typeof res.duration_ms === "number") {
        metaEl.textContent = `${res.duration_ms.toFixed(1)} ms`;
      } else if (res && typeof res.duration_us === "number") {
        metaEl.textContent = `${(res.duration_us / 1000).toFixed(1)} ms`;
      } else {
        metaEl.textContent = "";
      }
    }

    resultsEl.textContent = "";
    const hits: NativeEmbedHitDto[] = res?.hits ?? [];
    if (hits.length === 0) {
      const empty = this._doc.createElement("div");
      empty.className = "pf-orb-empty";
      empty.textContent = zh ? "无匹配结果" : "No matches";
      resultsEl.appendChild(empty);
      return;
    }

    for (const hit of hits) {
      const btn = this._doc.createElement("button");
      btn.type = "button";
      btn.className = "pf-orb-search-hit";
      const metaObj = hit.metadata ?? {};
      const titleText =
        typeof metaObj.title === "string" && metaObj.title.trim()
          ? metaObj.title.trim()
          : hit.doc_id;
      const top = this._doc.createElement("div");
      top.className = "pf-orb-search-hit-top";
      const tEl = this._doc.createElement("span");
      tEl.className = "pf-orb-search-hit-title";
      tEl.textContent = titleText;
      const pEl = this._doc.createElement("span");
      pEl.className = "pf-orb-search-hit-page pf-tnum";
      pEl.textContent =
        typeof hit.page === "number" && hit.page > 0 ? `p.${hit.page}` : "";
      top.appendChild(tEl);
      top.appendChild(pEl);

      const snip = this._doc.createElement("div");
      snip.className = "pf-orb-search-hit-snippet";
      snip.textContent = hit.text.slice(0, 110);

      btn.appendChild(top);
      btn.appendChild(snip);
      btn.addEventListener("click", () => {
        const pdfAnchor =
          typeof hit.page === "number" && hit.page > 0
            ? {
                page: hit.page,
                anchor_id: hit.unit_id || hit.block_id || "",
                block_id: hit.block_id ?? "",
              }
            : undefined;
        this._opts.onOpenPaper?.(hit.doc_id, {
          page: hit.page ?? null,
          unitId: hit.unit_id,
          pdfAnchor,
        });
        this.closePopover();
        this.closeMenu();
      });
      resultsEl.appendChild(btn);
    }
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this._rippleTimer) {
      clearTimeout(this._rippleTimer);
      this._rippleTimer = null;
    }
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = null;
    }
    this._doc.removeEventListener("keydown", this._onDocKeyDown);
    this._doc.removeEventListener("pointerdown", this._onDocPointerDown);
    this._rootEl.remove();
  }
}
