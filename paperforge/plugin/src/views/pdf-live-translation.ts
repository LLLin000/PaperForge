/**
 * PaperForge — Publication-Grade Dual-PDF Translation Layer
 *
 * Replaces HTML-div translation overlays with real `PaperForge-trans`
 * (`translated.<lang>.pdf`) rendering via the exact same PDF.js runtime used
 * by `PaperForgePdfView`:
 *   - "original": hides all translated canvases (0 ms)
 *   - "translated": stacks `.pf-trans-pdf-canvas` right above each source page
 *     canvas (and below text/highlight/grounding layers). Holding `Alt` sets
 *     `data-alt-reveal="true"` to peek the original English page underneath.
 *   - "side_by_side": renders the real translated PDF pages inside
 *     `.pf-trans-sbs-scroll` alongside the source PDF with bidirectional
 *     scroll-ratio synchronization.
 *
 * Legacy mode values ("overlay", "bilingual") normalize cleanly to "translated"
 * so persisted settings and external triggers keep working seamlessly.
 */

import * as fs from "fs";
import { getActiveLang } from "../i18n";
import { LAYER_PRIORITY, type LayerStack } from "../uikit/layer-stack";
import { extractPageImagePreserveRects } from "./pdf-dark-mode";

const MAX_CACHED_DOCS = 4;

export type LiveTransMode = "original" | "translated" | "side_by_side";

export const LIVE_TRANS_MODES: ReadonlyArray<{
  id: LiveTransMode;
  icon: "file-text" | "layers" | "columns-2";
  labelZh: string;
  labelEn: string;
  tooltipZh: string;
  tooltipEn: string;
}> = [
  {
    id: "original",
    icon: "file-text",
    labelZh: "原文",
    labelEn: "Original",
    tooltipZh: "原文 (Original)",
    tooltipEn: "Original PDF",
  },
  {
    id: "translated",
    icon: "layers",
    labelZh: "译文",
    labelEn: "Translated",
    tooltipZh: "原位译文 · 按住 Alt 预览原文",
    tooltipEn: "Translated · Hold Alt to peek original",
  },
  {
    id: "side_by_side",
    icon: "columns-2",
    labelZh: "并排",
    labelEn: "Side-by-Side",
    tooltipZh: "对照并排 (Side-by-Side)",
    tooltipEn: "Side-by-Side (Original | Translated)",
  },
];

export function normalizeLiveTransMode(raw: unknown): LiveTransMode {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "side_by_side") return "side_by_side";
  if (s === "translated" || s === "overlay" || s === "bilingual") {
    return "translated";
  }
  return "original";
}

export interface TransPdfViewportLike {
  width: number;
  height: number;
}

export interface TransPdfRenderTaskLike {
  promise: Promise<unknown>;
  cancel?: () => void;
}

export interface TransPdfPageLike {
  getViewport: (opts: {
    scale: number;
  }) => TransPdfViewportLike & { transform?: number[] };
  render: (opts: {
    canvasContext: CanvasRenderingContext2D;
    viewport: TransPdfViewportLike;
    transform?: number[];
  }) => TransPdfRenderTaskLike;
  getTextContent?: () => Promise<unknown>;
  getOperatorList?: () => Promise<{
    fnArray: ArrayLike<number>;
    argsArray: ArrayLike<unknown>;
  }>;
}

export interface TransPdfDocumentLike {
  numPages: number;
  getPage: (pageNumber: number) => Promise<TransPdfPageLike>;
  destroy?: () => Promise<void> | void;
}

export interface TransPdfResultLike {
  cached?: boolean;
  paper_key?: string;
  target_lang?: string;
  pdf_path?: string;
  size_bytes?: number;
}

export type TransPaperStatusState =
  | "none"
  | "queued"
  | "translating"
  | "done"
  | "failed"
  | "stale";

export interface TransPaperStatusLike {
  status: TransPaperStatusState;
  paper_key: string;
  target_lang: string;
  cache_path?: string;
  cache_bytes?: number;
  has_trans_bin: boolean;
  has_api_key: boolean;
  page_count?: number;
  job_id?: string;
  progress_pct?: number;
  stage?: string;
  error?: string;
  cache_incomplete?: boolean;
  missing_units?: number;
  tasks_hit?: number;
  tasks_total?: number;
  has_ocr_bundle?: boolean;
  ocr_bundle_missing?: boolean;
}

export interface TransPdfClient {
  nativeTransPaperStatus?: (opts: {
    paperKey: string;
    pdfPath?: string;
    targetLang?: string;
  }) => Promise<TransPaperStatusLike | null>;
  nativeTransStart?: (opts: {
    paperKey: string;
    pdfPath?: string;
    targetLang?: string;
    sourceLang?: string;
    force?: boolean;
  }) => Promise<{
    job_id: string;
    status: "queued" | "translating";
    paper_key: string;
    target_lang: string;
  } | null>;
  nativeTransRender?: (opts: {
    paperKey: string;
    pdfPath?: string;
    targetLang?: string;
    sourceLang?: string;
  }) => Promise<{
    paper_key: string;
    target_lang: string;
    pdf_bytes: Uint8Array;
    bytes: number;
    cache_bytes?: number;
    elapsed_ms?: number;
    source?: string;
    cache_incomplete?: boolean;
    missing_units?: number;
    tasks_hit?: number;
    tasks_total?: number;
  } | null>;
  daemonCancelJob?: (
    jobId: string
  ) => Promise<{ ok: boolean; status?: string; reason?: string }>;
  nativeTransPdf?: (opts: {
    paperKey: string;
    pdfPath?: string;
    targetLang?: string;
    force?: boolean;
  }) => Promise<TransPdfResultLike | null>;
}

export type TransPdfLoader = (opts: {
  paperKey: string;
  pdfPath?: string;
  targetLang: string;
}) => Promise<{ pdfPath: string; doc: TransPdfDocumentLike } | null>;

export interface PdfLiveTranslationOptions {
  initialMode?: LiveTransMode | string;
  targetLang?: string;
  isZh?: boolean | (() => boolean);
  maxCanvasPixels?: number;
  layerStack?: LayerStack | null;
  getLayerStack?: () => LayerStack | null;
  getCurrentRenderContext?: () => {
    visiblePages: number[];
    scale: number;
  } | null;
  onModeChange?: (mode: LiveTransMode, prevMode: LiveTransMode) => void;
  onCanvasRendered?: (
    canvas: HTMLCanvasElement,
    pageNumber: number,
    imageRects?: number[][]
  ) => void;
  onScrollPage?: (pageNumber: number) => void;
  onStatusChange?: (status: {
    state: "idle" | "loading" | "ready" | "error";
    message?: string;
  }) => void;
}

const DEFAULT_MAX_CANVAS_PIXELS = 3_600_000;

interface CachedTransDocEntry {
  pdfPath: string;
  doc: TransPdfDocumentLike;
}

function createEl(
  doc: Document,
  tag: string,
  cls: string,
  text?: string
): HTMLElement {
  const el = doc.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

function getDevicePixelRatio(el: HTMLElement): number {
  const win = el.ownerDocument?.defaultView;
  const raw = Number(win?.devicePixelRatio ?? 1);
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 2) : 1;
}

function computeCanvasBacking(
  viewport: TransPdfViewportLike,
  rawDpr: number,
  maxPixels: number
): { dpr: number; pxW: number; pxH: number } {
  const baseW = Math.max(1, viewport.width || 1);
  const baseH = Math.max(1, viewport.height || 1);
  const budgetDpr = Math.sqrt(maxPixels / (baseW * baseH));
  const dpr = Math.max(0.5, Math.min(rawDpr, budgetDpr));
  const pxW = Math.max(1, Math.min(Math.floor(baseW * dpr), maxPixels));
  const pxH = Math.max(
    1,
    Math.min(Math.floor(baseH * dpr), Math.floor(maxPixels / pxW))
  );
  return { dpr, pxW, pxH };
}

export function openTransSettings(app: unknown, plugin: unknown): void {
  const s = (
    app as {
      setting?: { open?: () => void; openTabById?: (i: string) => void };
    }
  )?.setting;
  const p = plugin as {
    _settingTab?: { activeTab?: string };
    settings?: { _navMemory?: { destination: string } };
    saveSettings?: () => Promise<void>;
  };
  if (p?._settingTab) p._settingTab.activeTab = "reading_trans";
  if (p?.settings) p.settings._navMemory = { destination: "reading_trans" };
  void p?.saveSettings?.();
  s?.open?.();
  s?.openTabById?.("paperforge");
}

export interface TransBarAction {
  label: string;
  testid: string;
  kind: "start" | "force" | "settings" | "cancel" | "dismiss";
  primary?: boolean;
}

export function buildTransConfirmModel(
  st: TransPaperStatusLike,
  opts: { isZh?: boolean; retranslate?: boolean; pageCount?: number } = {}
): { msg: string; isError?: boolean; actions: TransBarAction[] } {
  const z = opts.isZh !== false;
  const a = (
    k: TransBarAction["kind"],
    zh: string,
    en: string,
    p?: boolean
  ): TransBarAction => ({
    kind: k,
    label: z ? zh : en,
    testid: `pdf-trans-confirm-${k === "force" ? "start" : k}`,
    primary: p,
  });
  const s = a("dismiss", "暂不翻译", "Not now");
  const t = a("settings", "去设置", "Settings", true);
  if (opts.retranslate && st.status === "done")
    return {
      msg: z ? "重新翻译本篇译文？" : "Re-translate?",
      actions: [
        a("force", "重新翻译", "Re-translate", true),
        a("dismiss", "取消", "Cancel"),
      ],
    };
  if (st.status === "queued" || st.status === "translating")
    return {
      msg: `${z ? "正在排版翻译中…" : "Translating…"} ${Math.max(0, Math.min(100, Math.round(st.progress_pct ?? 0)))}%`,
      actions: [a("cancel", "取消", "Cancel")],
    };
  const mu = st.missing_units ?? 0;
  const isIncomplete = mu > 0 || Boolean(st.cache_incomplete);
  const incompleteZh =
    mu > 0
      ? `译文缓存不完整（命中 ${st.tasks_hit ?? 0}/${st.tasks_total ?? 0}，缺 ${mu} 段）`
      : "译文缓存不完整";
  const incompleteEn =
    mu > 0
      ? `Incomplete cache (${st.tasks_hit ?? 0}/${st.tasks_total ?? 0}, ${mu} missing)`
      : "Incomplete translation cache";
  if (!st.has_trans_bin)
    return {
      msg: isIncomplete
        ? z
          ? `${incompleteZh}；尚未安装翻译引擎组件`
          : `${incompleteEn}; translation engine not installed`
        : z
          ? "尚未安装翻译引擎组件"
          : "Translation engine not installed",
      actions: [t, s],
    };
  if (!st.has_api_key)
    return {
      msg: isIncomplete
        ? z
          ? `${incompleteZh}；请先配置翻译密钥后重新翻译补全`
          : `${incompleteEn}; configure translation API key first to re-translate`
        : z
          ? "尚未配置翻译服务密钥"
          : "API key missing",
      actions: [t, s],
    };
  const ocrMissing =
    st.ocr_bundle_missing === true || st.has_ocr_bundle === false;
  if (st.status === "stale") {
    const msg = ocrMissing
      ? z
        ? "缺少全文解析数据，需重新生成"
        : "Parsed full-text data missing — regenerate needed"
      : isIncomplete
        ? z
          ? `${incompleteZh}，请继续补全`
          : `${incompleteEn} — resume`
        : z
          ? "原 PDF 已更新，译文缓存已过期"
          : "Cache stale";
    return {
      msg,
      actions: [
        isIncomplete && !ocrMissing
          ? a("start", "继续补全", "Resume", true)
          : a("force", "重新翻译", "Re-translate", true),
        s,
      ],
    };
  }
  if (st.status === "failed")
    return {
      msg: `${z ? "上次翻译失败：" : "Failed: "}${st.error || (z ? "未知错误" : "Unknown")}`,
      isError: true,
      actions: [a("start", "重试翻译", "Retry", true), s],
    };
  const p = st.page_count ?? opts.pageCount;
  const rawLang = String(st.target_lang ?? "zh")
    .trim()
    .toLowerCase();
  const langNames: Record<string, { zh: string; en: string }> = {
    zh: { zh: "中文", en: "Chinese" },
    "zh-cn": { zh: "中文", en: "Chinese" },
    "zh-hans": { zh: "中文", en: "Chinese" },
    "zh-tw": { zh: "繁体中文", en: "Traditional Chinese" },
    "zh-hant": { zh: "繁体中文", en: "Traditional Chinese" },
    en: { zh: "英文", en: "English" },
    ja: { zh: "日文", en: "Japanese" },
    ko: { zh: "韩文", en: "Korean" },
    fr: { zh: "法文", en: "French" },
    de: { zh: "德文", en: "German" },
    es: { zh: "西班牙文", en: "Spanish" },
  };
  const mapped = langNames[rawLang];
  const langZh = mapped
    ? mapped.zh
    : rawLang
      ? rawLang.toUpperCase()
      : "目标语言";
  const langEn = mapped ? mapped.en : rawLang ? rawLang.toUpperCase() : "";
  return {
    msg: z
      ? `本文尚未生成${langZh}译文${p ? `（${p} 页）` : ""} · 仅存约 40 KB 缓存，不生成重复 PDF`
      : `Not translated${langEn ? ` (${langEn})` : ""}${p ? ` · ${p}p` : ""} · ~40 KB cache`,
    actions: [a("start", "开始翻译", "Translate", true), s],
  };
}

export function renderTransConfirmBar(
  bar: HTMLElement | null,
  st: TransPaperStatusLike | null,
  opts: { isZh?: boolean; retranslate?: boolean; pageCount?: number },
  onAction: (kind: TransBarAction["kind"]) => void
): void {
  if (!bar) return;
  bar.textContent = "";
  if (!st) {
    bar.classList.add("pf-is-hidden");
    bar.classList.remove("is-error");
    return;
  }
  const m = buildTransConfirmModel(st, opts);
  bar.classList.remove("pf-is-hidden");
  bar.classList.toggle("is-error", Boolean(m.isError));
  bar.appendChild(
    createEl(bar.ownerDocument, "span", "pf-trans-confirm-msg", m.msg)
  );
  const acts = createEl(bar.ownerDocument, "div", "pf-trans-confirm-actions");
  for (const a of m.actions) {
    const b = createEl(
      bar.ownerDocument,
      "button",
      `pf-trans-confirm-btn ${a.primary ? "is-primary" : "is-ghost"}`,
      a.label
    ) as HTMLButtonElement;
    b.type = "button";
    b.setAttribute("data-pf-testid", a.testid);
    b.addEventListener("click", () => onAction(a.kind));
    acts.appendChild(b);
  }
  bar.appendChild(acts);
}

/**
 * Pure in-RAM Scheme A PDF loader (falls back to legacy `nativeTransPdf` only
 * when `hasPaperStatus` is false — i.e., an older daemon without Scheme A).
 */
export async function loadTransPdfDocument(opts: {
  client?: TransPdfClient;
  paperKey: string;
  pdfPath?: string;
  targetLang: string;
  hasPaperStatus: boolean;
  getPdfJs: () => Promise<{
    getDocument: (src: { data: Uint8Array }) => { promise: Promise<unknown> };
  } | null>;
  adapter?: { readBinary?: (p: string) => Promise<ArrayBuffer> };
  onRenderMeta?: (meta: {
    cacheIncomplete?: boolean;
    missingUnits?: number;
    tasksHit?: number;
    tasksTotal?: number;
  }) => void;
}): Promise<{ pdfPath: string; doc: TransPdfDocumentLike } | null> {
  const lib = await opts.getPdfJs();
  if (!lib) return null;
  const c = opts.client;
  if (c?.nativeTransRender) {
    const r = await c.nativeTransRender({
      paperKey: opts.paperKey,
      pdfPath: opts.pdfPath,
      targetLang: opts.targetLang,
    });
    if (r?.pdf_bytes?.byteLength) {
      opts.onRenderMeta?.({
        cacheIncomplete: r.cache_incomplete,
        missingUnits: r.missing_units,
        tasksHit: r.tasks_hit,
        tasksTotal: r.tasks_total,
      });
      return {
        pdfPath: `ram://${opts.paperKey}/${opts.targetLang}`,
        doc: (await lib.getDocument({ data: r.pdf_bytes })
          .promise) as TransPdfDocumentLike,
      };
    }
    if (opts.hasPaperStatus) return null;
  }
  if (!c?.nativeTransPdf) return null;
  const res = await c.nativeTransPdf({
    paperKey: opts.paperKey,
    pdfPath: opts.pdfPath,
    targetLang: opts.targetLang,
  });
  const p = res?.pdf_path?.trim();
  const bytes = p ? await readLocalPdfBytes(p, opts.adapter) : null;
  if (!p || !bytes?.byteLength) return null;
  return {
    pdfPath: p,
    doc: (await lib.getDocument({ data: bytes })
      .promise) as TransPdfDocumentLike,
  };
}

export async function readLocalPdfBytes(
  filePath: string,
  adapter?: { readBinary?: (p: string) => Promise<ArrayBuffer> }
): Promise<Uint8Array | null> {
  try {
    const buf = await fs.promises.readFile(filePath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    if (typeof adapter?.readBinary === "function") {
      try {
        const ab = await adapter.readBinary(filePath);
        return new Uint8Array(ab);
      } catch {
        return null;
      }
    }
    return null;
  }
}

let liveTransLayerSeq = 0;

export class PdfLiveTranslationController {
  private _mode: LiveTransMode;
  private _key = "";
  private _src = "";
  private _lang: string;
  private _isZhOpt: boolean | (() => boolean) | undefined;
  private _maxPx: number;
  private _alt = false;
  private _scale = 1.25;
  private _layerPrefix = `pf-live-trans-${++liveTransLayerSeq}`;
  private _layerStackOpt: LayerStack | null = null;
  private _getLayerStack?: () => LayerStack | null;
  private _getRenderCtx?: () => {
    visiblePages: number[];
    scale: number;
  } | null;

  private _rootEl: HTMLElement | null = null;
  private _pageEls: Map<number, HTMLElement> = new Map();
  private _srcS: HTMLElement | null = null;
  private _sbH: HTMLElement | null = null;
  private _sbS: HTMLElement | null = null;
  private _sbStage: HTMLElement | null = null;
  private _sbW = new Map<number, HTMLElement>();
  private _pillEl: HTMLElement | null = null;

  private _dc = new Map<string, CachedTransDocEntry>();
  private _df = new Map<string, Promise<CachedTransDocEntry | null>>();
  private _trImgRects = new Map<string, number[][]>();
  private _ov = new Map<number, string>();
  private _sb = new Map<number, string>();
  private _ovT = new Map<number, TransPdfRenderTaskLike>();
  private _sbT = new Map<number, TransPdfRenderTaskLike>();
  private _sbInFlight = new Map<
    number,
    { sig: string; epoch: number; promise: Promise<void> }
  >();
  private _cancellingTasks = new Map<number, Promise<unknown>>();
  private _sbsLayoutRaf: number | null = null;
  private _scrollSbsRaf: number | null = null;
  private _scrollSbsTimer: ReturnType<typeof setTimeout> | null = null;
  private _pendingScrollSbsDoc: TransPdfDocumentLike | null = null;
  private _pendingScrollSbsPage = 1;
  private _lastSrcAnchorPage = 1;
  private _lastSbsAnchorPage = 1;
  private _lastSbsScaleKey = "";
  private _sbsBurstOrigin: { x: number; y: number } | null = null;
  private _ovS = new Map<number, number>();
  private _nbT: ReturnType<typeof setTimeout> | null = null;
  private _ep = 0;

  private _sH: (() => void) | null = null;
  private _bH: (() => void) | null = null;
  private _sync = false;
  private _syncSource: "src" | "sbs" | null = null;
  private _syncLockUntil = 0;
  private _syncUnlockRaf: number | null = null;
  private _syncUnlockTimer: ReturnType<typeof setTimeout> | null = null;
  private _zoomLocked = false;

  private _onM?: (mode: LiveTransMode, prevMode: LiveTransMode) => void;
  private _onR?: (
    canvas: HTMLCanvasElement,
    pageNumber: number,
    imageRects?: number[][]
  ) => void;
  private _onSp?: (pageNumber: number) => void;
  private _onS?: (status: {
    state: "idle" | "loading" | "ready" | "error";
    message?: string;
  }) => void;

  constructor(opts: PdfLiveTranslationOptions = {}) {
    this._mode = normalizeLiveTransMode(opts.initialMode ?? "original");
    this._lang = (opts.targetLang ?? "zh").trim() || "zh";
    this._isZhOpt = opts.isZh;
    this._maxPx = opts.maxCanvasPixels ?? DEFAULT_MAX_CANVAS_PIXELS;
    this._layerStackOpt = opts.layerStack ?? null;
    this._getLayerStack = opts.getLayerStack;
    this._getRenderCtx = opts.getCurrentRenderContext;
    this._onM = opts.onModeChange;
    this._onR = opts.onCanvasRendered;
    this._onSp = opts.onScrollPage;
    this._onS = opts.onStatusChange;
  }

  private get _isZh(): boolean {
    if (typeof this._isZhOpt === "function") return Boolean(this._isZhOpt());
    if (typeof this._isZhOpt === "boolean") return this._isZhOpt;
    try {
      return getActiveLang() === "zh";
    } catch {
      return true;
    }
  }

  private _resolveLayerStack(): LayerStack | null {
    return this._getLayerStack?.() ?? this._layerStackOpt;
  }

  setLayerStack(layerStack: LayerStack | null): void {
    this._layerStackOpt = layerStack;
  }

  getMode(): LiveTransMode {
    return this._mode;
  }

  getPaperKey(): string {
    return this._key;
  }

  getTargetLang(): string {
    return this._lang;
  }

  isAltRevealed(): boolean {
    return this._alt;
  }

  getCachedDocKeys(): string[] {
    return Array.from(this._dc.keys());
  }

  hasCachedDoc(paperKey = this._key, lang = this._lang): boolean {
    return this._dc.has(this._cacheKey(paperKey, lang));
  }

  invalidatePaperCache(paperKey = this._key, lang = this._lang): void {
    const key = this._cacheKey(paperKey, lang);
    const entry = this._dc.get(key);
    if (entry) {
      try {
        void entry.doc.destroy?.();
      } catch {
        // Ignore teardown failures
      }
      this._dc.delete(key);
    }
    this._df.delete(key);
    const imgPrefix = `${key}#`;
    for (const k of Array.from(this._trImgRects.keys())) {
      if (k.startsWith(imgPrefix)) this._trImgRects.delete(k);
    }
    if (key === this._cacheKey()) {
      this._ep += 1;
      this._cAll();
      this._cOv();
      this._cSb();
    }
  }

  refreshSbsFit(): void {
    if (this._mode !== "side_by_side") return;
    const entry = this._dc.get(this._cacheKey());
    if (!entry) return;
    const cur = this._sbS ? this._est(this._sbS, entry.doc.numPages) : 1;
    const pages = this._sbViewportPages(entry.doc.numPages, [cur]);
    const nextScaleKey = this._scaleKey(this._sbFit(undefined, pages[0]));
    if (
      this._sbS &&
      this._sbH?.contains(this._sbS) &&
      this._lastSbsScaleKey === nextScaleKey &&
      pages.every((p) => this._hasValidOrInFlightSbsPage(p))
    ) {
      return;
    }
    this._sbB(entry.doc);
    void this._sbP(entry.doc, pages);
  }

  setZoomSyncLocked(locked: boolean): void {
    this._zoomLocked = locked;
  }

  private _computeSbsBurstOrigin(origin?: {
    x?: number;
    y?: number;
    pageNumber?: number;
    pageRelX?: number;
    pageRelY?: number;
    relViewportX?: number;
    relViewportY?: number;
  }): { x: number; y: number } | null {
    const stage = this._sbStage;
    const scroller = this._sbS;
    if (!stage) return null;

    // 1. Prefer right stage's own matching page coordinates when available
    if (
      typeof origin?.pageNumber === "number" &&
      Number.isFinite(origin.pageNumber)
    ) {
      const wrap = this._sbW.get(Math.round(origin.pageNumber));
      if (wrap) {
        const sr = stage.getBoundingClientRect();
        const wr = wrap.getBoundingClientRect();
        const relX =
          typeof origin.pageRelX === "number" &&
          Number.isFinite(origin.pageRelX)
            ? Math.max(0, Math.min(1, origin.pageRelX))
            : 0.5;
        const relY =
          typeof origin.pageRelY === "number" &&
          Number.isFinite(origin.pageRelY)
            ? Math.max(0, Math.min(1, origin.pageRelY))
            : 0.5;
        if (sr.width > 0 && sr.height > 0 && wr.width > 0 && wr.height > 0) {
          const x = Math.max(
            0,
            Math.min(sr.width, wr.left - sr.left + relX * wr.width)
          );
          const y = Math.max(
            0,
            Math.min(sr.height, wr.top - sr.top + relY * wr.height)
          );
          return { x, y };
        }
        const ww = wrap.offsetWidth || parseFloat(wrap.style.width) || 0;
        const wh = wrap.offsetHeight || parseFloat(wrap.style.height) || 0;
        if (ww > 0 && wh > 0) {
          return {
            x: Math.max(0, (wrap.offsetLeft || 0) + relX * ww),
            y: Math.max(0, (wrap.offsetTop || 0) + relY * wh),
          };
        }
      }
    }

    // 2. Compute right stage's own viewport center / relative viewport fraction
    if (scroller) {
      const vx =
        typeof origin?.relViewportX === "number" &&
        Number.isFinite(origin.relViewportX)
          ? Math.max(0, Math.min(1, origin.relViewportX))
          : 0.5;
      const vy =
        typeof origin?.relViewportY === "number" &&
        Number.isFinite(origin.relViewportY)
          ? Math.max(0, Math.min(1, origin.relViewportY))
          : 0.5;
      const scRect = scroller.getBoundingClientRect();
      const stRect = stage.getBoundingClientRect();
      if (
        scRect.width > 0 &&
        scRect.height > 0 &&
        stRect.width > 0 &&
        stRect.height > 0
      ) {
        const cx = scRect.left + scRect.width * vx;
        const cy = scRect.top + scRect.height * vy;
        return {
          x: Math.max(0, Math.min(stRect.width, cx - stRect.left)),
          y: Math.max(0, Math.min(stRect.height, cy - stRect.top)),
        };
      }
      const viewW = scroller.clientWidth || stage.clientWidth || 0;
      const viewH = scroller.clientHeight || stage.clientHeight || 0;
      if (viewW > 0 || viewH > 0 || scroller.scrollTop > 0) {
        return {
          x: Math.max(0, scroller.scrollLeft + viewW * vx),
          y: Math.max(0, scroller.scrollTop + viewH * vy),
        };
      }
    }

    // 3. Fallback to explicit coordinates only when right scroller has no geometry
    if (
      origin &&
      typeof origin.x === "number" &&
      Number.isFinite(origin.x) &&
      typeof origin.y === "number" &&
      Number.isFinite(origin.y)
    ) {
      return { x: origin.x, y: origin.y };
    }
    return null;
  }

  previewSbsScale(
    ratio: number,
    origin?: {
      x?: number;
      y?: number;
      dx?: number;
      dy?: number;
      pageNumber?: number;
      pageRelX?: number;
      pageRelY?: number;
      relViewportX?: number;
      relViewportY?: number;
    }
  ): void {
    const stage = this._sbStage;
    if (!stage || this._mode !== "side_by_side") return;
    if (!Number.isFinite(ratio) || Math.abs(ratio - 1) < 0.001) {
      this._sbsBurstOrigin = null;
      stage.classList.remove("is-zoom-burst");
      stage.style.removeProperty("transform");
      stage.style.removeProperty("transform-origin");
      return;
    }
    stage.classList.add("is-zoom-burst");
    if (!this._sbsBurstOrigin) {
      this._sbsBurstOrigin = this._computeSbsBurstOrigin(origin);
    }
    if (this._sbsBurstOrigin) {
      stage.style.transformOrigin = `${Math.round(this._sbsBurstOrigin.x)}px ${Math.round(this._sbsBurstOrigin.y)}px`;
    }
    const dx = origin?.dx ?? 0;
    const dy = origin?.dy ?? 0;
    stage.style.transform =
      Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5
        ? `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${ratio.toFixed(4)})`
        : `scale(${ratio.toFixed(4)})`;
  }

  /** Synchronously resize right-pane page slots + lock Darkline-style page/frac scroll before crisp rerender. */
  syncSbsLayoutAndScroll(): void {
    if (this._mode !== "side_by_side") return;
    const entry = this._dc.get(this._cacheKey());
    if (!entry) return;
    this._sbB(entry.doc);
    if (this._srcS && this._sbS) {
      this._sRat(this._srcS, this._sbS);
    }
  }

  private _sbFit(page?: TransPdfPageLike, pageNumber?: number): number {
    const baseW = page
      ? Math.max(1, page.getViewport({ scale: 1 }).width)
      : 595;
    const lc =
      (pageNumber
        ? this._srcS?.querySelector<HTMLElement>(
            `.pf-pdf-page[data-page-number="${pageNumber}"] .pf-pdf-canvas`
          )
        : null) ??
      this._srcS?.querySelector<HTMLElement>(".pf-pdf-canvas") ??
      this._srcS?.querySelector<HTMLElement>(".pf-pdf-page");
    const leftW = lc ? parseFloat(lc.style.width) || lc.clientWidth || 0 : 0;
    if (leftW > 0) return leftW / baseW;
    return this._scale;
  }

  getActivePdfPath(): string | null {
    const entry = this._dc.get(this._cacheKey());
    return entry?.pdfPath ?? null;
  }

  private _cacheKey(paperKey = this._key, lang = this._lang): string {
    return `${paperKey}:${lang}`;
  }

  private _scaleKey(scale = this._scale): string {
    return `${Math.round(scale * 1000)}`;
  }

  setPaper(
    paperKey: string,
    targetLang?: string,
    sourcePdfPath?: string
  ): void {
    const nextKey = (paperKey || "").trim();
    const nextLang = (targetLang || this._lang || "zh").trim() || "zh";
    const nextSrc = (sourcePdfPath || this._src || "").trim();
    const changed = nextKey !== this._key || nextLang !== this._lang;
    this._src = nextSrc;
    if (!changed) return;
    this._key = nextKey;
    this._lang = nextLang;
    this._alt = false;
    this._lastSrcAnchorPage = 1;
    this._lastSbsAnchorPage = 1;
    this._ep += 1;
    this._cAll();
    this._cOv();
    this._cSb();
    this._noPill();
    this._syncR();
  }

  private _pagesAlreadyRenderedAtScale(
    pages: number[],
    scale: number
  ): boolean {
    const cachePrefix = this._cacheKey();
    if (this._mode === "translated") {
      const targetSig = `${cachePrefix}@${this._scaleKey(scale)}`;
      return pages.every((p) => {
        const pageEl = this._pageEls.get(p);
        const canvas = pageEl?.querySelector<HTMLCanvasElement>(
          ".pf-trans-pdf-canvas"
        );
        return Boolean(
          canvas &&
          canvas.width > 0 &&
          canvas.height > 0 &&
          this._ov.get(p) === targetSig
        );
      });
    }
    if (this._mode === "side_by_side") {
      const targetScaleKey = this._scaleKey(this._sbFit(undefined, pages[0]));
      const targetSig = `${cachePrefix}@${targetScaleKey}`;
      return pages.every((p) => {
        const wrap = this._sbW.get(p);
        const canvas = wrap?.querySelector<HTMLCanvasElement>(
          ".pf-trans-sbs-canvas"
        );
        return Boolean(
          canvas &&
          canvas.width > 0 &&
          canvas.height > 0 &&
          this._sb.get(p) === targetSig
        );
      });
    }
    return true;
  }

  setScale(scale: number, visiblePages = [1]): void {
    if (!Number.isFinite(scale) || scale <= 0) return;
    const pages = visiblePages.length ? visiblePages : [1];
    const sameScale = Math.abs(scale - this._scale) < 0.001;
    this._scale = scale;
    this.previewSbsScale(1);
    if (this._mode === "original") {
      if (!sameScale) this._cAll();
      return;
    }
    const entry = this._dc.get(this._cacheKey());
    if (!entry) {
      if (!sameScale) this._cAll();
      return;
    }
    if (sameScale && this._pagesAlreadyRenderedAtScale(pages, scale)) {
      return;
    }
    if (this._mode === "translated") {
      this._cAll();
      void this._ovP(entry.doc, pages);
    } else if (this._mode === "side_by_side") {
      this._cancelSbsLayoutRaf();
      if (this._nbT) {
        clearTimeout(this._nbT);
        this._nbT = null;
      }
      this._sbB(entry.doc);
      if (this._srcS && this._sbS) {
        this._sRat(this._srcS, this._sbS);
      }
      void this._sbP(entry.doc, pages);
    }
  }

  attachContainers(
    rootEl: HTMLElement | null,
    pageEls: Map<number, HTMLElement>,
    sbsHostEl: HTMLElement | null,
    sourceScrollEl?: HTMLElement | null
  ): void {
    if (this._srcS !== (sourceScrollEl ?? null)) {
      this._sOff();
      this._srcS = sourceScrollEl ?? null;
      this._lastSrcAnchorPage = 1;
    }
    this._rootEl = rootEl;
    this._pageEls = pageEls;
    this._sbH = sbsHostEl;
    if (this._sbH) {
      this._sbH.classList.toggle("pf-is-hidden", this._mode !== "side_by_side");
    }
    this._syncR();
    this._syncV();
    if (this._mode === "side_by_side" && this._srcS) {
      this._sOn();
    }
  }

  /**
   * Instant synchronous mode switch. When the translated PDF document is
   * already cached in memory and canvases are already rendered at the current
   * scale, flipping `original` <-> `translated` is a pure visibility toggle (<2 ms).
   */
  setMode(mode: LiveTransMode | string, opts: { notify?: boolean } = {}): void {
    const next = normalizeLiveTransMode(mode);
    const prev = this._mode;
    this._mode = next;
    if (next !== "translated") {
      if (this._alt) this._alt = false;
      if (this._nbT) {
        clearTimeout(this._nbT);
        this._nbT = null;
      }
      for (const pageNumber of Array.from(this._ovT.keys())) {
        this._cancelTask(this._ovT, pageNumber);
      }
      if (next === "side_by_side") {
        this._cOv();
      }
    }
    if (next !== "side_by_side") {
      this._cancelSbsLayoutRaf();
      for (const pageNumber of Array.from(this._sbT.keys())) {
        this._cancelTask(this._sbT, pageNumber);
      }
      this._sbInFlight.clear();
    }
    this._syncR();
    this._syncV();

    if (this._sbH) {
      if (next === "side_by_side") {
        this._sbH.classList.remove("pf-is-hidden");
        if (prev !== "side_by_side") {
          this._sbInFlight.clear();
          this._pruneInvalidSbsSignatures();
        }
        const entry = this._dc.get(this._cacheKey());
        if (entry) {
          this._sbB(entry.doc);
          const initPage =
            this._srcS && this._srcS.scrollTop > 0
              ? this._est(this._srcS, entry.doc.numPages)
              : 1;
          if (this._srcS && this._sbS && this._srcS.scrollTop > 0) {
            this._sRat(this._srcS, this._sbS);
          }
          void this._sbP(entry.doc, [initPage]);
          this._scheduleSbsPostLayout(entry.doc, [initPage]);
        }
        this._sOn();
      } else {
        this._sbH.classList.add("pf-is-hidden");
        this._sOff();
      }
    }

    if (next === "original") {
      this._noPill();
    } else if (next === "translated") {
      const entry = this._dc.get(this._cacheKey());
      if (entry) {
        void this._ovP(entry.doc, [1]);
      }
    }

    if (opts.notify !== false && prev !== next) {
      this._onM?.(next, prev);
    }
  }

  /**
   * Hold `Alt` to peek original English PDF directly beneath the translated
   * PDF canvas (opacity fades smoothly to 0).
   */
  setAltReveal(revealed: boolean): void {
    const next = Boolean(revealed);
    if (this._alt === next) return;
    this._alt = next;
    this._syncR();
    this._syncV();
  }

  attachAltKeyListeners(target: Window | HTMLElement): () => void {
    const onKeyDown = (ev: Event) => {
      const ke = ev as KeyboardEvent;
      if (ke.key === "Alt" && this._mode === "translated") {
        this.setAltReveal(true);
      }
    };
    const onKeyUp = (ev: Event) => {
      const ke = ev as KeyboardEvent;
      if (ke.key === "Alt") {
        this.setAltReveal(false);
      }
    };
    const onBlur = () => {
      if (this._alt) this.setAltReveal(false);
    };
    target.addEventListener("keydown", onKeyDown);
    target.addEventListener("keyup", onKeyUp);
    target.addEventListener("blur", onBlur);
    return () => {
      target.removeEventListener("keydown", onKeyDown);
      target.removeEventListener("keyup", onKeyUp);
      target.removeEventListener("blur", onBlur);
    };
  }

  /**
   * Ensure the real `PaperForge-trans` PDF document is loaded and cached for
   * the current `(paperKey, targetLang)`, then render visible pages for the
   * active mode (`translated` or `side_by_side`).
   */
  async ensureLoadedAndRender(
    loader: TransPdfLoader,
    visiblePages: number[],
    scale?: number
  ): Promise<boolean> {
    if (!this._key || this._mode === "original") return false;
    if (typeof scale === "number" && Number.isFinite(scale) && scale > 0) {
      this._scale = scale;
    }
    const key = this._cacheKey();
    const epoch = this._ep;
    let entry = this._getCachedDoc(key);

    if (!entry) {
      let pending = this._df.get(key);
      if (!pending) {
        this._pill(
          this._isZh
            ? "正在加载出版级译文 PDF（1/2 准备排版与字体）…"
            : "Loading translated PDF (1/2 preparing layout & fonts)…",
          "loading"
        );
        this._onS?.({ state: "loading" });
        const paperKey = this._key;
        const pdfPath = this._src || undefined;
        const targetLang = this._lang;
        pending = loader({ paperKey, pdfPath, targetLang })
          .then((res) => {
            if (!res || !res.doc) return null;
            const cached: CachedTransDocEntry = {
              pdfPath: res.pdfPath,
              doc: res.doc,
            };
            this._putCachedDoc(key, cached);
            return cached;
          })
          .catch(() => null)
          .finally(() => {
            this._df.delete(key);
          });
        this._df.set(key, pending);
      }
      entry = await pending;
      if (epoch !== this._ep || this._cacheKey() !== key) {
        return false;
      }
      if (!entry) {
        const failedMode = this._mode;
        const msg = this._isZh
          ? "暂未生成译文（请检查翻译引擎与服务配置）"
          : "Translation unavailable — check translation settings";
        // Roll back out of blank translated/side_by_side state to original, then show actionable error pill
        this.setMode("original");
        this._pill(msg, "error", {
          onRetry: () => {
            this.setMode(failedMode);
            const fresh = this._getRenderCtx?.();
            const retryPages = fresh?.visiblePages?.length
              ? fresh.visiblePages
              : visiblePages;
            const retryScale =
              typeof fresh?.scale === "number" &&
              Number.isFinite(fresh.scale) &&
              fresh.scale > 0
                ? fresh.scale
                : this._scale || scale;
            void this.ensureLoadedAndRender(loader, retryPages, retryScale);
          },
        });
        this._onS?.({ state: "error", message: msg });
        return false;
      }
      this._onS?.({ state: "ready" });
      if (
        this._pillEl &&
        this._pillEl.getAttribute("data-state") === "loading" &&
        !this._pillEl.classList.contains("pf-is-hidden")
      ) {
        this._pill(
          this._isZh
            ? "正在渲染当前译文页（2/2）…"
            : "Rendering translated page (2/2)…",
          "loading"
        );
      }
    } else {
      this._noPill();
    }

    try {
      if (this._mode === "translated") {
        this._syncV();
        await this._ovP(entry.doc, visiblePages);
      } else if (this._mode === "side_by_side") {
        this._sbH?.classList.remove("pf-is-hidden");
        this._pruneInvalidSbsSignatures();
        this._sbB(entry.doc);
        if (
          this._srcS &&
          this._sbS &&
          this._srcS.scrollTop > 0 &&
          this._sbS.scrollTop === 0
        ) {
          this._sRat(this._srcS, this._sbS);
        }
        await this._sbP(entry.doc, visiblePages);
        this._sOn();
        if ((this._sbS?.clientWidth || this._sbH?.clientWidth || 0) === 0) {
          this._scheduleSbsPostLayout(entry.doc, visiblePages);
        }
      }
    } finally {
      if (this._pillEl?.getAttribute("data-state") === "loading") {
        this._noPill();
      }
    }
    return true;
  }

  /**
   * Expose the active translation cache key so `PaperForgePdfView` can keep
   * per-page translated text models scoped to the current paper + language.
   */
  public getCurrentCacheKey(): string {
    return this._cacheKey();
  }

  /**
   * Fetch a page handle from the already-loaded in-memory translated PDF so
   * `PaperForgePdfView` can extract pixel-exact Chinese text coordinates for
   * selection and highlighting in `translated` mode with zero extra I/O.
   */
  public async getTranslatedPage(
    pageNumber: number
  ): Promise<TransPdfPageLike | null> {
    const entry = this._getCachedDoc(this._cacheKey());
    if (!entry || pageNumber < 1 || pageNumber > entry.doc.numPages) {
      return null;
    }
    try {
      return await entry.doc.getPage(pageNumber);
    } catch {
      return null;
    }
  }

  public getTranslatedPageImageRects(
    pageNumber: number
  ): number[][] | undefined {
    return this._trImgRects.get(`${this._cacheKey()}#${pageNumber}`);
  }

  public async ensureTranslatedPageImageRects(
    pageNumber: number,
    pageHandle?: TransPdfPageLike | null
  ): Promise<number[][] | undefined> {
    const imgKey = `${this._cacheKey()}#${pageNumber}`;
    const cached = this._trImgRects.get(imgKey);
    if (cached !== undefined) return cached;
    const page = pageHandle ?? (await this.getTranslatedPage(pageNumber));
    if (!page || typeof page.getOperatorList !== "function") return undefined;
    try {
      const vp = page.getViewport({ scale: 1 });
      const rects = await extractPageImagePreserveRects(page, vp);
      this._trImgRects.set(imgKey, rects);
      return rects;
    } catch {
      return undefined;
    }
  }

  public getSideBySidePageEl(pageNumber: number): HTMLElement | null {
    return this._sbW.get(pageNumber) ?? null;
  }

  public hasLoadedDoc(): boolean {
    return this._dc.has(this._cacheKey());
  }

  public cancelActiveRenders(): void {
    this._cAll();
  }

  /**
   * Called by `PaperForgePdfView` whenever a source PDF page finishes rendering
   * (or after zoom/theme changes) so its stacked translated canvas stays synced.
   * Does not overwrite target `this._scale` so subsequent `setScale()` calls
   * cannot short-circuit and skip crisp re-rendering of other visible pages.
   */
  syncPageRender(pageNumber: number, scale: number): void {
    if (this._mode === "original") return;
    const renderScale =
      Number.isFinite(scale) && scale > 0 ? scale : this._scale;
    const entry = this._getCachedDoc(this._cacheKey());
    if (!entry) return;
    if (this._mode === "translated") {
      void this._ov1(entry.doc, pageNumber, renderScale);
    } else if (this._mode === "side_by_side") {
      void this._sb1(entry.doc, pageNumber);
    }
  }

  invalidateRenderedCanvases(visiblePages: number[]): void {
    this._cAll();
    this._ov.clear();
    this._sb.clear();
    const entry = this._getCachedDoc(this._cacheKey());
    const keepSet = new Set(
      entry ? this._exp(visiblePages, entry.doc.numPages) : visiblePages
    );
    // Remove stale off-screen translated canvases so Oklab-inverted pixels never
    // linger when the user switches Dark -> Paper and scrolls back to earlier pages.
    for (const [p, pageEl] of this._pageEls.entries()) {
      if (keepSet.has(p) && this._mode === "translated") continue;
      pageEl
        .querySelectorAll<HTMLCanvasElement>(".pf-trans-pdf-canvas")
        .forEach((c) => {
          c.width = c.height = 0;
          c.remove();
        });
    }
    for (const [p, wrap] of this._sbW.entries()) {
      if (keepSet.has(p) && this._mode === "side_by_side") continue;
      wrap
        .querySelectorAll<HTMLCanvasElement>(".pf-trans-sbs-canvas")
        .forEach((c) => {
          c.width = c.height = 0;
          c.remove();
        });
    }
    if (this._mode === "original" || !entry) return;
    if (this._mode === "translated") {
      void this._ovP(entry.doc, visiblePages);
    } else if (this._mode === "side_by_side") {
      void this._sbP(entry.doc, visiblePages);
    }
  }

  /**
   * Injects a pre-loaded translated PDF document directly into cache (useful
   * for tests and instant reuse across mode flips).
   */
  registerDocument(
    paperKey: string,
    targetLang: string,
    pdfPath: string,
    doc: TransPdfDocumentLike
  ): void {
    const key = this._cacheKey(paperKey, targetLang);
    this._putCachedDoc(key, { pdfPath, doc });
  }

  private _getCachedDoc(key: string): CachedTransDocEntry | null {
    const entry = this._dc.get(key);
    if (!entry) return null;
    // Touch LRU order: move hit to most-recently-used tail
    this._dc.delete(key);
    this._dc.set(key, entry);
    return entry;
  }

  private _putCachedDoc(key: string, entry: CachedTransDocEntry): void {
    if (this._dc.has(key)) {
      this._dc.delete(key);
    }
    this._dc.set(key, entry);
    const activeKey = this._cacheKey();
    while (this._dc.size > MAX_CACHED_DOCS) {
      let evictKey: string | null = null;
      for (const candidateKey of this._dc.keys()) {
        if (candidateKey !== activeKey && candidateKey !== key) {
          evictKey = candidateKey;
          break;
        }
      }
      if (!evictKey) break;
      const old = this._dc.get(evictKey);
      this._dc.delete(evictKey);
      try {
        void old?.doc?.destroy?.();
      } catch {
        // Ignore pdf.js teardown errors on evicted docs
      }
      const prefix = `${evictKey}#`;
      for (const imgKey of Array.from(this._trImgRects.keys())) {
        if (imgKey.startsWith(prefix)) {
          this._trImgRects.delete(imgKey);
        }
      }
    }
  }

  private _syncR(): void {
    if (!this._rootEl) return;
    this._rootEl.setAttribute("data-trans-mode", this._mode);
    this._rootEl.classList.toggle(
      "is-trans-side-by-side",
      this._mode === "side_by_side"
    );
    if (this._alt && this._mode === "translated") {
      this._rootEl.setAttribute("data-alt-reveal", "true");
      this._rootEl.classList.add("is-alt-reveal");
    } else {
      this._rootEl.removeAttribute("data-alt-reveal");
      this._rootEl.classList.remove("is-alt-reveal");
    }
  }

  private _syncV(): void {
    const show = this._mode === "translated";
    for (const pageEl of this._pageEls.values()) {
      pageEl
        .querySelectorAll<HTMLCanvasElement>(".pf-trans-pdf-canvas")
        .forEach((canvas) => {
          canvas.classList.toggle("is-active", show);
          canvas.classList.toggle("pf-is-hidden", !show);
          canvas.hidden = !show;
          canvas.style.display = show ? "" : "none";
        });
    }
  }

  private _pill(
    text: string,
    state: "loading" | "error",
    opts?: { onRetry?: () => void }
  ): void {
    const host = this._rootEl;
    if (!host) return;
    const doc = host.ownerDocument;
    const mountParent =
      (host.querySelector?.(".pf-pdf-body") as HTMLElement | null) ?? host;
    if (!this._pillEl || !mountParent.contains(this._pillEl)) {
      this._pillEl?.remove();
      const pill = createEl(doc, "div", "pf-trans-status-pill");
      pill.setAttribute("data-pf-testid", "pdf-trans-status-pill");
      mountParent.appendChild(pill);
      this._pillEl = pill;
    }
    this._pillEl.textContent = "";
    this._pillEl.setAttribute("role", state === "error" ? "alert" : "status");
    this._pillEl.appendChild(
      createEl(doc, "span", "pf-trans-status-pill-text", text)
    );
    if (state === "error") {
      const actions = createEl(doc, "div", "pf-trans-status-pill-actions");
      if (opts?.onRetry) {
        const retryBtn = createEl(
          doc,
          "button",
          "pf-trans-status-pill-btn is-retry",
          this._isZh ? "重试翻译" : "Retry"
        ) as HTMLButtonElement;
        retryBtn.type = "button";
        retryBtn.setAttribute("data-pf-testid", "pdf-trans-pill-retry");
        retryBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this._noPill();
          opts.onRetry?.();
        });
        actions.appendChild(retryBtn);
      }
      const closeBtn = createEl(
        doc,
        "button",
        "pf-trans-status-pill-btn is-close",
        "×"
      ) as HTMLButtonElement;
      closeBtn.type = "button";
      closeBtn.setAttribute("data-pf-testid", "pdf-trans-pill-close");
      closeBtn.setAttribute("aria-label", this._isZh ? "关闭提示" : "Dismiss");
      closeBtn.title = this._isZh ? "关闭提示" : "Dismiss";
      closeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._noPill();
      });
      actions.appendChild(closeBtn);
      this._pillEl.appendChild(actions);
    }
    this._pillEl.setAttribute("data-state", state);
    this._pillEl.classList.toggle("is-error", state === "error");
    this._pillEl.classList.toggle("is-ready", false);
    this._pillEl.classList.remove("pf-is-hidden");
    if (state === "error") {
      this._resolveLayerStack()?.register(
        `${this._layerPrefix}:error-pill`,
        () => {
          this._noPill();
        },
        { priority: LAYER_PRIORITY.inline, element: this._pillEl }
      );
    } else {
      this._resolveLayerStack()?.unregister(`${this._layerPrefix}:error-pill`);
    }
  }

  private _noPill(): void {
    this._resolveLayerStack()?.unregister(`${this._layerPrefix}:error-pill`);
    if (this._pillEl) {
      this._pillEl.classList.add("pf-is-hidden");
    }
  }

  private _exp(visiblePages: number[], totalPages: number): number[] {
    const out = new Set<number>();
    const maxP = Math.max(1, totalPages || 1);
    for (const raw of visiblePages) {
      if (!Number.isFinite(raw)) continue;
      const p = Math.max(1, Math.min(maxP, Math.round(raw)));
      out.add(p);
      if (p > 1) out.add(p - 1);
      if (p < maxP) out.add(p + 1);
    }
    if (out.size === 0) out.add(1);
    return Array.from(out).sort((a, b) => a - b);
  }

  private async _ovP(
    doc: TransPdfDocumentLike,
    visiblePages: number[]
  ): Promise<void> {
    const epoch = this._ep;
    const maxP = Math.max(1, doc.numPages || 1);
    const primary = Array.from(
      new Set(
        (visiblePages.length ? visiblePages : [1])
          .filter((n) => Number.isFinite(n))
          .map((n) => Math.max(1, Math.min(maxP, Math.round(n))))
      )
    );
    for (const p of primary) {
      if (epoch !== this._ep || this._mode !== "translated") return;
      await this._ov1(doc, p);
    }
    const primarySet = new Set(primary);
    const neighbors = this._exp(primary, maxP).filter(
      (p) => !primarySet.has(p)
    );
    if (
      neighbors.length > 0 &&
      epoch === this._ep &&
      this._mode === "translated"
    ) {
      if (this._nbT) clearTimeout(this._nbT);
      this._nbT = setTimeout(() => {
        this._nbT = null;
        if (epoch !== this._ep || this._mode !== "translated") return;
        void (async () => {
          for (const p of neighbors) {
            if (epoch !== this._ep || this._mode !== "translated") return;
            await this._ov1(doc, p);
          }
        })();
      }, 180);
    }
  }

  private async _rc(
    page: TransPdfPageLike,
    pageNumber: number,
    scale: number,
    hostEl: HTMLElement,
    cls: string,
    testid: string,
    cssW: string,
    cssH: string,
    tasks: Map<number, TransPdfRenderTaskLike>,
    epoch: number,
    mode: LiveTransMode
  ): Promise<HTMLCanvasElement | null> {
    const viewport = page.getViewport({ scale });
    const canvas = hostEl.ownerDocument.createElement("canvas");
    canvas.className = cls;
    canvas.setAttribute("data-pf-testid", testid);
    canvas.setAttribute("data-page-number", String(pageNumber));
    canvas.style.width = cssW;
    canvas.style.height = cssH;
    const baseCap =
      scale >= 1.85 && mode !== "side_by_side"
        ? Math.min(this._maxPx, 1_600_000)
        : this._maxPx;
    const { dpr, pxW, pxH } = computeCanvasBacking(
      viewport,
      getDevicePixelRatio(hostEl),
      baseCap
    );
    canvas.width = pxW;
    canvas.height = pxH;
    const isDark = Boolean(
      this._rootEl?.classList.contains("pf-pdf-theme-dark")
    );
    const ctx = canvas.getContext("2d", {
      alpha: false,
      willReadFrequently: isDark,
    });
    if (ctx) {
      while (this._cancellingTasks.has(pageNumber)) {
        await this._cancellingTasks.get(pageNumber);
        if (epoch !== this._ep || this._mode !== mode) {
          canvas.width = canvas.height = 0;
          return null;
        }
      }
      if (tasks.has(pageNumber)) {
        this._cancelTask(tasks, pageNumber);
        while (this._cancellingTasks.has(pageNumber)) {
          await this._cancellingTasks.get(pageNumber);
          if (epoch !== this._ep || this._mode !== mode) {
            canvas.width = canvas.height = 0;
            return null;
          }
        }
      }
      ctx.setTransform?.(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect?.(0, 0, pxW, pxH);
      const task = page.render({
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      });
      tasks.set(pageNumber, task);
      try {
        await task.promise;
      } catch {
        canvas.width = canvas.height = 0;
        return null;
      } finally {
        if (tasks.get(pageNumber) === task) tasks.delete(pageNumber);
      }
    }
    if (epoch !== this._ep || this._mode !== mode) {
      canvas.width = canvas.height = 0;
      return null;
    }
    let transImageRects: number[][] | undefined;
    if (isDark) {
      transImageRects = await this.ensureTranslatedPageImageRects(
        pageNumber,
        page
      );
      if (epoch !== this._ep || this._mode !== mode) {
        canvas.width = canvas.height = 0;
        return null;
      }
    } else if (typeof page.getOperatorList === "function") {
      // Pre-warm image XObject rects in background so toggling Paper -> Dark
      // applies Oklab synchronously without any CSS invert flash.
      void this.ensureTranslatedPageImageRects(pageNumber, page);
    }
    this._onR?.(canvas, pageNumber, transImageRects);
    return canvas;
  }

  private async _ov1(
    pdfDoc: TransPdfDocumentLike,
    pageNumber: number,
    renderScale?: number
  ): Promise<void> {
    if (
      this._mode !== "translated" ||
      pageNumber < 1 ||
      pageNumber > pdfDoc.numPages
    )
      return;
    const pageEl = this._pageEls.get(pageNumber);
    if (!pageEl) return;
    const targetScale =
      typeof renderScale === "number" &&
      Number.isFinite(renderScale) &&
      renderScale > 0
        ? renderScale
        : this._scale;
    const sig = `${this._cacheKey()}@${this._scaleKey(targetScale)}`;
    const existing = pageEl.querySelector<HTMLCanvasElement>(
      ".pf-trans-pdf-canvas"
    );
    const prevScale = this._ovS.get(pageNumber) ?? 0;
    const prevKeyOk = this._ov
      .get(pageNumber)
      ?.startsWith(`${this._cacheKey()}@`);
    const reuseSharp =
      existing &&
      prevKeyOk &&
      prevScale > 0 &&
      targetScale / prevScale >= 0.72 &&
      targetScale / prevScale <= 1.06;
    if (existing && (this._ov.get(pageNumber) === sig || reuseSharp)) {
      existing.classList.add("is-active");
      existing.classList.remove("pf-is-hidden");
      existing.hidden = false;
      return;
    }
    this._cancelTask(this._ovT, pageNumber);
    const epoch = this._ep;
    let page: TransPdfPageLike;
    try {
      page = await pdfDoc.getPage(pageNumber);
    } catch {
      return;
    }
    if (epoch !== this._ep || this._mode !== "translated") return;
    const canvas = await this._rc(
      page,
      pageNumber,
      targetScale,
      pageEl,
      "pf-trans-pdf-canvas is-active",
      "pdf-trans-canvas",
      "100%",
      "100%",
      this._ovT,
      epoch,
      "translated"
    );
    if (!canvas) return;
    const anchor =
      pageEl.querySelector(".pf-pdf-text-layer") ??
      pageEl.querySelector(".pf-pdf-overlay-layer");
    if (anchor) pageEl.insertBefore(canvas, anchor);
    else pageEl.appendChild(canvas);
    pageEl
      .querySelectorAll<HTMLCanvasElement>(".pf-trans-pdf-canvas")
      .forEach((c) => {
        if (c !== canvas) {
          c.width = c.height = 0;
          c.remove();
        }
      });
    this._ov.set(pageNumber, sig);
    this._ovS.set(pageNumber, targetScale);
  }

  private _sbPageSize(pageNumber: number): { w: number; h: number } {
    const srcEl = this._pageEls.get(pageNumber);
    const sw = srcEl
      ? parseFloat(srcEl.style.width) || srcEl.clientWidth || 0
      : 0;
    const sh = srcEl
      ? parseFloat(srcEl.style.height) || srcEl.clientHeight || 0
      : 0;
    if (sw > 40 && sh > 40) {
      return { w: Math.round(sw), h: Math.round(sh) };
    }
    const fitScale = this._sbFit(undefined, pageNumber);
    return { w: Math.round(595 * fitScale), h: Math.round(842 * fitScale) };
  }

  private _sbB(pdfDoc: TransPdfDocumentLike): void {
    const host = this._sbH;
    if (!host) return;
    const expectedKey = `${this._cacheKey()}:${pdfDoc.numPages}`;
    if (
      this._sbS &&
      host.contains(this._sbS) &&
      this._sbS.getAttribute("data-doc-key") === expectedKey
    ) {
      for (const [p, wrap] of this._sbW) {
        const sz = this._sbPageSize(p);
        const nextW = `${sz.w}px`;
        const nextH = `${sz.h}px`;
        if (wrap.style.width !== nextW) wrap.style.width = nextW;
        if (wrap.style.height !== nextH) wrap.style.height = nextH;
        const c = wrap.querySelector<HTMLCanvasElement>(".pf-trans-sbs-canvas");
        if (c) {
          if (c.style.width !== nextW) c.style.width = nextW;
          if (c.style.height !== nextH) c.style.height = nextH;
        }
      }
      return;
    }

    this._bOff();
    host.innerHTML = "";
    this._sbW.clear();
    this._sb.clear();
    this._sbStage = null;
    this._lastSbsScaleKey = "";

    const doc = host.ownerDocument;
    const scroller = createEl(doc, "div", "pf-trans-sbs-scroll");
    scroller.setAttribute("data-pf-testid", "pdf-trans-sbs-scroll");
    scroller.setAttribute("data-doc-key", expectedKey);
    const stage = createEl(doc, "div", "pf-trans-sbs-stage");

    for (let p = 1; p <= pdfDoc.numPages; p++) {
      const wrap = createEl(doc, "div", "pf-trans-sbs-page-wrap");
      wrap.setAttribute("data-page-number", String(p));
      const sz = this._sbPageSize(p);
      wrap.style.width = `${sz.w}px`;
      wrap.style.height = `${sz.h}px`;
      stage.appendChild(wrap);
      this._sbW.set(p, wrap);
    }

    scroller.appendChild(stage);
    host.appendChild(scroller);
    this._sbS = scroller;
    this._sbStage = stage;
    this._bOn(pdfDoc);
  }

  private _hasValidOrInFlightSbsPage(pageNumber: number): boolean {
    if (this._sbInFlight.has(pageNumber)) return true;
    const wrap = this._sbW.get(pageNumber);
    const canvas = wrap?.querySelector<HTMLCanvasElement>(
      ".pf-trans-sbs-canvas"
    );
    return Boolean(
      canvas &&
      canvas.width > 0 &&
      canvas.height > 0 &&
      this._sb.has(pageNumber)
    );
  }

  private _sbViewportPages(totalPages: number, seedPages: number[]): number[] {
    const maxP = Math.max(1, totalPages || 1);
    const ordered: number[] = [];
    const push = (n: number) => {
      if (!Number.isFinite(n)) return;
      const p = Math.max(1, Math.min(maxP, Math.round(n)));
      if (!ordered.includes(p)) ordered.push(p);
    };
    for (const raw of seedPages.length ? seedPages : [1]) {
      push(raw);
    }
    if (ordered.length === 0) ordered.push(1);

    const scroller = this._sbS;
    if (scroller && scroller.clientHeight > 0 && this._sbW.size > 0) {
      const viewTop = scroller.scrollTop;
      const viewBottom = viewTop + scroller.clientHeight + 200;
      const sRect = scroller.getBoundingClientRect();
      const hasRect = sRect.height > 0;
      const readWrap = (p: number): { top: number; h: number } | null => {
        const wrap = this._sbW.get(p);
        if (!wrap) return null;
        const wRect = hasRect ? wrap.getBoundingClientRect() : null;
        const h =
          wrap.offsetHeight ||
          (wRect ? wRect.height : 0) ||
          parseFloat(wrap.style.height) ||
          0;
        const top =
          hasRect && wRect && wRect.height > 0
            ? wRect.top - sRect.top + viewTop
            : wrap.offsetTop;
        return h > 0 ? { top, h } : null;
      };
      const seedP = Math.max(
        1,
        Math.min(maxP, ordered[0] ?? this._lastSbsAnchorPage)
      );
      const seedGeom = readWrap(seedP);
      if (seedGeom) {
        let startP = seedP;
        while (startP > 1) {
          const prev = readWrap(startP - 1);
          if (!prev || prev.top + prev.h < viewTop - 40) break;
          startP -= 1;
        }
        let foundAny = false;
        for (let p = startP; p <= maxP; p++) {
          const g = p === seedP ? seedGeom : readWrap(p);
          if (!g) continue;
          if (g.top > viewBottom && foundAny) break;
          if (g.top + g.h >= viewTop - 40 && g.top <= viewBottom) {
            push(p);
            foundAny = true;
          } else if (g.top > viewBottom) {
            break;
          }
        }
        this._lastSbsAnchorPage = ordered[0] ?? seedP;
      } else {
        let cursorTop = 12;
        for (let p = 1; p <= maxP; p++) {
          const wrap = this._sbW.get(p);
          if (!wrap) continue;
          const h = wrap.offsetHeight || parseFloat(wrap.style.height) || 0;
          const top =
            wrap.offsetTop > 0 || p === 1 ? wrap.offsetTop : cursorTop;
          cursorTop = top + h + 16;
          if (h > 0 && top + h >= viewTop - 40 && top <= viewBottom) {
            push(p);
          } else if (top > viewBottom) {
            break;
          }
        }
      }
    } else if (
      this._srcS &&
      this._srcS.clientHeight > 0 &&
      this._pageEls.size > 0
    ) {
      const viewTop = this._srcS.scrollTop;
      const viewBottom = viewTop + this._srcS.clientHeight + 200;
      const sRect = this._srcS.getBoundingClientRect();
      const hasRect = sRect.height > 0;
      const readSrc = (p: number): { top: number; h: number } | null => {
        const el = this._pageEls.get(p);
        if (!el) return null;
        const eRect = hasRect ? el.getBoundingClientRect() : null;
        const h =
          el.offsetHeight ||
          (eRect ? eRect.height : 0) ||
          parseFloat(el.style.height) ||
          0;
        const top =
          hasRect && eRect && eRect.height > 0
            ? eRect.top - sRect.top + viewTop
            : el.offsetTop;
        return h > 0 ? { top, h } : null;
      };
      const seedP = Math.max(
        1,
        Math.min(maxP, ordered[0] ?? this._lastSrcAnchorPage)
      );
      const seedGeom = readSrc(seedP);
      if (seedGeom) {
        let startP = seedP;
        while (startP > 1) {
          const prev = readSrc(startP - 1);
          if (!prev || prev.top + prev.h < viewTop - 40) break;
          startP -= 1;
        }
        let foundAny = false;
        for (let p = startP; p <= maxP; p++) {
          const g = p === seedP ? seedGeom : readSrc(p);
          if (!g) continue;
          if (g.top > viewBottom && foundAny) break;
          if (g.top + g.h >= viewTop - 40 && g.top <= viewBottom) {
            push(p);
            foundAny = true;
          } else if (g.top > viewBottom) {
            break;
          }
        }
      }
    }
    return ordered;
  }

  private async _sbP(
    pdfDoc: TransPdfDocumentLike,
    visiblePages: number[]
  ): Promise<void> {
    const epoch = this._ep;
    const maxP = Math.max(1, pdfDoc.numPages || 1);
    const primary = this._sbViewportPages(maxP, visiblePages);
    for (const p of primary) {
      if (epoch !== this._ep || this._mode !== "side_by_side") return;
      await this._sb1(pdfDoc, p);
    }
    const primarySet = new Set(primary);
    const neighbors = this._exp(primary, maxP).filter(
      (p) => !primarySet.has(p)
    );
    if (
      neighbors.length > 0 &&
      epoch === this._ep &&
      this._mode === "side_by_side"
    ) {
      if (this._nbT) clearTimeout(this._nbT);
      this._nbT = setTimeout(() => {
        this._nbT = null;
        if (epoch !== this._ep || this._mode !== "side_by_side") return;
        void (async () => {
          for (const p of neighbors) {
            if (epoch !== this._ep || this._mode !== "side_by_side") return;
            await this._sb1(pdfDoc, p);
          }
        })();
      }, 180);
    }
  }

  private async _sb1(
    pdfDoc: TransPdfDocumentLike,
    pageNumber: number
  ): Promise<void> {
    if (this._mode !== "side_by_side") return;
    const wrap = this._sbW.get(pageNumber);
    if (!wrap) return;
    const epoch = this._ep;
    let page: TransPdfPageLike;
    try {
      page = await pdfDoc.getPage(pageNumber);
    } catch {
      return;
    }
    if (
      epoch !== this._ep ||
      this._mode !== "side_by_side" ||
      this._sbW.get(pageNumber) !== wrap
    ) {
      return;
    }
    const sbsScale = this._sbFit(page, pageNumber);
    const scaleKey = this._scaleKey(sbsScale);
    const sig = `${this._cacheKey()}@${scaleKey}`;
    const existing = wrap.querySelector<HTMLCanvasElement>(
      ".pf-trans-sbs-canvas"
    );
    if (
      existing &&
      existing.width > 0 &&
      existing.height > 0 &&
      this._sb.get(pageNumber) === sig
    ) {
      this._lastSbsScaleKey = scaleKey;
      if (existing.style.width && wrap.style.width !== existing.style.width) {
        wrap.style.width = existing.style.width;
      }
      if (
        existing.style.height &&
        wrap.style.height !== existing.style.height
      ) {
        wrap.style.height = existing.style.height;
      }
      return;
    }
    const inFlight = this._sbInFlight.get(pageNumber);
    if (inFlight && inFlight.epoch === epoch && inFlight.sig === sig) {
      await inFlight.promise;
      return;
    }
    this._cancelTask(this._sbT, pageNumber);

    const entry: { sig: string; epoch: number; promise: Promise<void> } = {
      sig,
      epoch,
      promise: Promise.resolve(),
    };
    this._sbInFlight.set(pageNumber, entry);
    this._lastSbsScaleKey = scaleKey;
    const run = async () => {
      while (this._cancellingTasks.has(pageNumber)) {
        await this._cancellingTasks.get(pageNumber);
        if (
          epoch !== this._ep ||
          this._mode !== "side_by_side" ||
          this._sbW.get(pageNumber) !== wrap ||
          this._sbInFlight.get(pageNumber) !== entry
        ) {
          return;
        }
      }
      const vp = page.getViewport({ scale: sbsScale });
      const cssW = `${Math.round(vp.width)}px`,
        cssH = `${Math.round(vp.height)}px`;
      if (wrap.style.width !== cssW) wrap.style.width = cssW;
      if (wrap.style.height !== cssH) wrap.style.height = cssH;
      const canvas = await this._rc(
        page,
        pageNumber,
        sbsScale,
        wrap,
        "pf-trans-sbs-canvas",
        "pdf-trans-sbs-canvas",
        cssW,
        cssH,
        this._sbT,
        epoch,
        "side_by_side"
      );
      if (!canvas) return;
      if (
        epoch !== this._ep ||
        this._mode !== "side_by_side" ||
        this._sbW.get(pageNumber) !== wrap ||
        this._sbInFlight.get(pageNumber) !== entry
      ) {
        canvas.width = canvas.height = 0;
        return;
      }
      wrap.appendChild(canvas);
      wrap
        .querySelectorAll<HTMLCanvasElement>(".pf-trans-sbs-canvas")
        .forEach((c) => {
          if (c !== canvas) {
            c.width = c.height = 0;
            c.remove();
          }
        });
      this._sb.set(pageNumber, sig);
    };
    entry.promise = run();
    try {
      await entry.promise;
    } finally {
      if (this._sbInFlight.get(pageNumber) === entry) {
        this._sbInFlight.delete(pageNumber);
      }
    }
  }

  private _pruneInvalidSbsSignatures(): void {
    for (const [pageNumber] of Array.from(this._sb.entries())) {
      const wrap = this._sbW.get(pageNumber);
      const canvas = wrap?.querySelector<HTMLCanvasElement>(
        ".pf-trans-sbs-canvas"
      );
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
        this._sb.delete(pageNumber);
      }
    }
  }

  private _cancelSbsLayoutRaf(): void {
    if (this._sbsLayoutRaf !== null) {
      const win = this._sbH?.ownerDocument?.defaultView;
      win?.cancelAnimationFrame?.(this._sbsLayoutRaf);
      this._sbsLayoutRaf = null;
    }
  }

  private _scheduleSbsPostLayout(
    pdfDoc: TransPdfDocumentLike,
    visiblePages: number[]
  ): void {
    this._cancelSbsLayoutRaf();
    const win = this._sbH?.ownerDocument?.defaultView;
    if (typeof win?.requestAnimationFrame !== "function") return;
    const epoch = this._ep;
    const key = this._cacheKey();
    this._sbsLayoutRaf = win.requestAnimationFrame(() => {
      this._sbsLayoutRaf = null;
      if (
        epoch !== this._ep ||
        this._mode !== "side_by_side" ||
        this._cacheKey() !== key
      ) {
        return;
      }
      this._pruneInvalidSbsSignatures();
      const seed = visiblePages.length
        ? visiblePages
        : [this._sbS ? this._est(this._sbS, pdfDoc.numPages) : 1];
      const pages = this._sbViewportPages(pdfDoc.numPages, seed);
      const nextScaleKey = this._scaleKey(this._sbFit(undefined, pages[0]));
      if (
        this._sbS &&
        this._sbH?.contains(this._sbS) &&
        this._lastSbsScaleKey === nextScaleKey &&
        pages.every((p) => this._hasValidOrInFlightSbsPage(p))
      ) {
        return;
      }
      this._sbB(pdfDoc);
      void this._sbP(pdfDoc, pages);
    });
  }

  private _cancelTask(
    tasks: Map<number, TransPdfRenderTaskLike>,
    pageNumber: number
  ): void {
    const task = tasks.get(pageNumber);
    if (!task) return;
    tasks.delete(pageNumber);
    try {
      task.cancel?.();
    } catch {
      // Ignore pdf.js cancel errors
    }
    const maybePromise: unknown = task.promise;
    if (
      maybePromise != null &&
      typeof (maybePromise as PromiseLike<unknown>).then === "function"
    ) {
      const settled = Promise.resolve(maybePromise).then(
        () => {},
        () => {}
      );
      this._cancellingTasks.set(pageNumber, settled);
      void settled.finally(() => {
        if (this._cancellingTasks.get(pageNumber) === settled) {
          this._cancellingTasks.delete(pageNumber);
        }
      });
    }
  }

  private _syncExpectedTop = 0;
  private _syncExpectedLeft = 0;

  private _nowMs(): number {
    return typeof performance !== "undefined" &&
      typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  private _clearSyncLock(): void {
    const win =
      this._sbH?.ownerDocument?.defaultView ??
      this._srcS?.ownerDocument?.defaultView ??
      (typeof window !== "undefined" ? window : null);
    if (this._syncUnlockRaf !== null) {
      win?.cancelAnimationFrame?.(this._syncUnlockRaf);
      this._syncUnlockRaf = null;
    }
    if (this._syncUnlockTimer !== null) {
      clearTimeout(this._syncUnlockTimer);
      this._syncUnlockTimer = null;
    }
    this._sync = false;
    this._syncSource = null;
    this._syncLockUntil = 0;
  }

  private _armSyncEchoLock(
    sourcePane: "src" | "sbs",
    targetEl: HTMLElement
  ): void {
    const win =
      this._sbH?.ownerDocument?.defaultView ??
      this._srcS?.ownerDocument?.defaultView ??
      (typeof window !== "undefined" ? window : null);
    if (this._syncUnlockRaf !== null) {
      win?.cancelAnimationFrame?.(this._syncUnlockRaf);
      this._syncUnlockRaf = null;
    }
    if (this._syncUnlockTimer !== null) {
      clearTimeout(this._syncUnlockTimer);
      this._syncUnlockTimer = null;
    }
    this._sync = true;
    this._syncSource = sourcePane;
    this._syncExpectedTop = targetEl.scrollTop;
    this._syncExpectedLeft = targetEl.scrollLeft;
    this._syncLockUntil = this._nowMs() + 120;
    const clearSyncFlag = () => {
      this._syncUnlockRaf = null;
      this._sync = false;
    };
    if (typeof win?.requestAnimationFrame === "function") {
      this._syncUnlockRaf = win.requestAnimationFrame(clearSyncFlag);
    } else {
      this._syncUnlockTimer = setTimeout(() => {
        this._syncUnlockTimer = null;
        this._sync = false;
      }, 32);
    }
  }

  private _isEchoBlockedFor(
    pane: "src" | "sbs",
    scroller: HTMLElement
  ): boolean {
    if (!this._syncSource || this._syncSource === pane) {
      return false;
    }
    const active = this._sync || this._nowMs() < this._syncLockUntil;
    if (!active) {
      this._syncSource = null;
      this._syncLockUntil = 0;
      return false;
    }
    const isEchoPosition =
      Math.abs(scroller.scrollTop - this._syncExpectedTop) <= 2 &&
      Math.abs(scroller.scrollLeft - this._syncExpectedLeft) <= 2;
    if (!isEchoPosition) {
      // User deliberately moved the opposite pane away from our programmatic target
      this._clearSyncLock();
      return false;
    }
    return true;
  }

  private _sRat(from: HTMLElement, to: HTMLElement): number {
    const fm = Math.max(0, from.scrollHeight - from.clientHeight);
    const tm = Math.max(0, to.scrollHeight - to.clientHeight);
    const fromIsSrc = from === this._srcS;
    const sourcePane: "src" | "sbs" = fromIsSrc ? "src" : "sbs";
    const fromPages = fromIsSrc ? this._pageEls : this._sbW;
    const toPages = fromIsSrc ? this._sbW : this._pageEls;
    const maxToPage = toPages.size > 0 ? Math.max(...toPages.keys()) : 1;
    let resolvedSrcPage = 1;
    const fmx = Math.max(0, from.scrollWidth - from.clientWidth);
    const tmx = Math.max(0, to.scrollWidth - to.clientWidth);
    const computeTargetLeft = (): number | null => {
      if (fmx > 0 && tmx > 0) {
        return Math.round(
          Math.max(0, Math.min(1, from.scrollLeft / fmx)) * tmx
        );
      }
      if (tmx === 0 && to.scrollLeft !== 0) {
        return 0;
      }
      return null;
    };
    const applyTargetScroll = (
      nextTop: number | null,
      nextLeft: number | null
    ) => {
      const topChanged =
        nextTop !== null && Math.abs(to.scrollTop - nextTop) >= 1;
      const leftChanged =
        nextLeft !== null && Math.abs(to.scrollLeft - nextLeft) >= 1;
      if (!topChanged && !leftChanged) return;
      // Set sync flag before mutating to guard synchronous scroll listeners too,
      // then arm async RAF + 120ms echo lock with exact post-clamp coordinates.
      this._sync = true;
      this._syncSource = sourcePane;
      if (topChanged && nextTop !== null) {
        to.scrollTop = nextTop;
      }
      if (leftChanged && nextLeft !== null) {
        to.scrollLeft = nextLeft;
      }
      this._armSyncEchoLock(sourcePane, to);
    };
    if (!fm || !tm) {
      if (fmx > 0 || tmx > 0) {
        applyTargetScroll(null, computeTargetLeft());
      }
      return resolvedSrcPage;
    }

    let targetTop: number | null = null;
    if (fromPages.size > 0 && toPages.size > 0) {
      const fromTop = from.scrollTop;
      const fromRect = from.getBoundingClientRect();
      const firstFrom = fromPages.values().next().value as
        | HTMLElement
        | undefined;
      const firstTo = toPages.values().next().value as HTMLElement | undefined;
      const hasLayout =
        Boolean(
          firstFrom &&
          (firstFrom.offsetHeight > 0 ||
            firstFrom.getBoundingClientRect().height > 0)
        ) &&
        Boolean(
          firstTo &&
          (firstTo.offsetHeight > 0 ||
            firstTo.getBoundingClientRect().height > 0)
        );
      if (hasLayout) {
        const totalFrom = fromPages.size;
        const readFrom = (p: number): { top: number; h: number } | null => {
          const el = fromPages.get(p);
          if (!el) return null;
          const elTop =
            fromRect.height > 0
              ? el.getBoundingClientRect().top - fromRect.top + fromTop
              : el.offsetTop;
          const elH = el.offsetHeight || el.getBoundingClientRect().height || 1;
          return { top: elTop, h: elH };
        };
        let anchorPage = Math.max(
          1,
          Math.min(
            totalFrom,
            fromIsSrc ? this._lastSrcAnchorPage : this._lastSbsAnchorPage
          )
        );
        let anchorFrac = 0;
        let found = false;
        const hintGeom = readFrom(anchorPage);
        if (hintGeom) {
          if (hintGeom.top + hintGeom.h > fromTop + 4) {
            while (anchorPage > 1) {
              const prev = readFrom(anchorPage - 1);
              if (!prev || prev.top + prev.h <= fromTop + 4) break;
              anchorPage -= 1;
            }
            const cur = readFrom(anchorPage);
            if (cur) {
              anchorFrac = Math.max(
                0,
                Math.min(1, (fromTop - cur.top) / Math.max(1, cur.h))
              );
              found = true;
            }
          } else {
            for (let p = anchorPage + 1; p <= totalFrom; p++) {
              const g = readFrom(p);
              if (!g) continue;
              anchorPage = p;
              if (g.top + g.h > fromTop + 4) {
                anchorFrac = Math.max(
                  0,
                  Math.min(1, (fromTop - g.top) / Math.max(1, g.h))
                );
                found = true;
                break;
              }
              anchorFrac = 1;
            }
          }
        }
        if (!found && anchorPage === 1 && !hintGeom) {
          for (const [p, el] of fromPages.entries()) {
            const elTop =
              fromRect.height > 0
                ? el.getBoundingClientRect().top - fromRect.top + fromTop
                : el.offsetTop;
            const elH =
              el.offsetHeight || el.getBoundingClientRect().height || 1;
            if (elTop + elH > fromTop + 4) {
              anchorPage = p;
              anchorFrac = Math.max(
                0,
                Math.min(1, (fromTop - elTop) / Math.max(1, elH))
              );
              found = true;
              break;
            }
            anchorPage = p;
            anchorFrac = 1;
          }
        }
        if (fromIsSrc) this._lastSrcAnchorPage = anchorPage;
        else this._lastSbsAnchorPage = anchorPage;
        if (found || anchorPage >= 1) {
          const clampedPage = Math.min(anchorPage, maxToPage);
          const clampedFrac = anchorPage > maxToPage ? 1 : anchorFrac;
          resolvedSrcPage = fromIsSrc ? anchorPage : clampedPage;
          const dstEl = toPages.get(clampedPage);
          if (dstEl) {
            const toRect = to.getBoundingClientRect();
            const dstTop =
              toRect.height > 0
                ? dstEl.getBoundingClientRect().top - toRect.top + to.scrollTop
                : dstEl.offsetTop;
            const dstH =
              dstEl.offsetHeight || dstEl.getBoundingClientRect().height || 1;
            targetTop = Math.max(
              0,
              Math.min(tm, Math.round(dstTop + clampedFrac * dstH))
            );
          }
        }
      }
    }

    if (targetTop === null) {
      const ratio = Math.max(0, Math.min(1, from.scrollTop / fm));
      targetTop = Math.round(ratio * tm);
      resolvedSrcPage = Math.max(
        1,
        Math.min(
          this._pageEls.size || 1,
          Math.round(ratio * Math.max(0, (this._pageEls.size || 1) - 1)) + 1
        )
      );
    }
    applyTargetScroll(targetTop, computeTargetLeft());
    return resolvedSrcPage;
  }

  private _cancelScrollSbsRender(): void {
    const win =
      this._sbH?.ownerDocument?.defaultView ??
      this._srcS?.ownerDocument?.defaultView ??
      (typeof window !== "undefined" ? window : null);
    if (this._scrollSbsRaf !== null) {
      win?.cancelAnimationFrame?.(this._scrollSbsRaf);
      this._scrollSbsRaf = null;
    }
    if (this._scrollSbsTimer !== null) {
      clearTimeout(this._scrollSbsTimer);
      this._scrollSbsTimer = null;
    }
    this._pendingScrollSbsDoc = null;
  }

  private _scheduleScrollSbsRender(
    pdfDoc: TransPdfDocumentLike,
    page: number
  ): void {
    this._pendingScrollSbsDoc = pdfDoc;
    this._pendingScrollSbsPage = page;
    if (this._scrollSbsRaf !== null || this._scrollSbsTimer !== null) return;
    const epoch = this._ep;
    const flush = () => {
      this._scrollSbsRaf = null;
      this._scrollSbsTimer = null;
      const doc = this._pendingScrollSbsDoc;
      const p = this._pendingScrollSbsPage;
      this._pendingScrollSbsDoc = null;
      if (!doc || epoch !== this._ep || this._mode !== "side_by_side") return;
      void this._sbP(doc, [p]);
    };
    const win =
      this._sbH?.ownerDocument?.defaultView ??
      this._srcS?.ownerDocument?.defaultView;
    if (typeof win?.requestAnimationFrame === "function") {
      this._scrollSbsRaf = win.requestAnimationFrame(flush);
    } else {
      this._scrollSbsTimer = setTimeout(flush, 16);
    }
  }

  private _sOn(): void {
    this._sOff();
    const src = this._srcS;
    if (!src) return;
    this._sH = () => {
      if (
        this._isEchoBlockedFor("src", src) ||
        this._zoomLocked ||
        this._mode !== "side_by_side" ||
        !this._sbS
      )
        return;
      const srcPage = this._sRat(src, this._sbS);
      this._onSp?.(srcPage);
      const entry = this._dc.get(this._cacheKey());
      if (entry) {
        this._scheduleScrollSbsRender(
          entry.doc,
          this._est(this._sbS, entry.doc.numPages)
        );
      }
    };
    src.addEventListener("scroll", this._sH, { passive: true });
  }

  private _sOff(): void {
    if (this._srcS && this._sH)
      this._srcS.removeEventListener("scroll", this._sH);
    this._sH = null;
  }

  private _bOn(pdfDoc: TransPdfDocumentLike): void {
    this._bOff();
    const dst = this._sbS;
    if (!dst) return;
    this._bH = () => {
      if (
        this._isEchoBlockedFor("sbs", dst) ||
        this._zoomLocked ||
        this._mode !== "side_by_side"
      )
        return;
      if (this._srcS) {
        const srcPage = this._sRat(dst, this._srcS);
        this._onSp?.(srcPage);
      }
      this._scheduleScrollSbsRender(pdfDoc, this._est(dst, pdfDoc.numPages));
    };
    dst.addEventListener("scroll", this._bH, { passive: true });
  }

  private _bOff(): void {
    if (this._sbS && this._bH)
      this._sbS.removeEventListener("scroll", this._bH);
    this._bH = null;
  }

  private _est(scroller: HTMLElement, totalPages: number): number {
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (!max || totalPages <= 1) return 1;
    return Math.max(
      1,
      Math.min(
        totalPages,
        Math.round(
          Math.max(0, Math.min(1, scroller.scrollTop / max)) * (totalPages - 1)
        ) + 1
      )
    );
  }

  private _cAll(): void {
    this._cancelSbsLayoutRaf();
    this._cancelScrollSbsRender();
    if (this._nbT) {
      clearTimeout(this._nbT);
      this._nbT = null;
    }
    for (const m of [this._ovT, this._sbT]) {
      for (const pageNumber of Array.from(m.keys())) {
        this._cancelTask(m, pageNumber);
      }
    }
    this._sbInFlight.clear();
  }

  private _cOv(): void {
    for (const p of this._pageEls.values()) {
      p.querySelectorAll<HTMLCanvasElement>(".pf-trans-pdf-canvas").forEach(
        (c) => {
          c.width = c.height = 0;
          c.remove();
        }
      );
    }
    this._ov.clear();
    this._ovS.clear();
  }

  private _cSb(): void {
    this._cancelSbsLayoutRaf();
    this._clearSyncLock();
    this._sbsBurstOrigin = null;
    this._bOff();
    if (this._sbH) {
      this._sbH.querySelectorAll<HTMLCanvasElement>("canvas").forEach((c) => {
        c.width = c.height = 0;
      });
      this._sbH.innerHTML = "";
    }
    this._sbS = null;
    this._sbStage = null;
    this._sbW.clear();
    this._sb.clear();
    this._sbInFlight.clear();
    this._lastSbsScaleKey = "";
    this._lastSbsAnchorPage = 1;
  }

  destroy(): void {
    this._ep += 1;
    this._cAll();
    this._clearSyncLock();
    this._sOff();
    this._cOv();
    this._cSb();
    this._cancellingTasks.clear();
    this._noPill();
    if (this._pillEl) {
      this._pillEl.remove();
      this._pillEl = null;
    }
    for (const entry of this._dc.values()) {
      try {
        void entry.doc.destroy?.();
      } catch {
        // Ignore teardown failures
      }
    }
    this._dc.clear();
    this._df.clear();
    this._trImgRects.clear();
    this._rootEl = null;
    this._srcS = null;
    this._sbH = null;
    this._pageEls = new Map();
    this._alt = false;
  }
}
