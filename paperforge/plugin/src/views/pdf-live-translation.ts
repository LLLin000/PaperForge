/**
 * PaperForge 2.1.0 — 0 ms Live Bilingual Rendering Layer
 *
 * Consumes `trans-layout.json` IR from `native.trans.layout` and projects
 * four instant, zero-reload reading modes over the PDF canvas:
 *   - "original": hides all translation layers (0 ms)
 *   - "overlay": positioned `.pf-trans-overlay-block` per bbox, skipping
 *     `preserve_original_mask === true` blocks (figures, equations, tables),
 *     with instant `Alt` key / hover original-text reveal
 *   - "bilingual": non-overlapping inline companion cards paired per block
 *   - "side_by_side": synced right-hand translated stream pane paired by
 *     `block_id` with bidirectional click/hover cross-highlighting
 *
 * Viewport-first lazy fetch requests only visible pages (+/- 1 prefetch) and
 * caches blocks in memory so mode switches and revisits execute in 0 ms.
 */

export type LiveTransMode =
  | "original"
  | "overlay"
  | "bilingual"
  | "side_by_side";

export interface TransLayoutBlock {
  block_id: string;
  page: number;
  reading_order: number;
  role: string;
  source_bbox: [number, number, number, number];
  source_text: string;
  translated_text: string;
  fitted_font_size_pt: number;
  line_count_est?: number;
  overflow_policy?: string;
  preserve_original_mask: boolean;
  status?: string;
  source_hash?: string;
}

export interface TransLayoutDocument {
  schema_version?: number;
  doc_id?: string;
  target_lang?: string;
  model?: string;
  page_count?: number;
  translated_pages?: number[];
  blocks: TransLayoutBlock[];
}

export interface TransLayoutClient {
  nativeTransLayout?: (
    paperKey: string,
    opts?: { pages?: number[]; targetLang?: string; force?: boolean }
  ) => Promise<
    TransLayoutDocument | { layout?: TransLayoutDocument | null } | null
  >;
}

export const LIVE_TRANS_MODES: ReadonlyArray<{
  id: LiveTransMode;
  labelZh: string;
  labelEn: string;
}> = [
  { id: "original", labelZh: "原文", labelEn: "Orig" },
  { id: "overlay", labelZh: "覆盖", labelEn: "Overlay" },
  { id: "bilingual", labelZh: "双语", labelEn: "Bi" },
  { id: "side_by_side", labelZh: "并排", labelEn: "Split" },
];

export const PRESERVED_TRANS_ROLES = new Set<string>([
  "figure",
  "figure_asset",
  "figure_inner_text",
  "table",
  "table_asset",
  "formula",
  "equation",
  "display_equation",
  "math_block",
  "math",
  "page_header",
  "page_footer",
  "page_number",
  "watermark",
]);

/**
 * Returns true when a block MUST NOT be covered by a translated overlay
 * (e.g., MRI/ROC figures, equations, tables, headers/footers).
 */
export function shouldPreserveOriginalBlock(block: TransLayoutBlock): boolean {
  if (block.preserve_original_mask === true) return true;
  const role = String(block.role ?? "")
    .trim()
    .toLowerCase();
  return PRESERVED_TRANS_ROLES.has(role);
}

/**
 * Computes sorted unique pages covering `visiblePages` plus +/-1 prefetch,
 * clamped to `[1, max(1, totalPages)]`.
 */
export function computePrefetchPages(
  visiblePages: number[],
  totalPages: number
): number[] {
  const maxPage = Math.max(1, Math.floor(totalPages) || 1);
  const out = new Set<number>();
  for (const raw of visiblePages) {
    if (!Number.isFinite(raw)) continue;
    const base = Math.max(1, Math.min(maxPage, Math.round(raw)));
    out.add(base);
    if (base > 1) out.add(base - 1);
    if (base < maxPage) out.add(base + 1);
  }
  return Array.from(out).sort((a, b) => a - b);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function normalizeBbox(
  bbox: readonly number[] | undefined,
  pageSize?: { width: number; height: number } | null
): [number, number, number, number] {
  if (!Array.isArray(bbox) || bbox.length < 4) return [0, 0, 0, 0];
  let rx0 = Number(bbox[0]);
  let ry0 = Number(bbox[1]);
  let rx1 = Number(bbox[2]);
  let ry1 = Number(bbox[3]);
  if (
    !Number.isFinite(rx0) ||
    !Number.isFinite(ry0) ||
    !Number.isFinite(rx1) ||
    !Number.isFinite(ry1)
  ) {
    return [0, 0, 0, 0];
  }
  const maxCoord = Math.max(
    Math.abs(rx0),
    Math.abs(ry0),
    Math.abs(rx1),
    Math.abs(ry1)
  );
  if (maxCoord > 1.05) {
    const pw =
      pageSize && Number.isFinite(pageSize.width) && pageSize.width > 0
        ? pageSize.width
        : 595;
    const ph =
      pageSize && Number.isFinite(pageSize.height) && pageSize.height > 0
        ? pageSize.height
        : 842;
    rx0 /= pw;
    ry0 /= ph;
    rx1 /= pw;
    ry1 /= ph;
  }
  const x0 = clamp01(rx0);
  const y0 = clamp01(ry0);
  const x1 = clamp01(rx1);
  const y1 = clamp01(ry1);
  return [
    Math.min(x0, x1),
    Math.min(y0, y1),
    Math.max(x0, x1),
    Math.max(y0, y1),
  ];
}

function normalizeBlockRecord(
  raw: Record<string, unknown>,
  fallbackPage: number
): TransLayoutBlock | null {
  const pageRaw = Number(raw.page ?? raw.page_number ?? fallbackPage);
  const page =
    Number.isFinite(pageRaw) && pageRaw >= 1
      ? Math.floor(pageRaw)
      : fallbackPage;
  if (!Number.isFinite(page) || page < 1) return null;
  const rawBbox = Array.isArray(raw.source_bbox)
    ? raw.source_bbox
    : Array.isArray(raw.bbox)
      ? raw.bbox
      : [];
  const bbox: [number, number, number, number] = [
    Number(rawBbox[0] ?? 0),
    Number(rawBbox[1] ?? 0),
    Number(rawBbox[2] ?? 0),
    Number(rawBbox[3] ?? 0),
  ];
  const srcText = String(raw.source_text ?? raw.src_text ?? "");
  const dstText = String(
    raw.translated_text ?? raw.target_text ?? raw.text ?? ""
  );
  const blockId = String(
    raw.block_id ?? raw.id ?? `p${page}_b${raw.reading_order ?? 0}`
  );
  const role = String(raw.role ?? "body_paragraph");
  const fontSize = Number(raw.fitted_font_size_pt ?? raw.font_size_pt ?? 9);
  const readingOrder = Number(raw.reading_order ?? 0);
  return {
    block_id: blockId,
    page,
    reading_order: Number.isFinite(readingOrder) ? readingOrder : 0,
    role,
    source_bbox: bbox,
    source_text: srcText,
    translated_text: dstText,
    fitted_font_size_pt:
      Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 9,
    line_count_est:
      typeof raw.line_count_est === "number" ? raw.line_count_est : undefined,
    overflow_policy:
      typeof raw.overflow_policy === "string" ? raw.overflow_policy : undefined,
    preserve_original_mask: raw.preserve_original_mask === true,
    status: typeof raw.status === "string" ? raw.status : undefined,
    source_hash:
      typeof raw.source_hash === "string" ? raw.source_hash : undefined,
  };
}

/**
 * Unwraps `native.trans.layout` responses regardless of whether the caller
 * received a direct `TransLayoutDocument`, a `NativeTransLayoutDto` wrapper
 * (`{ cached, layout: { blocks } }`), or a raw RPC envelope (`{ data: { layout } }`).
 */
export function unwrapTransLayoutDocument(
  raw: unknown
): TransLayoutDocument | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  let obj = raw as Record<string, unknown>;
  if (
    !Array.isArray(obj.blocks) &&
    obj.data &&
    typeof obj.data === "object" &&
    !Array.isArray(obj.data)
  ) {
    obj = obj.data as Record<string, unknown>;
  }
  if (
    !Array.isArray(obj.blocks) &&
    obj.layout &&
    typeof obj.layout === "object" &&
    !Array.isArray(obj.layout)
  ) {
    obj = obj.layout as Record<string, unknown>;
  }
  const blocks: TransLayoutBlock[] = [];
  if (Array.isArray(obj.blocks)) {
    for (const item of obj.blocks) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const norm = normalizeBlockRecord(item as Record<string, unknown>, 1);
      if (norm) blocks.push(norm);
    }
  } else if (Array.isArray(obj.pages)) {
    obj.pages.forEach((pg, idx) => {
      if (!pg || typeof pg !== "object" || Array.isArray(pg)) return;
      const pgObj = pg as Record<string, unknown>;
      const pgNum = Number(pgObj.page ?? pgObj.page_number ?? idx + 1);
      if (!Array.isArray(pgObj.blocks)) return;
      for (const item of pgObj.blocks) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const norm = normalizeBlockRecord(
          item as Record<string, unknown>,
          pgNum
        );
        if (norm) blocks.push(norm);
      }
    });
  } else if (
    obj.pages &&
    typeof obj.pages === "object" &&
    !Array.isArray(obj.pages)
  ) {
    for (const [k, pg] of Object.entries(
      obj.pages as Record<string, unknown>
    )) {
      if (!pg || typeof pg !== "object" || Array.isArray(pg)) continue;
      const pgNum = Number(k);
      const pgObj = pg as Record<string, unknown>;
      if (!Array.isArray(pgObj.blocks)) continue;
      for (const item of pgObj.blocks) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const norm = normalizeBlockRecord(
          item as Record<string, unknown>,
          pgNum
        );
        if (norm) blocks.push(norm);
      }
    }
  } else {
    return null;
  }
  const translatedPages = Array.isArray(obj.translated_pages)
    ? obj.translated_pages
        .map((p) => Number(p))
        .filter((p) => Number.isFinite(p) && p >= 1)
    : undefined;
  return {
    schema_version:
      typeof obj.schema_version === "number" ? obj.schema_version : undefined,
    doc_id: typeof obj.doc_id === "string" ? obj.doc_id : undefined,
    target_lang:
      typeof obj.target_lang === "string" ? obj.target_lang : undefined,
    model: typeof obj.model === "string" ? obj.model : undefined,
    page_count: typeof obj.page_count === "number" ? obj.page_count : undefined,
    translated_pages: translatedPages,
    blocks,
  };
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

export interface PdfLiveTranslationOptions {
  initialMode?: LiveTransMode;
  targetLang?: string;
  onModeChange?: (mode: LiveTransMode, prevMode: LiveTransMode) => void;
  onActiveBlockChange?: (blockId: string | null) => void;
}

export class PdfLiveTranslationController {
  private _mode: LiveTransMode;
  private _paperKey = "";
  private _targetLang: string;
  private _pageBlocks = new Map<number, TransLayoutBlock[]>();
  private _fetchedPages = new Set<number>();
  private _inFlight = new Map<string, Promise<TransLayoutDocument | null>>();
  private _altRevealed = false;
  private _activeBlockId: string | null = null;
  private _rootEl: HTMLElement | null = null;
  private _pageEls: Map<number, HTMLElement> = new Map();
  private _pageSizes: Map<number, { width: number; height: number }> =
    new Map();
  private _sbsHostEl: HTMLElement | null = null;
  private _projectedMode: LiveTransMode | null = null;
  private _cacheVersion = 0;
  private _projectedVersion = -1;
  private _onModeChange?: (
    mode: LiveTransMode,
    prevMode: LiveTransMode
  ) => void;
  private _onActiveBlockChange?: (blockId: string | null) => void;
  private _lastRequestCount = 0;

  constructor(opts: PdfLiveTranslationOptions = {}) {
    this._mode = opts.initialMode ?? "original";
    this._targetLang = opts.targetLang ?? "zh";
    this._onModeChange = opts.onModeChange;
    this._onActiveBlockChange = opts.onActiveBlockChange;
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

  getActiveBlockId(): string | null {
    return this._activeBlockId;
  }

  getRequestCount(): number {
    return this._lastRequestCount;
  }

  getCachedPages(): number[] {
    return Array.from(this._pageBlocks.keys()).sort((a, b) => a - b);
  }

  getBlocksForPage(page: number): TransLayoutBlock[] {
    return this._pageBlocks.get(page) ?? [];
  }

  attachContainers(
    rootEl: HTMLElement | null,
    pageEls: Map<number, HTMLElement>,
    sbsHostEl: HTMLElement | null
  ): void {
    this._rootEl = rootEl;
    this._pageEls = pageEls;
    this._sbsHostEl = sbsHostEl;
    this._syncRootAttrs();
  }

  setPageSizes(
    sizes: Map<number, { width: number; height: number }> | null | undefined
  ): void {
    this._pageSizes = sizes ?? new Map();
  }

  setPaper(paperKey: string, targetLang?: string): void {
    const nextLang = (targetLang || this._targetLang || "zh").trim() || "zh";
    const nextKey = (paperKey || "").trim();
    if (nextKey === this._paperKey && nextLang === this._targetLang) return;
    this._paperKey = nextKey;
    this._targetLang = nextLang;
    this._pageBlocks.clear();
    this._fetchedPages.clear();
    this._inFlight.clear();
    this._activeBlockId = null;
    this._altRevealed = false;
    this._cacheVersion += 1;
    this._projectedVersion = -1;
    this._projectedMode = null;
    this._syncRootAttrs();
    this.projectAll(true);
  }

  /**
   * 0 ms synchronous mode switch over in-memory cached blocks.
   * Never reloads PDFium or clears rendered PDF canvases.
   */
  setMode(mode: LiveTransMode, opts: { notify?: boolean } = {}): void {
    const prev = this._mode;
    this._mode = mode;
    if (mode !== "overlay" && this._altRevealed) {
      this._altRevealed = false;
    }
    this._syncRootAttrs();
    this.projectAll(true);
    if (opts.notify !== false && prev !== mode) {
      this._onModeChange?.(mode, prev);
    }
  }

  /**
   * Instant 0 ms toggle revealing original PDF text beneath overlay blocks.
   */
  setAltReveal(revealed: boolean): void {
    const next = Boolean(revealed);
    if (this._altRevealed === next) return;
    this._altRevealed = next;
    this._syncRootAttrs();
  }

  attachAltKeyListeners(target: Window | HTMLElement): () => void {
    const onKeyDown = (ev: Event) => {
      const ke = ev as KeyboardEvent;
      if (ke.key === "Alt" && this._mode === "overlay") {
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
   * Merges a `trans-layout.json` document into the in-memory page cache.
   */
  ingestLayout(doc: TransLayoutDocument, requestedPages?: number[]): void {
    const grouped = new Map<number, TransLayoutBlock[]>();
    for (const block of doc.blocks ?? []) {
      const p = Number(block.page);
      if (!Number.isFinite(p) || p < 1) continue;
      let list = grouped.get(p);
      if (!list) {
        list = [];
        grouped.set(p, list);
      }
      list.push(block);
    }
    for (const [p, list] of grouped) {
      list.sort((a, b) => (a.reading_order ?? 0) - (b.reading_order ?? 0));
      this._pageBlocks.set(p, list);
      this._fetchedPages.add(p);
    }
    if (Array.isArray(doc.translated_pages)) {
      for (const p of doc.translated_pages) {
        if (Number.isFinite(p) && p >= 1) this._fetchedPages.add(p);
      }
    }
    if (Array.isArray(requestedPages)) {
      for (const p of requestedPages) {
        if (Number.isFinite(p) && p >= 1) this._fetchedPages.add(p);
      }
    }
    this._cacheVersion += 1;
  }

  /**
   * Viewport-first lazy fetch: requests ONLY visible pages +/- 1 prefetch
   * that are not already cached in memory.
   */
  async ensurePagesLoaded(
    client: TransLayoutClient | null | undefined,
    visiblePages: number[],
    totalPages: number
  ): Promise<number[]> {
    if (!this._paperKey || !client?.nativeTransLayout) return [];
    const targetPages = computePrefetchPages(visiblePages, totalPages);
    const needed = targetPages.filter(
      (p) => !this._fetchedPages.has(p) && !this._pageBlocks.has(p)
    );
    if (needed.length === 0) return [];

    const reqKey = `${this._paperKey}:${this._targetLang}:${needed.join(",")}`;
    const existing = this._inFlight.get(reqKey);
    if (existing) {
      await existing;
      return needed;
    }

    const paperKey = this._paperKey;
    const lang = this._targetLang;
    this._lastRequestCount += 1;

    const promise = client
      .nativeTransLayout(paperKey, { pages: needed, targetLang: lang })
      .then((res) => {
        if (this._paperKey !== paperKey || this._targetLang !== lang)
          return null;
        const doc = unwrapTransLayoutDocument(res);
        if (doc && Array.isArray(doc.blocks)) {
          this.ingestLayout(doc, needed);
          if (this._mode !== "original") {
            this.projectAll(true);
          }
        }
        return doc;
      })
      .catch(() => null)
      .finally(() => {
        this._inFlight.delete(reqKey);
      });

    this._inFlight.set(reqKey, promise);
    await promise;
    return needed;
  }

  setActiveBlock(blockId: string | null): void {
    const next = blockId ? String(blockId) : null;
    if (this._activeBlockId === next) return;
    this._activeBlockId = next;
    const scopes: Array<HTMLElement | null> = [this._rootEl, this._sbsHostEl];
    for (const scope of scopes) {
      if (!scope) continue;
      scope
        .querySelectorAll<HTMLElement>("[data-block-id].is-cross-active")
        .forEach((el) => el.classList.remove("is-cross-active"));
      if (next) {
        scope.querySelectorAll<HTMLElement>("[data-block-id]").forEach((el) => {
          if (el.getAttribute("data-block-id") === next) {
            el.classList.add("is-cross-active");
          }
        });
      }
    }
    this._onActiveBlockChange?.(next);
  }

  projectAll(force = false): void {
    if (
      !force &&
      this._projectedMode === this._mode &&
      this._projectedVersion === this._cacheVersion
    ) {
      return;
    }
    this._projectedMode = this._mode;
    this._projectedVersion = this._cacheVersion;

    const mode = this._mode;
    this._syncRootAttrs();

    // Clear or update overlay & bilingual layers inside every page wrapper
    for (const [page, pageEl] of this._pageEls) {
      this._clearPageLayers(pageEl);
      if (mode === "overlay") {
        this._renderOverlayForPage(page, pageEl);
      } else if (mode === "bilingual") {
        this._renderBilingualForPage(page, pageEl);
      } else if (mode === "side_by_side") {
        this._renderSourceAnchorsForPage(page, pageEl);
      }
    }

    // Side-by-side right-hand synced stream pane
    if (this._sbsHostEl) {
      if (mode === "side_by_side") {
        this._sbsHostEl.classList.remove("pf-is-hidden");
        this._renderSideBySidePane(this._sbsHostEl);
      } else {
        this._sbsHostEl.classList.add("pf-is-hidden");
        this._sbsHostEl.innerHTML = "";
      }
    }
  }

  private _syncRootAttrs(): void {
    if (!this._rootEl) return;
    this._rootEl.setAttribute("data-trans-mode", this._mode);
    if (this._altRevealed && this._mode === "overlay") {
      this._rootEl.setAttribute("data-alt-reveal", "true");
      this._rootEl.classList.add("is-alt-reveal");
    } else {
      this._rootEl.removeAttribute("data-alt-reveal");
      this._rootEl.classList.remove("is-alt-reveal");
    }
  }

  private _clearPageLayers(pageEl: HTMLElement): void {
    pageEl
      .querySelectorAll(
        ".pf-trans-overlay-layer, .pf-trans-bilingual-layer, .pf-trans-anchor-layer"
      )
      .forEach((el) => el.remove());
  }

  private _bindCrossHighlight(el: HTMLElement, blockId: string): void {
    el.setAttribute("data-block-id", blockId);
    el.addEventListener("mouseenter", () => {
      this.setActiveBlock(blockId);
    });
    el.addEventListener("mouseleave", () => {
      if (this._activeBlockId === blockId) {
        this.setActiveBlock(null);
      }
    });
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.setActiveBlock(blockId);
      const targetScope =
        el.closest(".pf-trans-side-by-side-pane") !== null
          ? this._rootEl
          : this._sbsHostEl;
      if (!targetScope) return;
      const peer = Array.from(
        targetScope.querySelectorAll<HTMLElement>("[data-block-id]")
      ).find(
        (node) => node !== el && node.getAttribute("data-block-id") === blockId
      );
      if (peer && typeof peer.scrollIntoView === "function") {
        peer.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  }

  private _renderOverlayForPage(page: number, pageEl: HTMLElement): void {
    const blocks = this._pageBlocks.get(page);
    if (!blocks || blocks.length === 0) return;

    const host =
      pageEl.querySelector<HTMLElement>(".pf-pdf-overlay-layer") ?? pageEl;
    const doc = pageEl.ownerDocument;
    const layer = createEl(doc, "div", "pf-trans-overlay-layer");
    layer.setAttribute("data-pf-testid", `trans-overlay-page-${page}`);
    layer.setAttribute("data-page", String(page));

    for (const block of blocks) {
      // Never cover MRI/ROC figures, equations, tables, headers/footers!
      if (shouldPreserveOriginalBlock(block)) continue;
      const text = String(block.translated_text ?? "").trim();
      if (!text) continue;

      const [x0, y0, x1, y1] = normalizeBbox(
        block.source_bbox,
        this._pageSizes.get(page)
      );
      const widthPct = Math.max(0, (x1 - x0) * 100);
      const heightPct = Math.max(0, (y1 - y0) * 100);
      if (widthPct <= 0 || heightPct <= 0) continue;

      const el = createEl(doc, "div", "pf-trans-overlay-block", text);
      el.setAttribute("data-pf-testid", "trans-overlay-block");
      el.setAttribute("data-role", String(block.role || "body_paragraph"));
      el.setAttribute(
        "title",
        block.source_text
          ? `按住 Alt 查看原文\n${block.source_text.slice(0, 180)}`
          : "按住 Alt 查看原文"
      );
      el.style.left = `${(x0 * 100).toFixed(2)}%`;
      el.style.top = `${(y0 * 100).toFixed(2)}%`;
      el.style.width = `${widthPct.toFixed(2)}%`;
      el.style.height = `${heightPct.toFixed(2)}%`;
      const pt = Number(block.fitted_font_size_pt);
      if (Number.isFinite(pt) && pt > 0) {
        el.style.fontSize = `${Math.max(6.5, Math.min(24, pt)).toFixed(2)}pt`;
      }
      if (this._activeBlockId === block.block_id) {
        el.classList.add("is-cross-active");
      }
      this._bindCrossHighlight(el, block.block_id);
      layer.appendChild(el);
    }

    if (layer.childElementCount > 0) {
      host.appendChild(layer);
    }
  }

  private _renderBilingualForPage(page: number, pageEl: HTMLElement): void {
    const blocks = this._pageBlocks.get(page);
    if (!blocks || blocks.length === 0) return;

    const doc = pageEl.ownerDocument;
    const layer = createEl(doc, "div", "pf-trans-bilingual-layer");
    layer.setAttribute("data-pf-testid", `trans-bilingual-page-${page}`);
    layer.setAttribute("data-page", String(page));

    const header = createEl(
      doc,
      "div",
      "pf-trans-bilingual-head",
      `P${page} · 双语伴读`
    );
    layer.appendChild(header);

    for (const block of blocks) {
      if (shouldPreserveOriginalBlock(block)) continue;
      const zh = String(block.translated_text ?? "").trim();
      const src = String(block.source_text ?? "").trim();
      if (!zh && !src) continue;

      const card = createEl(doc, "div", "pf-trans-bilingual-card");
      card.setAttribute("data-pf-testid", "trans-bilingual-card");
      if (src) {
        card.appendChild(createEl(doc, "div", "pf-trans-bilingual-src", src));
      }
      if (zh) {
        card.appendChild(createEl(doc, "div", "pf-trans-bilingual-dst", zh));
      }
      if (this._activeBlockId === block.block_id) {
        card.classList.add("is-cross-active");
      }
      this._bindCrossHighlight(card, block.block_id);
      layer.appendChild(card);
    }

    if (layer.childElementCount > 1) {
      pageEl.appendChild(layer);
    }
  }

  private _renderSourceAnchorsForPage(page: number, pageEl: HTMLElement): void {
    const blocks = this._pageBlocks.get(page);
    if (!blocks || blocks.length === 0) return;

    const host =
      pageEl.querySelector<HTMLElement>(".pf-pdf-overlay-layer") ?? pageEl;
    const doc = pageEl.ownerDocument;
    const layer = createEl(doc, "div", "pf-trans-anchor-layer");

    for (const block of blocks) {
      if (shouldPreserveOriginalBlock(block)) continue;
      const [x0, y0, x1, y1] = normalizeBbox(
        block.source_bbox,
        this._pageSizes.get(page)
      );
      const widthPct = Math.max(0, (x1 - x0) * 100);
      const heightPct = Math.max(0, (y1 - y0) * 100);
      if (widthPct <= 0 || heightPct <= 0) continue;

      const anchor = createEl(doc, "div", "pf-trans-source-anchor");
      anchor.style.left = `${(x0 * 100).toFixed(2)}%`;
      anchor.style.top = `${(y0 * 100).toFixed(2)}%`;
      anchor.style.width = `${widthPct.toFixed(2)}%`;
      anchor.style.height = `${heightPct.toFixed(2)}%`;
      if (this._activeBlockId === block.block_id) {
        anchor.classList.add("is-cross-active");
      }
      this._bindCrossHighlight(anchor, block.block_id);
      layer.appendChild(anchor);
    }

    if (layer.childElementCount > 0) {
      host.appendChild(layer);
    }
  }

  private _renderSideBySidePane(host: HTMLElement): void {
    const doc = host.ownerDocument;
    host.innerHTML = "";
    const pages = this.getCachedPages();

    const header = createEl(doc, "div", "pf-trans-sbs-header");
    header.appendChild(
      createEl(
        doc,
        "span",
        "pf-trans-sbs-title",
        `译文并排 (${this._targetLang})`
      )
    );
    host.appendChild(header);

    const stream = createEl(doc, "div", "pf-trans-sbs-stream");
    let count = 0;

    for (const page of pages) {
      const blocks = this._pageBlocks.get(page) ?? [];
      const translatable = blocks.filter(
        (b) =>
          !shouldPreserveOriginalBlock(b) &&
          String(b.translated_text ?? "").trim()
      );
      if (translatable.length === 0) continue;

      const section = createEl(doc, "section", "pf-trans-sbs-page");
      section.setAttribute("data-page", String(page));
      section.appendChild(
        createEl(doc, "div", "pf-trans-sbs-page-label pf-tnum", `P${page}`)
      );

      for (const block of translatable) {
        const item = createEl(
          doc,
          "div",
          "pf-trans-sbs-block",
          String(block.translated_text).trim()
        );
        item.setAttribute("data-pf-testid", "trans-sbs-block");
        item.setAttribute("data-role", String(block.role || "body_paragraph"));
        if (this._activeBlockId === block.block_id) {
          item.classList.add("is-cross-active");
        }
        this._bindCrossHighlight(item, block.block_id);
        section.appendChild(item);
        count += 1;
      }

      stream.appendChild(section);
    }

    if (count === 0) {
      stream.appendChild(
        createEl(
          doc,
          "div",
          "pf-trans-sbs-empty",
          "暂无译文缓存，滚动或点击刷新以按页生成"
        )
      );
    }
    host.appendChild(stream);
  }

  destroy(): void {
    for (const [, pageEl] of this._pageEls) {
      this._clearPageLayers(pageEl);
    }
    if (this._sbsHostEl) {
      this._sbsHostEl.innerHTML = "";
      this._sbsHostEl.classList.add("pf-is-hidden");
    }
    if (this._rootEl) {
      this._rootEl.removeAttribute("data-trans-mode");
      this._rootEl.removeAttribute("data-alt-reveal");
      this._rootEl.classList.remove("is-alt-reveal");
    }
    this._pageBlocks.clear();
    this._fetchedPages.clear();
    this._inFlight.clear();
  }
}
