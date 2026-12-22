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
  getViewport: (opts: { scale: number }) => TransPdfViewportLike;
  render: (opts: {
    canvasContext: CanvasRenderingContext2D;
    viewport: TransPdfViewportLike;
  }) => TransPdfRenderTaskLike;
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

export interface TransPdfClient {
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
  isZh?: boolean;
  maxCanvasPixels?: number;
  onModeChange?: (mode: LiveTransMode, prevMode: LiveTransMode) => void;
  onCanvasRendered?: (canvas: HTMLCanvasElement, pageNumber: number) => void;
  onStatusChange?: (status: {
    state: "idle" | "loading" | "ready" | "error";
    message?: string;
  }) => void;
}

const DEFAULT_MAX_CANVAS_PIXELS = 4_096 * 4_096;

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

function isCancelledError(err: unknown): boolean {
  return Boolean(
    err &&
    typeof err === "object" &&
    (err as { name?: string }).name === "RenderingCancelledException"
  );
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

export class PdfLiveTranslationController {
  private _mode: LiveTransMode;
  private _paperKey = "";
  private _sourcePdfPath = "";
  private _targetLang: string;
  private _isZh: boolean;
  private _maxCanvasPixels: number;
  private _altRevealed = false;
  private _scale = 1.25;

  private _rootEl: HTMLElement | null = null;
  private _pageEls: Map<number, HTMLElement> = new Map();
  private _sourceScrollEl: HTMLElement | null = null;
  private _sbsHostEl: HTMLElement | null = null;
  private _sbsScrollEl: HTMLElement | null = null;
  private _sbsPageWraps = new Map<number, HTMLElement>();
  private _statusPillEl: HTMLElement | null = null;

  private _docCache = new Map<string, CachedTransDocEntry>();
  private _docInFlight = new Map<string, Promise<CachedTransDocEntry | null>>();
  private _activeDocKey = "";
  private _activeScaleKey = "";
  private _renderedOverlayPages = new Map<number, string>();
  private _renderedSbsPages = new Map<number, string>();
  private _overlayRenderTasks = new Map<number, TransPdfRenderTaskLike>();
  private _sbsRenderTasks = new Map<number, TransPdfRenderTaskLike>();
  private _loadEpoch = 0;

  private _sourceScrollHandler: (() => void) | null = null;
  private _sbsScrollHandler: (() => void) | null = null;
  private _syncingScroll = false;

  private _onModeChange?: (
    mode: LiveTransMode,
    prevMode: LiveTransMode
  ) => void;
  private _onCanvasRendered?: (
    canvas: HTMLCanvasElement,
    pageNumber: number
  ) => void;
  private _onStatusChange?: (status: {
    state: "idle" | "loading" | "ready" | "error";
    message?: string;
  }) => void;

  constructor(opts: PdfLiveTranslationOptions = {}) {
    this._mode = normalizeLiveTransMode(opts.initialMode ?? "original");
    this._targetLang = (opts.targetLang ?? "zh").trim() || "zh";
    this._isZh = opts.isZh ?? true;
    this._maxCanvasPixels = opts.maxCanvasPixels ?? DEFAULT_MAX_CANVAS_PIXELS;
    this._onModeChange = opts.onModeChange;
    this._onCanvasRendered = opts.onCanvasRendered;
    this._onStatusChange = opts.onStatusChange;
  }

  getMode(): LiveTransMode {
    return this._mode;
  }

  getPaperKey(): string {
    return this._paperKey;
  }

  getTargetLang(): string {
    return this._targetLang;
  }

  isAltRevealed(): boolean {
    return this._altRevealed;
  }

  getCachedDocKeys(): string[] {
    return Array.from(this._docCache.keys());
  }

  getActivePdfPath(): string | null {
    const entry = this._docCache.get(this._cacheKey());
    return entry?.pdfPath ?? null;
  }

  private _cacheKey(
    paperKey = this._paperKey,
    lang = this._targetLang
  ): string {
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
    const nextLang = (targetLang || this._targetLang || "zh").trim() || "zh";
    const nextSrc = (sourcePdfPath || this._sourcePdfPath || "").trim();
    const changed = nextKey !== this._paperKey || nextLang !== this._targetLang;
    this._sourcePdfPath = nextSrc;
    if (!changed) return;
    this._paperKey = nextKey;
    this._targetLang = nextLang;
    this._altRevealed = false;
    this._loadEpoch += 1;
    this._cancelAllRenders();
    this._clearOverlayCanvases();
    this._clearSbsPane();
    this._activeDocKey = this._cacheKey();
    this._hideStatusPill();
    this._syncRootAttrs();
  }

  setScale(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0) return;
    if (Math.abs(scale - this._scale) < 0.001) return;
    this._scale = scale;
    this._activeScaleKey = this._scaleKey(scale);
    if (this._mode === "original") return;
    const entry = this._docCache.get(this._cacheKey());
    if (!entry) return;
    if (this._mode === "translated") {
      this._renderOverlayPages(entry.doc, [1]);
    } else if (this._mode === "side_by_side") {
      this._buildSbsLayout(entry.doc);
      this._renderSbsPages(entry.doc, [1]);
    }
  }

  attachContainers(
    rootEl: HTMLElement | null,
    pageEls: Map<number, HTMLElement>,
    sbsHostEl: HTMLElement | null,
    sourceScrollEl?: HTMLElement | null
  ): void {
    if (this._sourceScrollEl !== (sourceScrollEl ?? null)) {
      this._detachSourceScrollSync();
      this._sourceScrollEl = sourceScrollEl ?? null;
    }
    this._rootEl = rootEl;
    this._pageEls = pageEls;
    this._sbsHostEl = sbsHostEl;
    if (this._sbsHostEl) {
      this._sbsHostEl.classList.toggle(
        "pf-is-hidden",
        this._mode !== "side_by_side"
      );
    }
    this._syncRootAttrs();
    this._syncOverlayVisibility();
    if (this._mode === "side_by_side" && this._sourceScrollEl) {
      this._attachSourceScrollSync();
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
    if (next !== "translated" && this._altRevealed) {
      this._altRevealed = false;
    }
    this._syncRootAttrs();
    this._syncOverlayVisibility();

    if (this._sbsHostEl) {
      if (next === "side_by_side") {
        this._sbsHostEl.classList.remove("pf-is-hidden");
        const entry = this._docCache.get(this._cacheKey());
        if (entry) {
          this._buildSbsLayout(entry.doc);
          this._renderSbsPages(entry.doc, [1]);
        }
        this._attachSourceScrollSync();
      } else {
        this._sbsHostEl.classList.add("pf-is-hidden");
        this._detachSourceScrollSync();
      }
    }

    if (next === "original") {
      this._hideStatusPill();
    } else if (next === "translated") {
      const entry = this._docCache.get(this._cacheKey());
      if (entry) {
        this._renderOverlayPages(entry.doc, [1]);
      }
    }

    if (opts.notify !== false && prev !== next) {
      this._onModeChange?.(next, prev);
    }
  }

  /**
   * Hold `Alt` to peek original English PDF directly beneath the translated
   * PDF canvas (opacity fades smoothly to 0).
   */
  setAltReveal(revealed: boolean): void {
    const next = Boolean(revealed);
    if (this._altRevealed === next) return;
    this._altRevealed = next;
    this._syncRootAttrs();
    this._syncOverlayVisibility();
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
      if (this._altRevealed) this.setAltReveal(false);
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
    if (!this._paperKey || this._mode === "original") return false;
    if (typeof scale === "number" && Number.isFinite(scale) && scale > 0) {
      this._scale = scale;
      this._activeScaleKey = this._scaleKey(scale);
    }
    const key = this._cacheKey();
    const epoch = this._loadEpoch;
    let entry = this._docCache.get(key) ?? null;

    if (!entry) {
      let pending = this._docInFlight.get(key);
      if (!pending) {
        this._showStatusPill(
          this._isZh
            ? "正在生成 / 加载出版级译文 PDF…"
            : "Loading translated PDF…",
          "loading"
        );
        this._onStatusChange?.({ state: "loading" });
        const paperKey = this._paperKey;
        const pdfPath = this._sourcePdfPath || undefined;
        const targetLang = this._targetLang;
        pending = loader({ paperKey, pdfPath, targetLang })
          .then((res) => {
            if (!res || !res.doc) return null;
            const cached: CachedTransDocEntry = {
              pdfPath: res.pdfPath,
              doc: res.doc,
            };
            this._docCache.set(key, cached);
            return cached;
          })
          .catch(() => null)
          .finally(() => {
            this._docInFlight.delete(key);
          });
        this._docInFlight.set(key, pending);
      }
      entry = await pending;
      if (epoch !== this._loadEpoch || this._cacheKey() !== key) {
        return false;
      }
      if (!entry) {
        const msg = this._isZh
          ? "暂未生成译文 PDF（请检查 paperforge-trans 与翻译 API 配置）"
          : "Translated PDF unavailable (check paperforge-trans config)";
        this._showStatusPill(msg, "error");
        this._onStatusChange?.({ state: "error", message: msg });
        return false;
      }
      this._hideStatusPill();
      this._onStatusChange?.({ state: "ready" });
    } else {
      this._hideStatusPill();
    }

    if (this._mode === "translated") {
      this._syncOverlayVisibility();
      await this._renderOverlayPages(entry.doc, visiblePages);
    } else if (this._mode === "side_by_side") {
      this._buildSbsLayout(entry.doc);
      await this._renderSbsPages(entry.doc, visiblePages);
      this._attachSourceScrollSync();
    }
    return true;
  }

  /**
   * Called by `PaperForgePdfView` whenever a source PDF page finishes rendering
   * (or after zoom/theme changes) so its stacked translated canvas stays synced.
   */
  syncPageRender(pageNumber: number, scale: number): void {
    if (this._mode === "original") return;
    if (Number.isFinite(scale) && scale > 0) {
      this._scale = scale;
      this._activeScaleKey = this._scaleKey(scale);
    }
    const entry = this._docCache.get(this._cacheKey());
    if (!entry) return;
    if (this._mode === "translated") {
      void this._renderSingleOverlayPage(entry.doc, pageNumber);
    } else if (this._mode === "side_by_side") {
      void this._renderSingleSbsPage(entry.doc, pageNumber);
    }
  }

  /**
   * Re-applies dark-mode processing or invalidates cached canvases after the
   * user cycles reading theme (`paper` / `sepia` / `dark`).
   */
  invalidateRenderedCanvases(visiblePages: number[]): void {
    this._renderedOverlayPages.clear();
    this._renderedSbsPages.clear();
    if (this._mode === "original") return;
    const entry = this._docCache.get(this._cacheKey());
    if (!entry) return;
    if (this._mode === "translated") {
      void this._renderOverlayPages(entry.doc, visiblePages);
    } else if (this._mode === "side_by_side") {
      void this._renderSbsPages(entry.doc, visiblePages);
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
    this._docCache.set(key, { pdfPath, doc });
  }

  private _syncRootAttrs(): void {
    if (!this._rootEl) return;
    this._rootEl.setAttribute("data-trans-mode", this._mode);
    if (this._altRevealed && this._mode === "translated") {
      this._rootEl.setAttribute("data-alt-reveal", "true");
      this._rootEl.classList.add("is-alt-reveal");
    } else {
      this._rootEl.removeAttribute("data-alt-reveal");
      this._rootEl.classList.remove("is-alt-reveal");
    }
  }

  private _syncOverlayVisibility(): void {
    const show = this._mode === "translated";
    for (const pageEl of this._pageEls.values()) {
      const canvas = pageEl.querySelector<HTMLCanvasElement>(
        ".pf-trans-pdf-canvas"
      );
      if (!canvas) continue;
      canvas.classList.toggle("is-active", show);
      canvas.classList.toggle("pf-is-hidden", !show);
    }
  }

  private _showStatusPill(text: string, state: "loading" | "error"): void {
    const host = this._rootEl;
    if (!host) return;
    const doc = host.ownerDocument;
    if (!this._statusPillEl || !host.contains(this._statusPillEl)) {
      const pill = createEl(doc, "div", "pf-trans-status-pill");
      pill.setAttribute("data-pf-testid", "pdf-trans-status-pill");
      host.appendChild(pill);
      this._statusPillEl = pill;
    }
    this._statusPillEl.textContent = text;
    this._statusPillEl.setAttribute("data-state", state);
    this._statusPillEl.classList.toggle("is-error", state === "error");
    this._statusPillEl.classList.toggle("is-ready", false);
    this._statusPillEl.classList.remove("pf-is-hidden");
  }

  private _hideStatusPill(): void {
    if (this._statusPillEl) {
      this._statusPillEl.classList.add("pf-is-hidden");
    }
  }

  private _expandPages(visiblePages: number[], totalPages: number): number[] {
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

  private async _renderOverlayPages(
    doc: TransPdfDocumentLike,
    visiblePages: number[]
  ): Promise<void> {
    const targets = this._expandPages(visiblePages, doc.numPages);
    for (const p of targets) {
      await this._renderSingleOverlayPage(doc, p);
    }
  }

  private async _renderSingleOverlayPage(
    pdfDoc: TransPdfDocumentLike,
    pageNumber: number
  ): Promise<void> {
    if (this._mode !== "translated") return;
    if (pageNumber < 1 || pageNumber > pdfDoc.numPages) return;
    const pageEl = this._pageEls.get(pageNumber);
    if (!pageEl) return;

    const sig = `${this._cacheKey()}@${this._scaleKey()}`;
    const existingCanvas = pageEl.querySelector<HTMLCanvasElement>(
      ".pf-trans-pdf-canvas"
    );
    if (existingCanvas && this._renderedOverlayPages.get(pageNumber) === sig) {
      existingCanvas.classList.add("is-active");
      existingCanvas.classList.remove("pf-is-hidden");
      return;
    }

    const prevTask = this._overlayRenderTasks.get(pageNumber);
    prevTask?.cancel?.();
    this._overlayRenderTasks.delete(pageNumber);

    const epoch = this._loadEpoch;
    let page: TransPdfPageLike;
    try {
      page = await pdfDoc.getPage(pageNumber);
    } catch {
      return;
    }
    if (epoch !== this._loadEpoch || this._mode !== "translated") return;

    const sourceCanvas =
      pageEl.querySelector<HTMLCanvasElement>(".pf-pdf-canvas");
    const viewport = page.getViewport({ scale: this._scale });
    const cssW =
      sourceCanvas?.style.width && parseFloat(sourceCanvas.style.width) > 0
        ? sourceCanvas.style.width
        : `${Math.round(viewport.width)}px`;
    const cssH =
      sourceCanvas?.style.height && parseFloat(sourceCanvas.style.height) > 0
        ? sourceCanvas.style.height
        : `${Math.round(viewport.height)}px`;

    const canvas = pageEl.ownerDocument.createElement("canvas");
    canvas.className = "pf-trans-pdf-canvas is-active";
    canvas.setAttribute("data-pf-testid", "pdf-trans-canvas");
    canvas.setAttribute("data-page-number", String(pageNumber));
    canvas.style.width = cssW;
    canvas.style.height = cssH;

    const { dpr, pxW, pxH } = computeCanvasBacking(
      viewport,
      getDevicePixelRatio(pageEl),
      this._maxCanvasPixels
    );
    canvas.width = pxW;
    canvas.height = pxH;

    const ctx2d = canvas.getContext("2d");
    if (ctx2d) {
      if (typeof ctx2d.setTransform === "function") {
        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      const task = page.render({ canvasContext: ctx2d, viewport });
      this._overlayRenderTasks.set(pageNumber, task);
      try {
        await task.promise;
      } catch (err) {
        if (isCancelledError(err)) {
          canvas.width = 0;
          canvas.height = 0;
          return;
        }
        canvas.width = 0;
        canvas.height = 0;
        return;
      } finally {
        if (this._overlayRenderTasks.get(pageNumber) === task) {
          this._overlayRenderTasks.delete(pageNumber);
        }
      }
    }

    if (epoch !== this._loadEpoch || this._mode !== "translated") {
      canvas.width = 0;
      canvas.height = 0;
      return;
    }

    this._onCanvasRendered?.(canvas, pageNumber);

    // Insert right above `.pf-pdf-canvas` and strictly below text/overlay layers
    const anchorBefore =
      pageEl.querySelector(".pf-pdf-text-layer") ??
      pageEl.querySelector(".pf-pdf-overlay-layer");
    if (anchorBefore) {
      pageEl.insertBefore(canvas, anchorBefore);
    } else {
      pageEl.appendChild(canvas);
    }
    if (existingCanvas && existingCanvas !== canvas) {
      existingCanvas.width = 0;
      existingCanvas.height = 0;
      existingCanvas.remove();
    }
    this._renderedOverlayPages.set(pageNumber, sig);
  }

  private _buildSbsLayout(pdfDoc: TransPdfDocumentLike): void {
    const host = this._sbsHostEl;
    if (!host) return;
    const expectedKey = `${this._cacheKey()}:${pdfDoc.numPages}`;
    if (
      this._sbsScrollEl &&
      host.contains(this._sbsScrollEl) &&
      this._sbsScrollEl.getAttribute("data-doc-key") === expectedKey
    ) {
      // Just keep dimensions aligned with current scale
      for (const [p, wrap] of this._sbsPageWraps) {
        const srcPageEl = this._pageEls.get(p);
        if (srcPageEl?.style.width) wrap.style.width = srcPageEl.style.width;
        if (srcPageEl?.style.height) wrap.style.height = srcPageEl.style.height;
      }
      return;
    }

    this._detachSbsScrollSync();
    host.innerHTML = "";
    this._sbsPageWraps.clear();
    this._renderedSbsPages.clear();

    const doc = host.ownerDocument;
    const header = createEl(
      doc,
      "div",
      "pf-trans-sbs-header",
      this._isZh
        ? `译文 PDF · ${this._targetLang.toUpperCase()} (${pdfDoc.numPages} 页)`
        : `Translated PDF · ${this._targetLang.toUpperCase()} (${pdfDoc.numPages}p)`
    );
    host.appendChild(header);

    const scroller = createEl(doc, "div", "pf-trans-sbs-scroll");
    scroller.setAttribute("data-pf-testid", "pdf-trans-sbs-scroll");
    scroller.setAttribute("data-doc-key", expectedKey);

    const fallbackW = Math.round(595 * this._scale);
    const fallbackH = Math.round(842 * this._scale);
    for (let p = 1; p <= pdfDoc.numPages; p++) {
      const wrap = createEl(doc, "div", "pf-trans-sbs-page-wrap");
      wrap.setAttribute("data-page-number", String(p));
      const srcEl = this._pageEls.get(p);
      wrap.style.width = srcEl?.style.width || `${fallbackW}px`;
      wrap.style.height = srcEl?.style.height || `${fallbackH}px`;
      scroller.appendChild(wrap);
      this._sbsPageWraps.set(p, wrap);
    }

    host.appendChild(scroller);
    this._sbsScrollEl = scroller;
    this._attachSbsScrollSync(pdfDoc);
  }

  private async _renderSbsPages(
    pdfDoc: TransPdfDocumentLike,
    visiblePages: number[]
  ): Promise<void> {
    const targets = this._expandPages(visiblePages, pdfDoc.numPages);
    for (const p of targets) {
      await this._renderSingleSbsPage(pdfDoc, p);
    }
  }

  private async _renderSingleSbsPage(
    pdfDoc: TransPdfDocumentLike,
    pageNumber: number
  ): Promise<void> {
    if (this._mode !== "side_by_side") return;
    const wrap = this._sbsPageWraps.get(pageNumber);
    if (!wrap) return;

    const sig = `${this._cacheKey()}@${this._scaleKey()}`;
    const existingCanvas = wrap.querySelector<HTMLCanvasElement>(
      ".pf-trans-sbs-canvas"
    );
    if (existingCanvas && this._renderedSbsPages.get(pageNumber) === sig) {
      return;
    }

    const prevTask = this._sbsRenderTasks.get(pageNumber);
    prevTask?.cancel?.();
    this._sbsRenderTasks.delete(pageNumber);

    const epoch = this._loadEpoch;
    let page: TransPdfPageLike;
    try {
      page = await pdfDoc.getPage(pageNumber);
    } catch {
      return;
    }
    if (epoch !== this._loadEpoch || this._mode !== "side_by_side") return;

    const viewport = page.getViewport({ scale: this._scale });
    wrap.style.width = `${Math.round(viewport.width)}px`;
    wrap.style.height = `${Math.round(viewport.height)}px`;

    const canvas = wrap.ownerDocument.createElement("canvas");
    canvas.className = "pf-trans-sbs-canvas";
    canvas.setAttribute("data-pf-testid", "pdf-trans-sbs-canvas");
    canvas.setAttribute("data-page-number", String(pageNumber));
    canvas.style.width = `${Math.round(viewport.width)}px`;
    canvas.style.height = `${Math.round(viewport.height)}px`;

    const { dpr, pxW, pxH } = computeCanvasBacking(
      viewport,
      getDevicePixelRatio(wrap),
      this._maxCanvasPixels
    );
    canvas.width = pxW;
    canvas.height = pxH;

    const ctx2d = canvas.getContext("2d");
    if (ctx2d) {
      if (typeof ctx2d.setTransform === "function") {
        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      const task = page.render({ canvasContext: ctx2d, viewport });
      this._sbsRenderTasks.set(pageNumber, task);
      try {
        await task.promise;
      } catch (err) {
        if (isCancelledError(err)) {
          canvas.width = 0;
          canvas.height = 0;
          return;
        }
        canvas.width = 0;
        canvas.height = 0;
        return;
      } finally {
        if (this._sbsRenderTasks.get(pageNumber) === task) {
          this._sbsRenderTasks.delete(pageNumber);
        }
      }
    }

    if (epoch !== this._loadEpoch || this._mode !== "side_by_side") {
      canvas.width = 0;
      canvas.height = 0;
      return;
    }

    this._onCanvasRendered?.(canvas, pageNumber);
    wrap.appendChild(canvas);
    if (existingCanvas && existingCanvas !== canvas) {
      existingCanvas.width = 0;
      existingCanvas.height = 0;
      existingCanvas.remove();
    }
    this._renderedSbsPages.set(pageNumber, sig);
  }

  private _syncScrollRatio(from: HTMLElement, to: HTMLElement): void {
    const fromMax = Math.max(0, from.scrollHeight - from.clientHeight);
    const toMax = Math.max(0, to.scrollHeight - to.clientHeight);
    if (fromMax <= 0 || toMax <= 0) return;
    const ratio = Math.max(0, Math.min(1, from.scrollTop / fromMax));
    this._syncingScroll = true;
    try {
      to.scrollTop = Math.round(ratio * toMax);
    } finally {
      this._syncingScroll = false;
    }
  }

  private _attachSourceScrollSync(): void {
    this._detachSourceScrollSync();
    const src = this._sourceScrollEl;
    if (!src) return;
    const handler = () => {
      if (this._syncingScroll || this._mode !== "side_by_side") return;
      const dst = this._sbsScrollEl;
      if (!dst) return;
      this._syncScrollRatio(src, dst);
      const entry = this._docCache.get(this._cacheKey());
      if (entry) {
        const estPage = this._estimateVisiblePage(dst, entry.doc.numPages);
        void this._renderSbsPages(entry.doc, [estPage]);
      }
    };
    this._sourceScrollHandler = handler;
    src.addEventListener("scroll", handler, { passive: true });
  }

  private _detachSourceScrollSync(): void {
    if (this._sourceScrollEl && this._sourceScrollHandler) {
      this._sourceScrollEl.removeEventListener(
        "scroll",
        this._sourceScrollHandler
      );
    }
    this._sourceScrollHandler = null;
  }

  private _attachSbsScrollSync(pdfDoc: TransPdfDocumentLike): void {
    this._detachSbsScrollSync();
    const dst = this._sbsScrollEl;
    if (!dst) return;
    const handler = () => {
      if (this._syncingScroll || this._mode !== "side_by_side") return;
      const src = this._sourceScrollEl;
      if (src) {
        this._syncScrollRatio(dst, src);
      }
      const estPage = this._estimateVisiblePage(dst, pdfDoc.numPages);
      void this._renderSbsPages(pdfDoc, [estPage]);
    };
    this._sbsScrollHandler = handler;
    dst.addEventListener("scroll", handler, { passive: true });
  }

  private _detachSbsScrollSync(): void {
    if (this._sbsScrollEl && this._sbsScrollHandler) {
      this._sbsScrollEl.removeEventListener("scroll", this._sbsScrollHandler);
    }
    this._sbsScrollHandler = null;
  }

  private _estimateVisiblePage(
    scroller: HTMLElement,
    totalPages: number
  ): number {
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (max <= 0 || totalPages <= 1) return 1;
    const ratio = Math.max(0, Math.min(1, scroller.scrollTop / max));
    return Math.max(
      1,
      Math.min(totalPages, Math.round(ratio * (totalPages - 1)) + 1)
    );
  }

  private _cancelAllRenders(): void {
    for (const task of this._overlayRenderTasks.values()) {
      task?.cancel?.();
    }
    this._overlayRenderTasks.clear();
    for (const task of this._sbsRenderTasks.values()) {
      task?.cancel?.();
    }
    this._sbsRenderTasks.clear();
  }

  private _clearOverlayCanvases(): void {
    for (const pageEl of this._pageEls.values()) {
      pageEl
        .querySelectorAll<HTMLCanvasElement>(".pf-trans-pdf-canvas")
        .forEach((c) => {
          c.width = 0;
          c.height = 0;
          c.remove();
        });
    }
    this._renderedOverlayPages.clear();
  }

  private _clearSbsPane(): void {
    this._detachSbsScrollSync();
    if (this._sbsHostEl) {
      this._sbsHostEl
        .querySelectorAll<HTMLCanvasElement>("canvas")
        .forEach((c) => {
          c.width = 0;
          c.height = 0;
        });
      this._sbsHostEl.innerHTML = "";
    }
    this._sbsScrollEl = null;
    this._sbsPageWraps.clear();
    this._renderedSbsPages.clear();
  }

  destroy(): void {
    this._loadEpoch += 1;
    this._cancelAllRenders();
    this._detachSourceScrollSync();
    this._clearOverlayCanvases();
    this._clearSbsPane();
    if (this._statusPillEl) {
      this._statusPillEl.remove();
      this._statusPillEl = null;
    }
    for (const entry of this._docCache.values()) {
      try {
        void entry.doc.destroy?.();
      } catch {
        // Ignore teardown failures
      }
    }
    this._docCache.clear();
    this._docInFlight.clear();
    this._rootEl = null;
    this._sourceScrollEl = null;
    this._sbsHostEl = null;
    this._pageEls = new Map();
    this._altRevealed = false;
  }
}
