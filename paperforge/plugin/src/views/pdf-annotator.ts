import * as obsidian from "obsidian";
import {
  App,
  EventRef,
  ItemView,
  Platform,
  TFile,
  WorkspaceLeaf,
  loadPdfJs,
} from "obsidian";
import { pfNotify } from "../services/notify";
import {
  getReadingProgress,
  saveReadingProgress,
  type ReadingSurfaceMode,
} from "../services/reading-progress";
import {
  PdfLiveTranslationController,
  loadTransPdfDocument,
  normalizeLiveTransMode,
  openTransSettings,
  renderTransConfirmBar,
  type LiveTransMode,
  type TransPaperStatusLike,
  type TransPdfClient,
} from "./pdf-live-translation";
import type { ToastQueue } from "../uikit/toast";

function escapeAnnIdForSelector(id: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    try {
      return CSS.escape(id);
    } catch {
      // fall through to manual escaping
    }
  }
  return id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function queryAllSafe(root: Element, selector: string): HTMLElement[] {
  try {
    return Array.from(root.querySelectorAll(selector)) as HTMLElement[];
  } catch {
    return [];
  }
}

function resolveMenuClass(): (new () => obsidian.Menu) | null {
  try {
    const mod = (obsidian as unknown as Record<string, unknown>)["Menu"];
    if (typeof mod === "function") {
      return mod as new () => obsidian.Menu;
    }
  } catch {
    // Partial mock fallback in tests without Menu
  }
  return null;
}

function createSafeComponent(): obsidian.Component {
  try {
    const mod = (obsidian as unknown as Record<string, unknown>)["Component"];
    if (typeof mod === "function") {
      return new (mod as new () => obsidian.Component)();
    }
  } catch {
    // Partial mock fallback in tests without Component
  }
  return {
    load() {},
    unload() {},
    addChild<T>(c: T): T {
      return c;
    },
    register() {},
    registerEvent() {},
    registerDomEvent() {},
    registerInterval(id: number): number {
      return id;
    },
  } as unknown as obsidian.Component;
}
import { VIEW_TYPE_PAPERFORGE, VIEW_TYPE_PAPERFORGE_PDF } from "../constants";
import { t, getActiveLang } from "../i18n";
import { formatHumanError } from "../services/feedback";
import type {
  AnnotationColor,
  AnnotationIntent,
  AnnotationKind,
  AnnotationStyleDto,
  NativeReconstructStatusDto,
  PaperForgeClient,
  PaperPdfContextDto,
  PdfAnnotationDto,
  ReconstructLangMode,
  ReconstructLayoutMode,
} from "../client/paperforge-client";
import {
  ReconstructReaderController,
  annotationsToReconstructHighlights,
  type ReconstructHighlightItem,
  type ReconstructSelectionPayload,
} from "./reconstruct-reader";
import { createPfIconBtn, setPfIcon, type PfIconName } from "./icons";
import { openVaultFileSafely } from "./paper-interactions";
import {
  applyOklabDarkModeToCanvas,
  extractPageImagePreserveRects,
} from "./pdf-dark-mode";
import { LAYER_PRIORITY, type LayerStack } from "../uikit/layer-stack";
import {
  formatPdfShortcutLabel,
  layoutMarginRailCards,
  resolvePdfKeyAction,
} from "./pdf-keymap";
import {
  hasRichVisualSyntax,
  renderRichAnnotationContent,
} from "./pdf-rich-render";
import {
  buildPageTextModel,
  findHeadingRectByTitle,
  findTextMatchesInModel,
  formatMarkdownBlockquote,
  hitTestPoint,
  multiplyPdfTransform,
  normalizeQuoteText,
  normalizeSelectionRects,
  resolveTranslatedHeadingRect,
  selectLineOrParagraphAt,
  selectRange,
  selectWordAt,
  type PageTextModel,
  type PdfTextContentLike,
  type PdfViewportLike,
  type SimpleRectLike,
  type TextPosition,
} from "./pdf-selection-engine";

export { multiplyPdfTransform, normalizeSelectionRects, type SimpleRectLike };

export type ReaderSurfaceMode = "pdf" | "reconstruct";

export interface PdfAnnotatorOpenState {
  paperKey: string;
  page?: number;
  annId?: string;
  focusRects?: number[][];
  focusLabel?: string;
  targetId?: string;
}

/**
 * Deep-link landing resolution: when an annotation id is supplied its own
 * page wins over an explicit page param (callers often carry a stale page
 * from list position). Page is clamped to [1, totalPages]; unknown ann is
 * reported, never thrown.
 */
export function resolvePdfDeepLinkTarget(
  page: number | undefined,
  annId: string | undefined,
  annotations: ReadonlyArray<{ ann_id: string; page: number }>,
  totalPages: number
): {
  page: number | undefined;
  requestedPage: number | undefined;
  annId: string | undefined;
  annFound: boolean;
  clamped: boolean;
} {
  const total = Math.max(1, Math.trunc(totalPages) || 1);
  const ann = annId ? annotations.find((a) => a.ann_id === annId) : undefined;
  const requestedPage = page;
  let effective: number | undefined;
  let clamped = false;
  if (ann) {
    effective = Math.max(1, Math.min(total, Math.trunc(ann.page) || 1));
    clamped = ann.page < 1 || ann.page > total;
  } else if (page !== undefined) {
    const p = Math.trunc(page);
    effective = Math.max(1, Math.min(total, Number.isFinite(p) ? p : 1));
    clamped = effective !== p;
  }
  return {
    page: effective,
    requestedPage,
    annId: ann ? ann.ann_id : annId,
    annFound: !!ann,
    clamped,
  };
}

interface PdfPluginHost {
  getClient(): PaperForgeClient;
  toastQueue?: ToastQueue;
}

interface PdfPageLike {
  getViewport(params: { scale: number }): PdfViewportLike;
  render(params: {
    canvasContext: CanvasRenderingContext2D;
    viewport: PdfViewportLike;
    transform?: number[];
  }): { promise: Promise<void>; cancel?: () => void };
  getTextContent(): Promise<PdfTextContentLike>;
  getOperatorList?: () => Promise<{
    fnArray: ArrayLike<number>;
    argsArray: ArrayLike<unknown>;
  }>;
}

interface PdfOutlineItem {
  title?: string;
  dest?: unknown;
  items?: PdfOutlineItem[];
}

interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageLike>;
  getOutline?: () => Promise<PdfOutlineItem[] | null>;
  getDestination?: (dest: string) => Promise<unknown[] | null>;
  getPageIndex?: (ref: unknown) => Promise<number>;
  destroy?: () => Promise<void> | void;
}

export type PdfReadingTheme = "paper" | "sepia" | "dark";
const PDF_THEME_STORAGE_KEY = "pf-pdf-reading-theme";
const PDF_READING_THEMES: readonly PdfReadingTheme[] = [
  "paper",
  "sepia",
  "dark",
];

type SidebarTab = "thumbs" | "toc" | "figures" | "annotations";
type HighlightKind = "highlight" | "underline" | "strikethrough";
type MarkupTool = "select" | "area" | "ink" | "shape" | "textbox" | "note";
type ShapeSubtype = "rect" | "ellipse" | "arrow" | "line";
type AuthorFilter = "all" | "user" | "agent";

type UndoEntry =
  | { type: "delete"; ann: PdfAnnotationDto }
  | { type: "create"; annId: string; page: number }
  | {
      type: "update";
      annId: string;
      page: number;
      prev: {
        color: AnnotationColor | string;
        comment: string;
        intent?: AnnotationIntent | string;
        tags?: string[];
        style?: AnnotationStyleDto;
      };
    }
  | { type: "adopt"; ann: PdfAnnotationDto };

const PREVIEW_HIGHLIGHT_SWATCHES: Array<{
  id: AnnotationColor;
  hex: string;
  zh: string;
  en: string;
}> = [
  { id: "yellow", hex: "#fde047", zh: "黄色", en: "Yellow" },
  { id: "green", hex: "#86efac", zh: "绿色", en: "Green" },
  { id: "blue", hex: "#93c5fd", zh: "蓝色", en: "Blue" },
  { id: "pink", hex: "#f9a8d4", zh: "粉色", en: "Pink" },
  { id: "purple", hex: "#d8b4fe", zh: "紫色", en: "Purple" },
];

const MARKUP_STROKE_SWATCHES: Array<{
  id: AnnotationColor;
  hex: string;
  zh: string;
  en: string;
}> = [
  { id: "red", hex: "#d64545", zh: "红色", en: "Red" },
  { id: "purple", hex: "#5b45c9", zh: "主色紫", en: "Violet" },
  { id: "blue", hex: "#1d4ed8", zh: "蓝色", en: "Blue" },
  { id: "green", hex: "#1f8a5b", zh: "绿色", en: "Green" },
  { id: "ink", hex: "#1c1b19", zh: "墨黑", en: "Ink" },
];

const STROKE_WIDTHS = [1.5, 2.5, 4];
/**
 * Dynamic CSS-class registry for box-rendered PDF annotations.
 *
 * Retention contract (PDF-005/PDF-006/PDF-007, A11Y-009): every class below
 * is constructed at runtime, so a dead-CSS purge cannot see the usage in
 * styles.css. Keep the matching rules in styles.css — guarded by
 * tests/pdf-annotation-css-contract.test.ts, which fails if a live rule is
 * deleted. The Record maps are exhaustive over the client types, so adding
 * an AnnotationColor/BoxKind must add its class here (and its CSS rule).
 */
export type PdfAnnotationBoxKind =
  | "highlight"
  | "underline"
  | "strikethrough"
  | "area"
  | "note"
  | "textbox"
  | "margin";

/** Every AnnotationColor; exhaustive so a new client color breaks the build until registered. */
export const PDF_ANNOTATION_COLOR_CLASSES: { [K in AnnotationColor]: string } =
  {
    yellow: "pf-pdf-ann--yellow",
    green: "pf-pdf-ann--green",
    blue: "pf-pdf-ann--blue",
    pink: "pf-pdf-ann--pink",
    red: "pf-pdf-ann--red",
    purple: "pf-pdf-ann--purple",
    ink: "pf-pdf-ann--ink",
    gray: "pf-pdf-ann--gray",
    transparent: "pf-pdf-ann--transparent",
  };

export const PDF_ANNOTATION_DEFAULT_COLOR: AnnotationColor = "yellow";
export const PDF_ANNOTATION_BOX_CLASS = "pf-pdf-ann-box";
export const PDF_ANNOTATION_AGENT_CLASS = "pf-pdf-hl-agent";
export const PDF_ANNOTATION_MARGIN_BRACKET_CLASS = "pf-pdf-margin-bracket";
export const PDF_ANNOTATION_KIND_CLASSES: {
  [K in PdfAnnotationBoxKind]: string;
} = {
  highlight: "pf-pdf-ann-kind--highlight",
  underline: "pf-pdf-ann-kind--underline",
  strikethrough: "pf-pdf-ann-kind--strikethrough",
  area: "pf-pdf-ann-kind--area",
  note: "pf-pdf-ann-kind--note",
  textbox: "pf-pdf-ann-kind--textbox",
  margin: "pf-pdf-ann-kind--margin",
};
export const PDF_ANNOTATION_ALL_COLORS: readonly AnnotationColor[] = [
  "yellow",
  "green",
  "blue",
  "pink",
  "red",
  "purple",
  "ink",
  "gray",
  "transparent",
];
export const PDF_ANNOTATION_HIGHLIGHT_COLORS: readonly AnnotationColor[] = [
  "yellow",
  "green",
  "blue",
  "pink",
  "red",
  "purple",
];
export const PDF_ANNOTATION_BOX_KINDS: readonly PdfAnnotationBoxKind[] = [
  "highlight",
  "underline",
  "strikethrough",
  "area",
  "note",
  "textbox",
  "margin",
];
export function pdfAnnotationColorClass(color?: string | null): string {
  const key = (color || PDF_ANNOTATION_DEFAULT_COLOR) as AnnotationColor;
  return (
    PDF_ANNOTATION_COLOR_CLASSES[key] ||
    PDF_ANNOTATION_COLOR_CLASSES[PDF_ANNOTATION_DEFAULT_COLOR]
  );
}
export function buildPdfAnnotationBoxClasses(ann: {
  color?: string | null;
  kind: PdfAnnotationBoxKind;
  author?: string | null;
}): string[] {
  const classes = [
    PDF_ANNOTATION_BOX_CLASS,
    pdfAnnotationColorClass(ann.color),
    PDF_ANNOTATION_KIND_CLASSES[ann.kind],
  ];
  if (ann.author === "agent") classes.push(PDF_ANNOTATION_AGENT_CLASS);
  if (ann.kind === "margin") classes.push(PDF_ANNOTATION_MARGIN_BRACKET_CLASS);
  return classes;
}
const TEXTBOX_FONT_SIZES = [12, 14, 16];

let pdfViewLayerSeq = 0;

/**
 * Pure scale calculator for smart column focus (`z` shortcut).
 * On 1-column pages, caps scale at `fitWidthScale * 1.35` so single-column
 * pages never overshoot into awkward horizontal panning.
 */
export function computeSmartColumnZoomScale(params: {
  isTwoCol: boolean;
  colFrac: number;
  baseW: number;
  availW: number;
  fitWidthScale: number;
}): number {
  const safeBaseW = Math.max(100, params.baseW || 612);
  const safeAvailW = Math.max(240, params.availW || 640);
  const safeColFrac = Math.max(0.28, Math.min(0.95, params.colFrac || 0.48));
  const raw = (safeAvailW * 0.94) / (safeBaseW * safeColFrac);
  if (!params.isTwoCol) {
    const safeFit = Math.max(
      0.5,
      params.fitWidthScale || safeAvailW / safeBaseW
    );
    const maxOneCol = Math.min(3.0, safeFit * 1.35);
    return Math.max(Math.min(1.0, maxOneCol), Math.min(maxOneCol, raw));
  }
  return Math.max(1.25, Math.min(3.0, raw));
}

function setArrowIconSvg(
  el: HTMLElement,
  dir: "left" | "right",
  size = 14
): void {
  const doc = el.ownerDocument || document;
  el.textContent = "";
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "pf-icon");
  svg.setAttribute("data-icon", dir === "left" ? "arrow-left" : "arrow-right");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.65");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const p1 = doc.createElementNS("http://www.w3.org/2000/svg", "path");
  p1.setAttribute("d", dir === "left" ? "M19 12H5" : "M5 12h14");
  const p2 = doc.createElementNS("http://www.w3.org/2000/svg", "path");
  p2.setAttribute("d", dir === "left" ? "m12 19-7-7 7-7" : "m12 5 7 7-7 7");
  svg.appendChild(p1);
  svg.appendChild(p2);
  el.appendChild(svg);
}

function lbl(zh: string, en: string): string {
  return t("pdf_filter_all") === "All" ? en : zh;
}

export function resolvePdfResourceUrl(
  app: App,
  ctx: PaperPdfContextDto
): string {
  if (ctx.is_vault_relative && ctx.pdf_vault_rel) {
    return app.vault.adapter.getResourcePath(ctx.pdf_vault_rel);
  }
  const abs = (ctx.pdf_abs_path || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!abs) return "";
  const prefix = Platform.resourcePathPrefix || "app://local/";
  const encoded = abs
    .split("/")
    .map((seg, idx) =>
      idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)
    )
    .join("/");
  return `${prefix}${encoded}`;
}

export class PaperForgePdfView extends ItemView {
  private static readonly MAX_RENDERED_CANVASES = 9;
  private static readonly CANVAS_KEEP_RADIUS = 4;
  private static readonly MAX_CANVAS_PIXELS = 3_600_000;
  private static readonly MIN_SCALE = 0.25;
  private static readonly MAX_SCALE = 4.0;
  private static readonly WHEEL_ZOOM_STEP = 1.1;
  private static readonly BUTTON_ZOOM_STEPS = [
    0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5,
    3.0, 4.0,
  ];
  private static readonly ZOOM_DEBOUNCE_MS = 140;
  private static readonly RELOAD_DEBOUNCE_MS = 150;
  private static readonly SCROLL_SETTLE_MS = 70;
  private static readonly MAX_CONCURRENT_PAGE_RENDERS = 1;
  private static readonly FAST_SCROLL_VELOCITY_PX_MS = 2.8;
  private static readonly MAX_UNDO_STACK = 30;
  private static readonly PLACEHOLDER_HOLD_MS = 150;

  private plugin: PdfPluginHost;
  private _state: PdfAnnotatorOpenState = { paperKey: "" };
  private _ctx: PaperPdfContextDto | null = null;
  private _doc: PdfDocumentLike | null = null;
  private _loadingTask: {
    destroy?: () => Promise<void> | void;
    promise: Promise<unknown>;
  } | null = null;
  private _pendingOffscreenScale = false;
  private _activeWheelAnchor: {
    anchor: NonNullable<ReturnType<PaperForgePdfView["_captureZoomAnchor"]>>;
    ts: number;
  } | null = null;
  private _activeZoomAnchor: ReturnType<
    PaperForgePdfView["_captureZoomAnchor"]
  > = null;
  private _annotations: PdfAnnotationDto[] = [];
  private _tocItems: Array<{
    title: string;
    titleZh?: string;
    page: number;
    endPage?: number;
    depth: number;
    bbox?: number[];
  }> = [];
  private _boardObjects: Array<{
    id: string;
    kind: string;
    page: number;
    caption: string;
    bbox?: number[];
    imagePath?: string;
    embedWikilink?: string;
  }> = [];
  private _boardHasStructure = false;
  private _lazyStructureTriggeredKeys = new Set<string>();
  private _structureReparsing = false;
  private _boardIndexStatus = "";

  private _scale = 1.25;
  private _committedScale = 1.25;
  private _fitWidth = false;
  private _firstPageBaseWidth = 595;
  private _firstPageBaseHeight = 842;
  private _pageBaseSizes = new Map<number, { width: number; height: number }>();
  private _lastViewportWidth = 0;
  private _currentPage = 1;
  private _activeTocIdx = -1;
  private _sidebarOpen = false;
  private _sidebarUserToggled = false;
  private _sidebarTab: SidebarTab = "annotations";
  private _sidebarTabUserPicked = false;
  private _liveTrans = new PdfLiveTranslationController({
    isZh: () => getActiveLang() === "zh",
    getLayerStack: () => this._getLayerStack(),
    getCurrentRenderContext: () => {
      const { visible } = this._getVisiblePageRange();
      const pages = Array.from(
        new Set([this._currentPage, ...visible].filter((p) => p >= 1))
      );
      return {
        visiblePages: pages.length ? pages : [this._currentPage || 1],
        scale: this._scale,
      };
    },
    onModeChange: (mode, prevMode) => {
      this._handleLiveTransModeChanged(mode, prevMode);
    },
    onCanvasRendered: (canvas, pageNumber, transImageRects) => {
      if (this._readingTheme === "dark") {
        applyOklabDarkModeToCanvas(canvas, {
          imageRects: transImageRects,
          preserveRects: this._getDarkPreserveRects(pageNumber),
        });
      }
    },
    onScrollPage: (pageNumber) => {
      this._syncScrolledPageNumber(pageNumber);
    },
  });
  private _searchWrapEl: HTMLElement | null = null;
  private _narrowSearchOpen = false;
  private _pendingDarkTransCanvases = new WeakSet<HTMLCanvasElement>();
  private _lightboxRevealTimer: ReturnType<typeof setTimeout> | null = null;
  private _layerPrefix = `pf-pdf-${++pdfViewLayerSeq}`;
  private _pageImageRects = new Map<number, number[][]>();
  private _modePillBtns = new Map<string, HTMLButtonElement>();
  private _pdfNavClusterEl: HTMLElement | null = null;
  private _pdfHistoryClusterEl: HTMLElement | null = null;
  private _pdfZoomClusterEl: HTMLElement | null = null;
  private _pdfRightPdfOnlyEls: HTMLElement[] = [];
  private _reconstructControlsEl: HTMLElement | null = null;
  private _reconstructLayoutBtns = new Map<
    ReconstructLayoutMode,
    HTMLButtonElement
  >();
  private _reconstructLangBtns = new Map<
    ReconstructLangMode,
    HTMLButtonElement
  >();
  private _reconstructFontLabelEl: HTMLElement | null = null;
  private _programmaticScrollUntil = 0;
  private _pdfJsLib: Awaited<ReturnType<typeof loadPdfJs>> | null = null;
  private _sideBySidePaneEl: HTMLElement | null = null;
  private _surfaceMode: ReaderSurfaceMode = "pdf";
  private _suppressSurfaceEmit = false;
  private _reconstructHostEl: HTMLElement | null = null;
  private _reconstructReader = new ReconstructReaderController();
  private _reconstructLayout: ReconstructLayoutMode = "zen";
  private _reconstructLangMode: ReconstructLangMode = "zh";
  private _reconstructStatus: NativeReconstructStatusDto | null = null;
  private _hasPdfDoc = true;
  private _altRevealCleanup: (() => void) | null = null;
  private _unifiedCompanionActive = false;
  private _preSideBySideSidebarOpen: boolean | null = null;
  private _tx: {
    st: TransPaperStatusLike | null;
    p: LiveTransMode | null;
    re: boolean;
    bar: HTMLElement | null;
    t: ReturnType<typeof setTimeout> | null;
    ep: number;
    ps: number | null;
    pf: boolean | null;
  } = {
    st: null,
    p: null,
    re: false,
    bar: null,
    t: null,
    ep: 0,
    ps: null,
    pf: null,
  };
  private _markupOpen = false;
  private _activeTool: MarkupTool = "select";
  private _shapeSubtype: ShapeSubtype = "arrow";
  private _highlightKind: HighlightKind = "highlight";
  private _highlightColor: AnnotationColor = "yellow";
  private _continuousHighlight = false;
  private _markupColor: AnnotationColor = "red";
  private _markupStrokeHex = "#d64545";
  private _markupFillTransparent = true;
  private _markupStrokeWidth = 2.5;
  private _markupFontSize = 14;
  private _popoverColor: AnnotationColor = "yellow";
  private _authorFilter: AuthorFilter = "all";
  private _showAgentLayer = true;
  private _showMarginRail = false;
  private _activeMarginAnnId: string | null = null;
  private _placeholderHoldTimers = new Map<
    number,
    ReturnType<typeof setTimeout>
  >();
  private _errorPillEl: HTMLElement | null = null;
  private _errorPillTextEl: HTMLElement | null = null;
  private _errorPillCountEl: HTMLElement | null = null;
  private _errorPillRetryBtn: HTMLButtonElement | null = null;
  private _lastErrorMessage = "";
  private _lastErrorCount = 0;
  private _lastErrorRetry: (() => void | Promise<void>) | null = null;
  private _mdComponent = createSafeComponent();
  private _hoverCardEl: HTMLElement | null = null;
  private _hoverShowTimer: ReturnType<typeof setTimeout> | null = null;
  private _hoverHideTimer: ReturnType<typeof setTimeout> | null = null;
  private _hoverAnnId: string | null = null;
  private _lightboxEl: HTMLElement | null = null;
  private _lightboxPrevFocus: HTMLElement | null = null;
  private _searchQuery = "";
  private _searchMatches: Array<{
    page: number;
    text: string;
    rects: number[][];
  }> = [];
  private _searchMatchesByPage = new Map<
    number,
    Array<{ idx: number; rects: number[][] }>
  >();
  private _searchHighlightedPages = new Set<number>();
  private _searchIndex = 0;
  private _searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private _searchGen = 0;
  private _readingTheme: PdfReadingTheme = "paper";
  private _jumpHistory: number[] = [];
  private _jumpHistoryIdx = -1;
  private _navigatingHistory = false;
  private _areaMarqueeEl: HTMLElement | null = null;
  private _resizeFitTimer: ReturnType<typeof setTimeout> | null = null;
  private _zoomDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private _zoomRafId: number | null = null;
  private _neighborPreloadTimer: ReturnType<typeof setTimeout> | null = null;
  private _hiTileTimer: ReturnType<typeof setTimeout> | null = null;
  private _hiTileTask: { cancel(): void } | null = null;
  private _hiTiles = new Map<
    number,
    {
      el: HTMLCanvasElement;
      key: string;
      l: number;
      t: number;
      r: number;
      b: number;
    }
  >();
  private _hiTileLru = new Map<
    string,
    {
      page: number;
      scaleKey: string;
      l: number;
      t: number;
      r: number;
      b: number;
      pxW: number;
      pxH: number;
      bmp: ImageBitmap | HTMLCanvasElement;
    }
  >();
  private _tileCacheHits = 0;
  private _columnZoomActive = false;
  private _spacePanHeld = false;
  private _spacePanDragged = false;
  private _handPanCleanup: (() => void) | null = null;
  private _overlayVer = 0;
  private _pageOverlayVer = new Map<number, number>();
  private _annsByPage = new Map<number, PdfAnnotationDto[]>();
  private _annsByPageVer = -1;
  private _pageHasHyphenCache = new WeakMap<PageTextModel, boolean>();
  private _reloadDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private _scrollSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private _scrollDragTimer: ReturnType<typeof setTimeout> | null = null;
  private _clearAiConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  private _isFastScrolling = false;
  private _suppressScrollUntilTs = 0;
  private _lastScrollTop = 0;
  private _lastScrollTs = 0;
  private _scrollDirection: 1 | -1 = 1;
  private _renderQueue: number[] = [];
  private _renderRafPending = false;
  private _renderRafId: number | null = null;
  private _wheelContentHandler: ((ev: WheelEvent) => void) | null = null;
  private _isCtrlKeyDown = false;
  private _isMetaKeyDown = false;
  private _lastPlainScrollTs = 0;
  private _pendingScrollRestore: number | null = null;
  private _keyHandler: ((ev: KeyboardEvent) => void) | null = null;
  private _txBarEscHandler: ((ev: KeyboardEvent) => void) | null = null;
  private _copyHandler: ((ev: ClipboardEvent) => void) | null = null;
  private _visibilityHandler: (() => void) | null = null;
  private _scrollHandler: (() => void) | null = null;
  private _activeDragCleanups = new Set<() => void>();

  private _renderedPages = new Set<number>();
  private _pageRenderedScale = new Map<number, number>();
  private _renderingPages = new Set<number>();
  private _renderTasks = new Map<number, { cancel(): void }>();
  private _pageTexts = new Map<number, string>();
  private _pageTextsLower = new Map<number, string>();
  private _pageTextModels = new Map<number, PageTextModel>();
  private _transPageTextModels = new Map<number, PageTextModel>();
  private _transPageTextModelKey = "";
  private _transPageTextPending = new Set<number>();
  private _thumbObjectUrls = new Map<number, string>();
  private _observer: IntersectionObserver | null = null;
  private _pageEls = new Map<number, HTMLElement>();
  private _thumbEls = new Map<number, HTMLElement>();
  private _pagesStageEl: HTMLElement | null = null;
  private _activeSelection: {
    pageEl: HTMLElement;
    pageNumber: number;
    rects: number[][];
    exactText: string;
  } | null = null;
  private _undoStack: UndoEntry[] = [];
  private _undoInFlight = false;
  private _marginMdComponents = new Map<number, obsidian.Component[]>();

  private _scrollEl: HTMLElement | null = null;
  private _sbsDividerEl: HTMLElement | null = null;
  private _sbsSplitPct = 50;
  private _fallbackEscHandler: ((ev: KeyboardEvent) => void) | null = null;
  private _toolbarEl: HTMLElement | null = null;
  private _toolbarMoreBtn: HTMLButtonElement | null = null;
  private _retransBtn: HTMLButtonElement | null = null;
  private _overflowMenuEl: HTMLElement | null = null;
  private _overflowOutsideCleanup: (() => void) | null = null;
  private _overflowPrevFocus: HTMLElement | null = null;
  private _sidebarEl: HTMLElement | null = null;
  private _sidebarContentEl: HTMLElement | null = null;
  private _markupBarEl: HTMLElement | null = null;
  private _popoverEl: HTMLElement | null = null;
  private _popoverOutsideCleanup: (() => void) | null = null;
  private _popoverPrevFocus: HTMLElement | null = null;
  private _highlightMenuEl: HTMLElement | null = null;
  private _highlightOutsideCleanup: (() => void) | null = null;
  private _highlightPrevFocus: HTMLElement | null = null;
  private _areaFloatEl: HTMLElement | null = null;
  private _selectionBarEl: HTMLElement | null = null;
  private _selectionBarOutsideCleanup: (() => void) | null = null;
  private _zoomGen = 0;
  private _progressFillEl: HTMLElement | null = null;
  private _pageInputEl: HTMLInputElement | null = null;
  private _zoomLabelEl: HTMLElement | null = null;
  private _searchInputEl: HTMLInputElement | null = null;
  private _searchCountEl: HTMLElement | null = null;
  private _searchPrevBtn: HTMLButtonElement | null = null;
  private _searchNextBtn: HTMLButtonElement | null = null;
  private _searchClearBtn: HTMLButtonElement | null = null;
  private _themeToggleBtn: HTMLButtonElement | null = null;
  private _focusModeBtn: HTMLButtonElement | null = null;
  private _focusMode = false;
  private _progressSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private _progressReadyForKey = "";
  private _explicitOpenNav = false;
  private _jumpBackBtn: HTMLButtonElement | null = null;
  private _jumpForwardBtn: HTMLButtonElement | null = null;

  private _domDoc(): Document {
    return this.contentEl?.ownerDocument || document;
  }

  private _domWin(): Window {
    return this.contentEl?.ownerDocument?.defaultView || window;
  }

  private _splitMainBtn: HTMLButtonElement | null = null;
  private _markupToggleBtn: HTMLButtonElement | null = null;
  private _aiToggleBtn: HTMLButtonElement | null = null;
  private _marginToggleBtn: HTMLButtonElement | null = null;
  private _sideToggleBtn: HTMLButtonElement | null = null;
  private _clearAiBtn: HTMLButtonElement | null = null;
  private _fitWidthBtn: HTMLButtonElement | null = null;
  private _toolBtns = new Map<string, HTMLButtonElement>();
  private _resizeObserver: ResizeObserver | null = null;
  private _stateRef: EventRef | null = null;
  private _companionOpenedRef: EventRef | null = null;
  private _configChangedRef: EventRef | null = null;
  private _loadVersion = 0;
  private _groundingAttemptedAnnIds = new Set<string>();
  private _evidenceFocus: {
    page: number;
    rects: number[][];
    label?: string;
  } | null = null;
  private _evidenceFocusTimer: ReturnType<typeof setTimeout> | null = null;
  private _tocJumpFlashTimer: ReturnType<typeof setTimeout> | null = null;
  private _tocJumpFlashEl: HTMLElement | null = null;
  private _tocJumpFlashSbsEl: HTMLElement | null = null;
  private _evidenceFocusSeq = 0;
  private _evidenceFocusFadeTimer: ReturnType<typeof setTimeout> | null = null;
  private _evictEpoch = 0;
  private _zoomBurstAnchor: {
    pageEl: HTMLElement;
    pageNumber: number;
    relX: number;
    relY: number;
    relViewportX: number;
    relViewportY: number;
    cx: number;
    cy: number;
    prevRatio: number;
    scrollLeft0: number;
    scrollTop0: number;
    stageOriginX?: number;
    stageOriginY?: number;
  } | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: PdfPluginHost) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_PAPERFORGE_PDF;
  }

  getDisplayText(): string {
    if (this._ctx?.title) {
      return `PDF · ${this._ctx.title.slice(0, 32)}`;
    }
    if (this._state.paperKey) {
      return `PDF · ${this._state.paperKey}`;
    }
    return "PaperForge PDF";
  }

  getIcon(): string {
    return "file-text";
  }

  getState(): Record<string, unknown> {
    return {
      paperKey: this._state.paperKey,
      page: this._currentPage,
      annId: this._state.annId,
    };
  }

  getEphemeralState(): Record<string, unknown> {
    return {
      scroll: this._scrollEl?.scrollTop ?? 0,
      page: this._currentPage,
      scale: this._scale,
      fitWidth: this._fitWidth,
    };
  }

  setEphemeralState(state: unknown): void {
    const raw = (state ?? {}) as {
      scroll?: number;
      page?: number;
      scale?: number;
      fitWidth?: boolean;
    };
    if (typeof raw.fitWidth === "boolean") {
      this._fitWidth = raw.fitWidth;
    }
    if (
      typeof raw.scale === "number" &&
      Number.isFinite(raw.scale) &&
      raw.scale >= 0.5 &&
      raw.scale <= 3
    ) {
      this._scale = raw.scale;
    }
    if (typeof raw.scroll === "number" && Number.isFinite(raw.scroll)) {
      if (this._scrollEl && this._pageEls.size > 0) {
        this._scrollEl.scrollTop = raw.scroll;
      } else {
        this._pendingScrollRestore = raw.scroll;
      }
    }
  }

  private _tracePdfDeepLink(
    stage: string,
    extra: Record<string, unknown> = {}
  ): void {
    if (this._state.page === undefined && !this._state.annId) return;
    console.debug(`[paperforge] pdf-deep-link ${stage}`, {
      paperKey: this._state.paperKey,
      page: this._state.page,
      annId: this._state.annId,
      ...extra,
    });
  }

  private _landDeepLinkTarget(focus?: {
    rects?: number[][];
    label?: string;
  }): void {
    const total = this._doc?.numPages || this._ctx?.page_count || 1;
    const annId = this._state.annId;
    const landing = resolvePdfDeepLinkTarget(
      this._state.page,
      annId,
      this._annotations,
      total
    );
    this._tracePdfDeepLink("land", {
      resolvedPage: landing.page,
      annFound: landing.annFound,
      clamped: landing.clamped,
      totalPages: total,
    });
    if (landing.clamped && landing.requestedPage !== undefined) {
      pfNotify(
        this.plugin,
        t("pdf_page_out_of_range")
          .replace("{page}", String(landing.requestedPage))
          .replace("{total}", String(total))
          .replace("{clamped}", String(landing.page ?? total)),
        5000
      );
    }
    if (annId && !landing.annFound) {
      this.showErrorPill(t("pdf_annotation_not_found").replace("{id}", annId));
    }
    if (landing.page !== undefined) {
      this._state.page = landing.page;
      if (focus?.rects && focus.rects.length > 0) {
        this.focusEvidenceAnchor(landing.page, focus.rects, focus.label);
      } else {
        this.scrollToPage(
          landing.page,
          landing.annFound ? landing.annId : undefined
        );
        const targetAnn = landing.annFound
          ? this._annotations.find((a) => a.ann_id === landing.annId)
          : undefined;
        if (targetAnn && this._needsNativeGrounding(targetAnn)) {
          void this._upgradeDeepLinkAnnotation(targetAnn, this._loadVersion);
        } else if (focus?.label && this._state.paperKey) {
          void this._upgradeDeepLinkLabel(
            this._state.paperKey,
            focus.label,
            landing.page,
            this._loadVersion
          );
        }
      }
    }
    this._state.focusRects = undefined;
    this._state.focusLabel = undefined;
  }

  private _resolveReadingSurfaceMode(): ReadingSurfaceMode {
    if (this._surfaceMode === "reconstruct") return "reconstruct";
    return this._liveTrans.getMode();
  }

  private _flushReadingProgress(): void {
    if (this._progressSaveTimer) {
      clearTimeout(this._progressSaveTimer);
      this._progressSaveTimer = null;
    }
    const key = this._state.paperKey;
    if (!key || this._progressReadyForKey !== key) return;
    if (!this._doc && !this._reconstructReader.isMounted()) return;
    const total = Math.max(
      1,
      this._doc?.numPages || this._ctx?.page_count || 1
    );
    const page = Math.max(
      1,
      Math.min(total, Math.floor(this._currentPage || 1))
    );
    let scrollRatio =
      total > 1 ? Math.max(0, Math.min(1, (page - 1) / (total - 1))) : 0;
    const sc = this._scrollEl;
    if (sc && sc.scrollHeight > sc.clientHeight + 4) {
      scrollRatio = Math.max(
        0,
        Math.min(1, sc.scrollTop / (sc.scrollHeight - sc.clientHeight))
      );
    }
    saveReadingProgress({
      key,
      page,
      totalPages: total,
      scrollRatio,
      scale: this._scale,
      surfaceMode: this._resolveReadingSurfaceMode(),
      updatedAt: Date.now(),
    });
  }

  private _scheduleSaveReadingProgress(): void {
    const key = this._state.paperKey;
    if (!key || this._progressReadyForKey !== key) return;
    if (this._progressSaveTimer) clearTimeout(this._progressSaveTimer);
    this._progressSaveTimer = setTimeout(() => {
      this._progressSaveTimer = null;
      this._flushReadingProgress();
    }, 400);
  }

  public toggleFocusMode(force?: boolean): boolean {
    const next = typeof force === "boolean" ? force : !this._focusMode;
    this._focusMode = next;
    this.contentEl?.classList.toggle("pf-pdf-focus-mode", next);
    this._syncFocusModeButton();
    return next;
  }

  private _syncFocusModeButton(): void {
    const btn = this._focusModeBtn;
    if (!btn) return;
    const label = this._focusMode
      ? lbl("退出专注阅读模式", "Exit focus reading mode")
      : lbl("专注阅读模式", "Focus reading mode");
    btn.classList.toggle("is-active", this._focusMode);
    btn.setAttribute("aria-pressed", String(this._focusMode));
    btn.setAttribute("aria-label", label);
    btn.setAttribute("title", label);
    setPfIcon(btn, this._focusMode ? "x" : "maximize-2", 16);
  }

  private async _saveSelectionToMemory(selData: {
    pageNumber: number;
    exactText: string;
  }): Promise<void> {
    const key = this._state.paperKey;
    if (!key) return;
    const clean = normalizeQuoteText(selData.exactText);
    if (!clean) return;
    const client = this.plugin.getClient() as unknown as {
      getMemoryCard?: (k: string) => Promise<{
        facets?: Array<{ facet: string; content: string }>;
      }>;
      refineMemoryCard?: (
        k: string,
        facet: string,
        content: string
      ) => Promise<unknown>;
    };
    if (typeof client?.refineMemoryCard !== "function") {
      pfNotify(this.plugin, {
        tone: "warning",
        message: lbl(
          "当前环境暂不支持写入记忆卡片",
          "Memory card editing unavailable"
        ),
      });
      return;
    }
    const facet = "my_connection";
    const entryLine = `> "${clean}" (p. ${selData.pageNumber})`;
    try {
      let existing = "";
      if (typeof client.getMemoryCard === "function") {
        try {
          const card = await client.getMemoryCard(key);
          const hit = Array.isArray(card?.facets)
            ? card.facets.find((f) => f.facet === facet)
            : undefined;
          existing = typeof hit?.content === "string" ? hit.content.trim() : "";
        } catch {
          existing = "";
        }
      }
      const nextContent = existing ? `${existing}\n\n${entryLine}` : entryLine;
      await client.refineMemoryCard(key, facet, nextContent);
      pfNotify(this.plugin, {
        tone: "success",
        message: lbl(
          `已收入记忆 (p. ${selData.pageNumber})`,
          `Saved to memory (p. ${selData.pageNumber})`
        ),
      });
    } catch (err) {
      pfNotify(
        this.plugin,
        {
          tone: "danger",
          message: formatHumanError(err),
        },
        5000
      );
    }
  }

  async setState(state: unknown, result: { history: boolean }): Promise<void> {
    const raw = (state ?? {}) as Partial<PdfAnnotatorOpenState>;
    const nextKey = String(raw.paperKey ?? "").trim();
    const samePaper = nextKey && nextKey === this._state.paperKey && this._doc;
    if (!samePaper && this._state.paperKey) {
      this._flushReadingProgress();
    }
    const focusRects = Array.isArray(raw.focusRects)
      ? raw.focusRects
      : undefined;
    const focusLabel =
      typeof raw.focusLabel === "string" && raw.focusLabel.trim()
        ? raw.focusLabel.trim()
        : undefined;
    const targetId =
      typeof raw.targetId === "string" && raw.targetId.trim()
        ? raw.targetId.trim()
        : undefined;
    this._explicitOpenNav =
      raw.page !== undefined ||
      Boolean(raw.annId) ||
      Boolean(targetId) ||
      Boolean(focusRects?.length) ||
      Boolean(focusLabel);
    this._state = {
      paperKey: nextKey,
      page: typeof raw.page === "number" ? raw.page : undefined,
      annId: raw.annId ? String(raw.annId) : undefined,
      focusRects,
      focusLabel,
      targetId,
    };
    await super.setState(state, result);
    if (
      samePaper &&
      (this._state.page !== undefined || this._state.annId || targetId)
    ) {
      if (this._surfaceMode === "reconstruct") {
        this.scrollReconstructTarget({
          id: targetId,
          label: focusLabel,
          page: this._state.page,
          annId: this._state.annId,
        });
        return;
      }
      this._tracePdfDeepLink("reuse.land");
      this._landDeepLinkTarget({ rects: focusRects, label: focusLabel });
      this._focusPdfSurface();
      return;
    }
    await this._loadAndRender();
    this._focusPdfSurface();
  }

  private _focusPdfSurface(): void {
    const el = this.contentEl;
    if (!el) return;
    if (el.tabIndex < 0) el.tabIndex = -1;
    const active = this._domDoc().activeElement;
    if (active && el.contains(active) && active !== el) {
      const tag = active.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    }
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus?.();
    }
  }

  private _restoreFocusAfterOverlayClose(prevEl: HTMLElement | null): void {
    const root = this.contentEl;
    if (!root || !root.isConnected) return;
    if (prevEl && prevEl.isConnected && root.contains(prevEl)) {
      try {
        prevEl.focus({ preventScroll: true });
        return;
      } catch {
        prevEl.focus?.();
        return;
      }
    }
    this._focusPdfSurface();
  }

  private _getLayerStack(): LayerStack | null {
    const p = this.plugin as unknown as { layerStack?: LayerStack } | null;
    return p?.layerStack ?? null;
  }

  private _ensureFallbackEscListener(): void {
    if (this._getLayerStack() || this._fallbackEscHandler) return;
    const doc = this._domDoc();
    this._fallbackEscHandler = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key !== "Escape" || this._getLayerStack()) return;
      if (this._dismissTopmostTransientPopup()) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    };
    doc.addEventListener("keydown", this._fallbackEscHandler);
  }

  private _removeFallbackEscListener(): void {
    if (!this._fallbackEscHandler) return;
    this._domDoc().removeEventListener("keydown", this._fallbackEscHandler);
    this._fallbackEscHandler = null;
  }

  private _getDarkPreserveRects(pageNumber: number): number[][] | undefined {
    const rects: number[][] = [];
    for (const obj of this._boardObjects) {
      if (
        obj.page === pageNumber &&
        obj.kind !== "table" &&
        Array.isArray(obj.bbox) &&
        obj.bbox.length >= 4
      ) {
        rects.push(obj.bbox);
      }
    }
    return rects.length > 0 ? rects : undefined;
  }

  private _isCompanionSidebarVisible(): boolean {
    const ws = this.app?.workspace as unknown as {
      getLeavesOfType?: (t: string) => Array<{
        containerEl?: HTMLElement;
        view?: { containerEl?: HTMLElement };
      }>;
    };
    const leaves = ws?.getLeavesOfType?.(VIEW_TYPE_PAPERFORGE) ?? [];
    if (!Array.isArray(leaves) || leaves.length === 0) return false;
    return leaves.some((leaf) => {
      const el = leaf?.view?.containerEl ?? leaf?.containerEl;
      if (!el) return true;
      if (el.style?.display === "none" || el.style?.visibility === "hidden") {
        return false;
      }
      if (typeof el.closest === "function") {
        const collapsedSplit = el.closest(
          ".mod-right-split.is-collapsed, .mod-left-split.is-collapsed"
        );
        if (collapsedSplit) return false;
      }
      return true;
    });
  }

  private _setSidebarTabActive(tab: SidebarTab, rerender = true): void {
    this._sidebarTab = tab;
    const seg = this._sidebarEl?.querySelector(".pf-segmented");
    if (seg) {
      seg.querySelectorAll(".pf-segmented-btn").forEach((el) => {
        const isActive = el.getAttribute("data-pf-testid") === `pdf-tab-${tab}`;
        el.classList.toggle("is-active", isActive);
      });
    }
    if (rerender) {
      this._renderSidebarBody();
    }
  }

  private _applyCompanionSidebarTabDefault(rerender = true): boolean {
    if (
      !this._sidebarTabUserPicked &&
      this._isCompanionSidebarVisible() &&
      (this._sidebarTab === "annotations" || this._sidebarTab === "figures")
    ) {
      this._setSidebarTabActive("thumbs", rerender);
      return true;
    }
    return false;
  }

  private _syncPageInputValue(page = this._currentPage, force = false): void {
    const el = this._pageInputEl;
    if (!el) return;
    const knownTotal = this._doc?.numPages || this._ctx?.page_count || 0;
    const pageElsTotal =
      this._pageEls.size > 0 ? Math.max(...this._pageEls.keys()) : 0;
    const maxPage = Math.max(1, knownTotal || pageElsTotal || 1);
    const raw = Number(page);
    const safePage = Number.isFinite(raw)
      ? Math.max(1, Math.min(maxPage, Math.trunc(raw)))
      : 1;
    const maxStr = String(maxPage);
    if (el.max !== maxStr) {
      el.max = maxStr;
    }
    if (
      !force &&
      this._domDoc().activeElement === el &&
      el.value.trim() !== ""
    ) {
      return;
    }
    const str = String(safePage);
    if (el.value !== str) {
      el.value = str;
    }
    if (el.getAttribute("value") !== str) {
      el.setAttribute("value", str);
    }
  }

  private _syncScrolledPageNumber(pageNumber?: number): void {
    const primary = this._updateVisiblePageState();
    const target =
      typeof pageNumber === "number" &&
      Number.isFinite(pageNumber) &&
      pageNumber >= 1
        ? pageNumber
        : primary;
    if (target !== this._currentPage) {
      this._currentPage = target;
      this._syncPageInputValue(target);
      this._updateReadingProgress();
      this._highlightActiveThumb();
    } else if (this._pageInputEl && this._pageInputEl.value.trim() === "") {
      this._syncPageInputValue(target);
    }
  }

  async onOpen(): Promise<void> {
    this._mdComponent.load?.();
    this._subscribeStateChanges();
    this._bindNarrowObserver();
    this._bindKeyboardShortcuts();
    this._bindVisibilityRelease();
    await this._loadAndRender();
    this._focusPdfSurface();
  }

  private _bindVisibilityRelease(): void {
    if (this._visibilityHandler) return;
    const doc = this._domDoc();
    this._visibilityHandler = () => {
      if (doc.hidden) {
        this._clearHiResTile();
        this._releaseNonCurrentCanvases();
      } else if (this._doc && this._pageEls.size > 0) {
        this._scheduleVisibleRender(true);
        if (this._scale >= 1.85) this._scheduleHiResTile(80);
      }
    };
    doc.addEventListener("visibilitychange", this._visibilityHandler);
  }

  private _readPersistedReadingTheme(): PdfReadingTheme {
    try {
      const saved = this._domWin()?.localStorage?.getItem(
        PDF_THEME_STORAGE_KEY
      );
      if (saved === "paper" || saved === "sepia" || saved === "dark") {
        return saved;
      }
    } catch {
      // Ignore storage failures in sandboxed/headless environments
    }
    return "paper";
  }

  public getReadingTheme(): PdfReadingTheme {
    return this._readingTheme;
  }

  public getFitWidth(): boolean {
    return this._fitWidth;
  }

  public getScale(): number {
    return this._scale;
  }

  public setFitWidth(enabled: boolean): void {
    this._fitWidth = Boolean(enabled);
    if (this._fitWidth && this._scrollEl) {
      this._setScaleAnchored(
        this._recomputeFitWidthScale(),
        undefined,
        undefined,
        false
      );
    } else {
      this._syncChromeState();
    }
    this._emitTransState();
  }

  public resetZoom(): void {
    this._fitWidth = false;
    this._setScaleAnchored(1.0, undefined, undefined, false);
    this._emitTransState();
  }

  public openCompanionNote(): Promise<void> {
    return this._openNoteSideBySide();
  }

  public getPaperInfo(): { key: string; title?: string; notePath?: string } {
    return {
      key: String(this._state?.paperKey ?? "").trim(),
      title: this._ctx?.title ? String(this._ctx.title).trim() : undefined,
      notePath: this._ctx?.note_rel_path
        ? String(this._ctx.note_rel_path).trim()
        : undefined,
    };
  }

  public setReadingTheme(theme: PdfReadingTheme): void {
    this._readingTheme = theme;
    try {
      this._domWin()?.localStorage?.setItem(PDF_THEME_STORAGE_KEY, theme);
    } catch {
      // Non-fatal
    }
    this._applyReadingTheme();
    if (this._reconstructReader.isMounted()) {
      this._reconstructReader.setTheme(theme === "dark" ? "dark" : "light");
    }
    this._emitTransState();
  }

  public getSurfaceMode(): ReaderSurfaceMode {
    return this._surfaceMode;
  }

  public async setSurfaceMode(mode: ReaderSurfaceMode): Promise<void> {
    if (mode === "pdf" && !this._hasPdfDoc) {
      pfNotify(
        this.plugin,
        lbl(
          "当前文献仅支持重构阅读，尚未关联原文 PDF 文件",
          "This paper is available in reflowable view only — no original PDF is attached"
        ),
        4000
      );
      return;
    }
    if (
      mode === this._surfaceMode &&
      (mode === "pdf" || this._reconstructReader.isMounted())
    ) {
      this._closeTransientPopups();
      return;
    }
    this._closeTransientPopups();
    this._surfaceMode = mode;
    if (mode === "pdf") {
      this._reconstructReader.suspend();
      this._reconstructHostEl?.addClass("pf-is-hidden");
      this._scrollEl?.removeClass("pf-is-hidden");
      if (this._liveTrans.getMode() === "side_by_side") {
        this._sideBySidePaneEl?.removeClass("pf-is-hidden");
      }
      this.contentEl?.removeClass("is-reconstruct-mode");
      this._syncChromeState();
      this._emitTransState();
      this._emitReaderStateToCompanion();
      this._scheduleSaveReadingProgress();
      return;
    }
    if (this._liveTrans.getMode() === "side_by_side") {
      this._suppressSurfaceEmit = true;
      try {
        this._liveTrans.setMode("original");
      } finally {
        this._suppressSurfaceEmit = false;
      }
    }
    this._txHide();
    this._scrollEl?.addClass("pf-is-hidden");
    this._sideBySidePaneEl?.addClass("pf-is-hidden");
    this._reconstructHostEl?.removeClass("pf-is-hidden");
    this.contentEl?.addClass("is-reconstruct-mode");
    this._syncChromeState();
    this._emitTransState();
    this._emitReaderStateToCompanion();
    this._scheduleSaveReadingProgress();
    if (!this._reconstructHostEl || !this._state.paperKey) return;
    let metaSynced = false;
    try {
      await this._reconstructReader.mount(
        this._reconstructHostEl,
        this._state.paperKey,
        {
          client: this.plugin.getClient(),
          layerStack: this._getLayerStack() ?? undefined,
          layout: this._reconstructLayout,
          langMode: this._reconstructLangMode,
          targetLang: this._resolveTransTargetLang(),
          theme: this._readingTheme === "dark" ? "dark" : "light",
          defaultHighlightColor: this._highlightColor,
          isZh: () => getActiveLang() === "zh",
          initialHighlights: annotationsToReconstructHighlights(
            this._annotations
          ),
          onCreateAnnotation: (sel) => this._handleReconstructAnnotation(sel),
          onCopyCitation: (sel) => {
            const key = this._state.paperKey;
            const noteRel = this._ctx?.note_rel_path || "";
            const noteLink = noteRel
              ? `[[${noteRel}|${key} p.${sel.page}]]`
              : `[[${key} p.${sel.page}]]`;
            const snippet = formatMarkdownBlockquote(sel.quote, noteLink);
            void navigator.clipboard?.writeText?.(snippet).catch(() => {});
            pfNotify(
              this.plugin,
              t("pdf_citation_copied") || "Citation copied"
            );
          },
          onAskAi: (sel) => {
            const prompt = this._buildAskAiSelectionPrompt({
              pageNumber: sel.page,
              exactText: sel.quote,
            });
            void navigator.clipboard?.writeText?.(prompt).catch(() => {});
            pfNotify(
              this.plugin,
              lbl(
                "已复制 AI 提问指令，直接粘贴给 AI 助手即可",
                "Copied AI prompt — paste into your AI assistant"
              )
            );
          },
          onHostShortcut: (action) => {
            if (action === "cycle_theme") {
              this._cycleReadingTheme();
            } else if (action === "undo") {
              void this._undoLastAction();
            } else if (action === "toggle_sidebar") {
              this._sidebarUserToggled = true;
              this._sidebarOpen = !this._sidebarOpen;
              const tabSwitched = this._sidebarOpen
                ? this._applyCompanionSidebarTabDefault(true)
                : false;
              this._syncChromeState();
              if (!this._sidebarOpen) {
                this._revokeThumbUrls();
              } else if (!tabSwitched && this._sidebarTab === "thumbs") {
                this._renderSidebarBody();
              }
            }
          },
          onBackToPdf: () => {
            void this.setSurfaceMode("pdf");
          },
          onRenderMeta: (meta) => {
            const prevLang = this._reconstructLangMode;
            if (!meta.has_translation && this._reconstructLangMode !== "en") {
              this._reconstructLangMode = "en";
            }
            metaSynced = true;
            if (this._reconstructLangMode !== prevLang) {
              this._syncChromeState();
              this._emitTransState();
            }
          },
        }
      );
    } catch (err) {
      if (this._reconstructHostEl) {
        this._reconstructHostEl.textContent = "";
        const doc = this._domDoc();
        const statusEl = doc.createElement("div");
        statusEl.className = "pf-reconstruct-status is-error";
        statusEl.setAttribute("role", "alert");
        statusEl.setAttribute("data-pf-testid", "reconstruct-error-state");
        const detail =
          err instanceof Error ? err.message.trim() : String(err || "").trim();
        const baseMsg =
          t("reconstruct_load_failed") ||
          lbl("重构阅读视图加载失败", "Failed to load reflowable reader");
        const msgEl = doc.createElement("div");
        msgEl.className = "pf-reconstruct-error-msg";
        msgEl.textContent = detail ? `${baseMsg}: ${detail}` : baseMsg;
        statusEl.appendChild(msgEl);
        const actions = doc.createElement("div");
        actions.className = "pf-reconstruct-error-actions";
        const retryBtn = doc.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "pf-btn pf-btn-primary";
        retryBtn.setAttribute("data-pf-testid", "reconstruct-retry-btn");
        retryBtn.textContent = t("reconstruct_retry") || lbl("重试", "Retry");
        retryBtn.addEventListener("click", () => {
          void this.setSurfaceMode("reconstruct");
        });
        actions.appendChild(retryBtn);
        const backBtn = doc.createElement("button");
        backBtn.type = "button";
        backBtn.className = "pf-btn pf-btn-secondary";
        backBtn.setAttribute("data-pf-testid", "reconstruct-back-to-pdf-btn");
        backBtn.textContent =
          t("reconstruct_back_to_pdf") || lbl("返回 PDF", "Back to PDF");
        backBtn.addEventListener("click", () => {
          void this.setSurfaceMode("pdf");
        });
        actions.appendChild(backBtn);
        statusEl.appendChild(actions);
        this._reconstructHostEl.appendChild(statusEl);
      }
    }
    if (!metaSynced) {
      this._syncChromeState();
      this._emitTransState();
    }
  }

  public setReconstructLayout(layout: ReconstructLayoutMode): void {
    this._reconstructLayout = layout;
    if (this._reconstructReader.isMounted()) {
      this._reconstructReader.setLayout(layout);
    }
    this._syncChromeState();
    this._emitTransState();
  }

  public setReconstructLangMode(mode: ReconstructLangMode): void {
    this._reconstructLangMode = mode;
    if (this._reconstructReader.isMounted()) {
      this._reconstructReader.setLangMode(mode);
    }
    this._syncChromeState();
    this._emitTransState();
  }

  public getReconstructState() {
    return {
      surfaceMode: this._surfaceMode,
      layout: this._reconstructLayout,
      langMode: this._reconstructLangMode,
      hasTranslation: this._reconstructReader.hasTranslation(),
      available: this._reconstructStatus?.available ?? true,
      setSurfaceMode: (m: ReaderSurfaceMode) => this.setSurfaceMode(m),
      setLayout: (l: ReconstructLayoutMode) => this.setReconstructLayout(l),
      setLangMode: (m: ReconstructLangMode) => this.setReconstructLangMode(m),
    };
  }

  public scrollReconstructTarget(target: {
    id?: string;
    label?: string;
    page?: number;
    annId?: string;
  }): boolean {
    if (!this._reconstructReader.isMounted()) return false;
    const meta = this._reconstructReader.getRenderMeta();
    const allRefs = [
      ...(meta?.outline ?? []),
      ...(meta?.tables ?? []),
      ...(meta?.figures ?? []),
    ];
    const tryId = (raw?: string): string | null => {
      const clean = String(raw ?? "").trim();
      if (!clean) return null;
      return allRefs.find((r) => r.id === clean)?.id ?? null;
    };
    let resolved = tryId(target.id);
    if (!resolved && target.annId) {
      const ann = this._annotations.find((a) => a.ann_id === target.annId);
      const bid = String(ann?.block_id || ann?.style?.block_id || "").trim();
      if (bid) resolved = bid;
    }
    if (!resolved && target.label) {
      const q = target.label.trim().toLowerCase();
      const numMatch = q.match(
        /(?:table|tab\.?|表|figure|fig\.?|图)\s*(s?\d+)/i
      );
      const isTbl = /(?:table|tab\.?|表)/i.test(q);
      const isFig = /(?:figure|fig\.?|图)/i.test(q);
      const pool = isTbl
        ? (meta?.tables ?? [])
        : isFig
          ? (meta?.figures ?? [])
          : allRefs;
      resolved =
        pool.find((r) => {
          const rZh = (r as { title_zh?: string }).title_zh ?? "";
          const hay =
            `${r.id} ${r.label ?? ""} ${r.title ?? ""} ${rZh} ${r.caption ?? ""}`.toLowerCase();
          return hay.includes(q) || (numMatch && hay.includes(numMatch[1]));
        })?.id ?? null;
    }
    if (!resolved && typeof target.page === "number" && target.page >= 1) {
      resolved =
        allRefs.find((r) => r.page === target.page)?.id ??
        (target.id ? target.id.trim() : `page-${target.page}`);
    }
    if (!resolved && target.id?.trim()) resolved = target.id.trim();
    if (!resolved) return false;
    this._reconstructReader.scrollToId(resolved);
    return true;
  }

  private async _handleReconstructAnnotation(
    sel: ReconstructSelectionPayload
  ): Promise<ReconstructHighlightItem[]> {
    const key = this._state.paperKey;
    if (!key) return annotationsToReconstructHighlights(this._annotations);
    try {
      const saved = await this.plugin.getClient().addAnnotation(key, {
        page: Math.max(1, sel.page),
        rects: [[0.02, 0.02, 0.98, 0.05]],
        kind: sel.kind ?? "highlight",
        color: sel.color,
        intent: "general",
        exact_text: sel.quote,
        comment: sel.comment ?? "",
        style: {
          anchor_kind: sel.anchor_kind,
          block_id: sel.block_id,
          anchor_lang: sel.anchor_lang,
        },
      });
      const enriched: PdfAnnotationDto = {
        ...saved,
        block_id: saved.block_id || sel.block_id,
        style: {
          ...(saved.style ?? {}),
          anchor_kind: sel.anchor_kind,
          block_id: sel.block_id,
          anchor_lang: sel.anchor_lang,
        },
      };
      this._annotations.push(enriched);
      this._pushUndo({
        type: "create",
        annId: enriched.ann_id,
        page: enriched.page ?? Math.max(1, sel.page),
      });
      this._renderSidebarBody();
      this._emitReaderStateToCompanion();
      this.dismissErrorPill();
    } catch (err) {
      this.showErrorPill(formatHumanError(err));
    }
    return annotationsToReconstructHighlights(this._annotations);
  }

  private _cycleReadingTheme(): void {
    const idx = PDF_READING_THEMES.indexOf(this._readingTheme);
    const next = PDF_READING_THEMES[(idx + 1) % PDF_READING_THEMES.length];
    this.setReadingTheme(next);
  }

  private _applyReadingTheme(): void {
    const root = this.contentEl;
    if (root) {
      root.classList.remove(
        "pf-pdf-theme-paper",
        "pf-pdf-theme-sepia",
        "pf-pdf-theme-dark"
      );
      root.classList.add(`pf-pdf-theme-${this._readingTheme}`);
      root.setAttribute("data-pf-pdf-theme", this._readingTheme);
    }
    if (this._themeToggleBtn) {
      const meta: Record<
        PdfReadingTheme,
        { icon: PfIconName; label: string; short: string }
      > = {
        paper: {
          icon: "sun",
          label: lbl(
            "阅读主题：纸白 (点击切换护眼)",
            "Reading theme: Paper (click for Sepia)"
          ),
          short: lbl("纸白", "Paper"),
        },
        sepia: {
          icon: "book-open",
          label: lbl(
            "阅读主题：护眼 (点击切换暗色)",
            "Reading theme: Sepia (click for Dark)"
          ),
          short: lbl("护眼", "Sepia"),
        },
        dark: {
          icon: "moon",
          label: lbl(
            "阅读主题：暗色 (点击切换纸白)",
            "Reading theme: Dark (click for Paper)"
          ),
          short: lbl("暗色", "Dark"),
        },
      };
      const cur = meta[this._readingTheme];
      this._themeToggleBtn.empty();
      const ic = this._themeToggleBtn.createEl("span", {
        cls: "pf-pdf-theme-btn-ic",
      });
      setPfIcon(ic, cur.icon, 13);
      this._themeToggleBtn.createEl("span", {
        cls: "pf-pdf-theme-btn-label",
        text: cur.short,
      });
      this._themeToggleBtn.title = cur.label;
      this._themeToggleBtn.setAttribute("aria-label", cur.label);
      this._themeToggleBtn.setAttribute("data-theme", this._readingTheme);
      this._themeToggleBtn.classList.toggle(
        "is-active",
        this._readingTheme !== "paper"
      );
      const themeTooltip = formatPdfShortcutLabel("cycle_theme", cur.label);
      this._themeToggleBtn.title = themeTooltip;
      this._themeToggleBtn.setAttribute("aria-label", themeTooltip);
    }
    this._syncRenderedCanvasesForTheme();
  }

  private _syncRenderedCanvasesForTheme(): void {
    this._clearHiResTile();
    const isDark = this._readingTheme === "dark";
    let needsRerender = false;
    for (const [pageNumber, pageEl] of this._pageEls.entries()) {
      const canvas = pageEl.querySelector(
        ".pf-pdf-canvas"
      ) as HTMLCanvasElement | null;
      if (!canvas) continue;
      if (isDark) {
        if (
          canvas.dataset.pfDarkMode !== "oklab" &&
          canvas.dataset.pfDarkMode !== "preserved"
        ) {
          applyOklabDarkModeToCanvas(canvas, {
            imageRects: this._pageImageRects.get(pageNumber),
            preserveRects: this._getDarkPreserveRects(pageNumber),
          });
        }
      } else {
        if (canvas.dataset.pfDarkMode === "oklab") {
          delete canvas.dataset.pfDarkMode;
          this._renderedPages.delete(pageNumber);
          needsRerender = true;
        } else if (canvas.dataset.pfDarkMode) {
          delete canvas.dataset.pfDarkMode;
        }
      }
    }
    if (needsRerender && this._doc) {
      this._scheduleVisibleRender(true);
    }
    let needsTransRerender = false;
    for (const canvas of Array.from(
      this.contentEl?.querySelectorAll<HTMLCanvasElement>(
        ".pf-trans-pdf-canvas, .pf-trans-sbs-canvas"
      ) ?? []
    )) {
      if (isDark) {
        if (
          canvas.dataset.pfDarkMode !== "oklab" &&
          (canvas.dataset.pfDarkMode !== "preserved" ||
            this._pendingDarkTransCanvases.has(canvas))
        ) {
          const pn = Number(canvas.getAttribute("data-page-number") || "0");
          const cachedTransRects =
            pn > 0
              ? this._liveTrans.getTranslatedPageImageRects(pn)
              : undefined;
          if (pn > 0 && cachedTransRects === undefined) {
            if (!this._pendingDarkTransCanvases.has(canvas)) {
              this._pendingDarkTransCanvases.add(canvas);
              // Prevent intermediate CSS `invert(0.88)` flash while awaiting XObject rects
              canvas.dataset.pfDarkMode = "preserved";
              void this._liveTrans
                .ensureTranslatedPageImageRects(pn)
                .then((transRects) => {
                  const stillPending =
                    this._pendingDarkTransCanvases.has(canvas);
                  this._pendingDarkTransCanvases.delete(canvas);
                  if (
                    stillPending &&
                    this._readingTheme === "dark" &&
                    canvas.isConnected &&
                    canvas.dataset.pfDarkMode !== "oklab"
                  ) {
                    applyOklabDarkModeToCanvas(canvas, {
                      imageRects: transRects,
                      preserveRects: this._getDarkPreserveRects(pn),
                    });
                  }
                });
            }
          } else {
            this._pendingDarkTransCanvases.delete(canvas);
            applyOklabDarkModeToCanvas(canvas, {
              imageRects: cachedTransRects,
              preserveRects:
                pn > 0 ? this._getDarkPreserveRects(pn) : undefined,
            });
          }
        }
      } else {
        this._pendingDarkTransCanvases.delete(canvas);
        if (canvas.dataset.pfDarkMode) {
          const wasOklab = canvas.dataset.pfDarkMode === "oklab";
          delete canvas.dataset.pfDarkMode;
          if (wasOklab) needsTransRerender = true;
        }
      }
    }
    if (needsTransRerender) {
      const { visible } = this._getVisiblePageRange();
      const targetPages = Array.from(
        new Set([this._currentPage, ...visible].filter((p) => p >= 1))
      );
      this._liveTrans.invalidateRenderedCanvases(targetPages);
    }
  }

  /**
   * Show a persistent, dismissible inline error pill inside the PDF view.
   * Never auto-dismisses so annotation save / grounding errors stay visible
   * until the user retries or dismisses them.
   */
  public showErrorPill(
    message: string,
    opts?: { onRetry?: () => void | Promise<void>; retryLabel?: string }
  ): void {
    const clean = (message || "").trim() || lbl("操作失败", "Operation failed");
    const root = this.contentEl;
    if (!root) return;
    if (!this._errorPillEl || !root.contains(this._errorPillEl)) {
      const doc = this._domDoc();
      const pill = doc.createElement("div");
      pill.className = "pf-pdf-error-pill pf-elev-floating";
      pill.setAttribute("role", "alert");
      pill.setAttribute("aria-live", "assertive");
      pill.setAttribute("data-pf-testid", "pdf-error-pill");

      const ic = doc.createElement("span");
      ic.className = "pf-pdf-error-pill-icon";
      setPfIcon(ic, "alert-triangle", 14);
      pill.appendChild(ic);

      const txt = doc.createElement("span");
      txt.className = "pf-pdf-error-pill-text";
      txt.setAttribute("data-pf-testid", "pdf-error-text");
      pill.appendChild(txt);

      const countEl = doc.createElement("span");
      countEl.className = "pf-pdf-error-pill-count pf-tnum pf-is-hidden";
      countEl.setAttribute("data-pf-testid", "pdf-error-count");
      pill.appendChild(countEl);

      const retryBtn = doc.createElement("button");
      retryBtn.className = "pf-pdf-error-pill-retry pf-is-hidden";
      retryBtn.type = "button";
      retryBtn.textContent = opts?.retryLabel || lbl("重试", "Retry");
      retryBtn.setAttribute("data-pf-testid", "pdf-error-retry");
      retryBtn.addEventListener("click", () => {
        const fn = this._lastErrorRetry;
        if (!fn) return;
        retryBtn.disabled = true;
        void Promise.resolve()
          .then(() => fn())
          .finally(() => {
            if (this._errorPillRetryBtn === retryBtn) {
              retryBtn.disabled = false;
            }
          });
      });
      pill.appendChild(retryBtn);

      const dismissBtn = doc.createElement("button");
      dismissBtn.className = "pf-pdf-error-pill-dismiss";
      dismissBtn.type = "button";
      dismissBtn.setAttribute("data-pf-testid", "pdf-error-dismiss");
      const dismissLabel = lbl("关闭错误提示", "Dismiss error");
      dismissBtn.setAttribute("aria-label", dismissLabel);
      dismissBtn.title = dismissLabel;
      setPfIcon(dismissBtn, "x", 13);
      dismissBtn.addEventListener("click", () => this.dismissErrorPill());
      pill.appendChild(dismissBtn);

      root.appendChild(pill);
      this._errorPillEl = pill;
      this._errorPillTextEl = txt;
      this._errorPillCountEl = countEl;
      this._errorPillRetryBtn = retryBtn;
    }

    if (
      this._lastErrorMessage === clean &&
      !this._errorPillEl.classList.contains("pf-is-hidden")
    ) {
      this._lastErrorCount += 1;
    } else {
      this._lastErrorMessage = clean;
      this._lastErrorCount = 1;
    }
    this._lastErrorRetry = opts?.onRetry ?? null;

    if (this._errorPillTextEl) {
      this._errorPillTextEl.textContent = clean;
    }
    if (this._errorPillCountEl) {
      if (this._lastErrorCount > 1) {
        this._errorPillCountEl.textContent = `×${this._lastErrorCount}`;
        this._errorPillCountEl.classList.remove("pf-is-hidden");
      } else {
        this._errorPillCountEl.textContent = "";
        this._errorPillCountEl.classList.add("pf-is-hidden");
      }
    }
    if (this._errorPillRetryBtn) {
      if (this._lastErrorRetry) {
        this._errorPillRetryBtn.textContent =
          opts?.retryLabel || lbl("重试", "Retry");
        this._errorPillRetryBtn.classList.remove("pf-is-hidden");
      } else {
        this._errorPillRetryBtn.classList.add("pf-is-hidden");
      }
    }
    this._errorPillEl.classList.remove("pf-is-hidden");
  }

  public dismissErrorPill(): void {
    this._lastErrorMessage = "";
    this._lastErrorCount = 0;
    this._lastErrorRetry = null;
    if (this._errorPillEl) {
      this._errorPillEl.classList.add("pf-is-hidden");
    }
  }

  private _clearPlaceholderHold(pageNumber: number): void {
    const timer = this._placeholderHoldTimers.get(pageNumber);
    if (timer) {
      clearTimeout(timer);
      this._placeholderHoldTimers.delete(pageNumber);
    }
    this._pageEls.get(pageNumber)?.classList.remove("is-loading-hold");
  }

  private _schedulePlaceholderHold(pageNumber: number): void {
    const pageEl = this._pageEls.get(pageNumber);
    if (!pageEl || pageEl.querySelector(".pf-pdf-canvas")) return;
    if (this._placeholderHoldTimers.has(pageNumber)) return;
    const timer = setTimeout(() => {
      this._placeholderHoldTimers.delete(pageNumber);
      const curEl = this._pageEls.get(pageNumber);
      if (curEl && !curEl.querySelector(".pf-pdf-canvas")) {
        curEl.classList.add("is-loading-hold");
      }
    }, PaperForgePdfView.PLACEHOLDER_HOLD_MS);
    this._placeholderHoldTimers.set(pageNumber, timer);
  }

  private _recordJump(fromPage: number, toPage: number): void {
    if (this._navigatingHistory) return;
    if (!Number.isFinite(fromPage) || !Number.isFinite(toPage)) return;
    if (fromPage === toPage) return;
    if (this._jumpHistoryIdx < this._jumpHistory.length - 1) {
      this._jumpHistory = this._jumpHistory.slice(0, this._jumpHistoryIdx + 1);
    }
    if (this._jumpHistory.length === 0) {
      this._jumpHistory.push(fromPage);
      this._jumpHistoryIdx = 0;
    } else if (this._jumpHistory[this._jumpHistoryIdx] !== fromPage) {
      this._jumpHistory.push(fromPage);
      this._jumpHistoryIdx = this._jumpHistory.length - 1;
    }
    this._jumpHistory.push(toPage);
    if (this._jumpHistory.length > 40) {
      this._jumpHistory.shift();
    }
    this._jumpHistoryIdx = this._jumpHistory.length - 1;
    this._syncJumpHistoryButtons();
  }

  private _jumpBack(): void {
    if (this._jumpHistoryIdx <= 0) return;
    this._jumpHistoryIdx -= 1;
    const target = this._jumpHistory[this._jumpHistoryIdx];
    this._navigatingHistory = true;
    try {
      this.scrollToPage(target);
    } finally {
      this._navigatingHistory = false;
      this._syncJumpHistoryButtons();
    }
  }

  private _jumpForward(): void {
    if (this._jumpHistoryIdx >= this._jumpHistory.length - 1) return;
    this._jumpHistoryIdx += 1;
    const target = this._jumpHistory[this._jumpHistoryIdx];
    this._navigatingHistory = true;
    try {
      this.scrollToPage(target);
    } finally {
      this._navigatingHistory = false;
      this._syncJumpHistoryButtons();
    }
  }

  private _syncJumpHistoryButtons(): void {
    const hasHistory = this._jumpHistory.length > 1;
    this._pdfHistoryClusterEl?.classList.toggle(
      "pf-is-hidden",
      !hasHistory || this._surfaceMode === "reconstruct"
    );
    if (this._jumpBackBtn) {
      this._jumpBackBtn.disabled = this._jumpHistoryIdx <= 0;
    }
    if (this._jumpForwardBtn) {
      this._jumpForwardBtn.disabled =
        this._jumpHistoryIdx < 0 ||
        this._jumpHistoryIdx >= this._jumpHistory.length - 1;
    }
  }

  private _buildAskAiSelectionPrompt(selData: {
    pageNumber: number;
    exactText: string;
  }): string {
    const key = this._state.paperKey || "CURRENT_PAPER";
    const quote = normalizeQuoteText(selData.exactText).slice(0, 800);
    return `Analyze this passage from paper ${key} (p.${selData.pageNumber}) using PaperForge tools (paperforge_paper_board / paperforge_read_paper):\n> "${quote}"\nExplain its clinical/methodological significance, assumptions, and potential limitations.`;
  }

  private _insertIntoAdjacentSplitNote(payload: string): boolean {
    try {
      const ws = this.app?.workspace as unknown as {
        getLeavesOfType?: (t: string) => Array<{
          view?: {
            file?: { path?: string };
            editor?: {
              replaceSelection?: (s: string) => void;
              getValue?: () => string;
            };
          };
        }>;
      };
      const leaves = ws?.getLeavesOfType?.("markdown") ?? [];
      if (leaves.length === 0) return false;
      const noteRel = (this._ctx?.note_rel_path || "").replace(/\\/g, "/");
      const preferred =
        leaves.find(
          (l) =>
            noteRel &&
            (l.view?.file?.path || "").replace(/\\/g, "/") === noteRel &&
            typeof l.view?.editor?.replaceSelection === "function"
        ) ??
        leaves.find(
          (l) => typeof l.view?.editor?.replaceSelection === "function"
        );
      if (!preferred?.view?.editor?.replaceSelection) return false;
      preferred.view.editor.replaceSelection(`\n${payload}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private _bindKeyboardShortcuts(): void {
    if (!this.contentEl || this._keyHandler) return;
    if (this.contentEl.tabIndex < 0) {
      this.contentEl.tabIndex = -1;
    }
    this._keyHandler = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      const target = ev.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const inInput =
        tag === "input" ||
        tag === "textarea" ||
        Boolean(target?.isContentEditable);
      if (
        !inInput &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.altKey &&
        !ev.shiftKey &&
        (ev.key === "f" || ev.key === "F")
      ) {
        ev.preventDefault();
        this.toggleFocusMode();
        return;
      }
      const inSearchInput = target === this._searchInputEl;
      const hasSearchValue = Boolean(
        this._searchQuery || this._searchInputEl?.value
      );
      const hasSelection = Boolean(this._activeSelection?.exactText);
      const hasNativeWindowSelection = hasSelection
        ? Boolean(this._domWin().getSelection()?.toString()?.trim())
        : false;
      const total = this._doc?.numPages || this._ctx?.page_count || 1;

      const resolved = resolvePdfKeyAction(ev, {
        inInput,
        inSearchInput,
        hasSearchValue,
        hasSelection,
        hasNativeWindowSelection,
        currentPage: this._currentPage,
        totalPages: total,
        surfaceMode: this._surfaceMode,
      });
      if (!resolved) return;

      switch (resolved.action) {
        case "find":
          ev.preventDefault();
          this._openAndFocusSearch();
          return;
        case "clear_search":
          ev.preventDefault();
          this._clearSearch(true);
          return;
        case "escape": {
          // If a shared LayerStack already owns an active overlay, let it dismiss strictly 1 layer.
          const ls = this._getLayerStack();
          if (ls?.hasOpen()) {
            return;
          }
          if (this._dismissTopmostTransientPopup()) {
            ev.preventDefault();
            ev.stopPropagation();
            return;
          }
          if (this._continuousHighlight || this._activeTool !== "select") {
            this._continuousHighlight = false;
            this._activeTool = "select";
            this._syncChromeState();
          }
          return;
        }
        case "jump_back":
          ev.preventDefault();
          this._jumpBack();
          return;
        case "jump_forward":
          ev.preventDefault();
          this._jumpForward();
          return;
        case "selection_color_digit": {
          const sel = this._activeSelection;
          const swatch =
            resolved.digitIndex !== undefined
              ? PREVIEW_HIGHLIGHT_SWATCHES[resolved.digitIndex]
              : undefined;
          if (!sel || !swatch) return;
          ev.preventDefault();
          this._dismissSelectionBar();
          void this._commitQuickTextMarkup(sel, swatch.id, "highlight");
          this._clearVisualSelection();
          return;
        }
        case "selection_highlight": {
          const sel = this._activeSelection;
          if (!sel) return;
          ev.preventDefault();
          this._dismissSelectionBar();
          void this._commitQuickTextMarkup(
            sel,
            this._highlightColor,
            "highlight"
          );
          this._clearVisualSelection();
          return;
        }
        case "selection_underline": {
          const sel = this._activeSelection;
          if (!sel) return;
          ev.preventDefault();
          this._dismissSelectionBar();
          void this._commitQuickTextMarkup(
            sel,
            this._highlightColor,
            "underline"
          );
          this._clearVisualSelection();
          return;
        }
        case "selection_note": {
          const sel = this._activeSelection;
          if (!sel) return;
          ev.preventDefault();
          this._dismissSelectionBar();
          this._openCreatePopover({
            anchorEl: sel.pageEl,
            page: sel.pageNumber,
            rects: sel.rects,
            kind: this._highlightKind,
            exactText: sel.exactText,
          });
          return;
        }
        case "selection_copy": {
          if (!this._activeSelection?.exactText) return;
          ev.preventDefault();
          void navigator.clipboard
            ?.writeText?.(normalizeQuoteText(this._activeSelection.exactText))
            .catch(() => {});
          return;
        }
        case "cycle_theme":
          ev.preventDefault();
          this._cycleReadingTheme();
          return;
        case "undo":
          ev.preventDefault();
          void this._undoLastAction();
          return;
        case "zoom_in":
          ev.preventDefault();
          this._adjustZoom(1);
          return;
        case "zoom_out":
          ev.preventDefault();
          this._adjustZoom(-1);
          return;
        case "zoom_reset":
          ev.preventDefault();
          this._fitWidth = false;
          this._columnZoomActive = false;
          this._setScaleAnchored(1.0, undefined, undefined, false);
          return;
        case "fit_width":
          ev.preventDefault();
          this._columnZoomActive = false;
          this.setFitWidth(true);
          return;
        case "column_zoom":
          ev.preventDefault();
          this._toggleSmartColumnZoom(this._currentPage || 1);
          return;
        case "toggle_sidebar":
          ev.preventDefault();
          this._sidebarUserToggled = true;
          this._sidebarOpen = !this._sidebarOpen;
          {
            const tabSwitched = this._sidebarOpen
              ? this._applyCompanionSidebarTabDefault(true)
              : false;
            this._syncChromeState();
            if (!this._sidebarOpen) {
              this._revokeThumbUrls();
            } else if (!tabSwitched && this._sidebarTab === "thumbs") {
              this._renderSidebarBody();
            }
          }
          return;
        case "scroll_down": {
          ev.preventDefault();
          const sc = this._scrollEl;
          if (sc) {
            const step = Math.max(
              120,
              Math.round((sc.clientHeight || 600) * 0.28)
            );
            if (typeof sc.scrollBy === "function") {
              sc.scrollBy({ top: step, behavior: "smooth" });
            } else {
              sc.scrollTop += step;
            }
          }
          return;
        }
        case "scroll_up": {
          ev.preventDefault();
          const sc = this._scrollEl;
          if (sc) {
            const step = Math.max(
              120,
              Math.round((sc.clientHeight || 600) * 0.28)
            );
            if (typeof sc.scrollBy === "function") {
              sc.scrollBy({ top: -step, behavior: "smooth" });
            } else {
              sc.scrollTop = Math.max(0, sc.scrollTop - step);
            }
          }
          return;
        }
        case "first_page":
          ev.preventDefault();
          this.scrollToPage(1);
          return;
        case "last_page":
          ev.preventDefault();
          this.scrollToPage(total);
          return;
        case "next_page":
          ev.preventDefault();
          this.scrollToPage(this._currentPage + 1);
          return;
        case "prev_page":
          ev.preventDefault();
          this.scrollToPage(this._currentPage - 1);
          return;
      }
    };
    this.contentEl.addEventListener("keydown", this._keyHandler);

    if (!this._copyHandler) {
      this._copyHandler = (ev: ClipboardEvent) => {
        if (!this._activeSelection?.exactText) return;
        const winSel = this._domWin().getSelection()?.toString()?.trim();
        if (winSel) return;
        ev.clipboardData?.setData(
          "text/plain",
          normalizeQuoteText(this._activeSelection.exactText)
        );
        ev.preventDefault();
      };
      this.contentEl.addEventListener("copy", this._copyHandler);
    }
  }

  private _adjustZoom(directionOrDelta: number): void {
    this._fitWidth = false;
    const steps = PaperForgePdfView.BUTTON_ZOOM_STEPS;
    let target: number;
    if (directionOrDelta > 0) {
      target =
        steps.find((s) => s > this._scale + 0.015) ??
        Math.min(PaperForgePdfView.MAX_SCALE, this._scale * 1.15);
    } else if (directionOrDelta < 0) {
      const rev = [...steps].reverse();
      target =
        rev.find((s) => s < this._scale - 0.015) ??
        Math.max(PaperForgePdfView.MIN_SCALE, this._scale / 1.15);
    } else {
      target = this._scale;
    }
    this._setScaleAnchored(target, undefined, undefined, false);
  }

  private _recomputeFitWidthScale(): number {
    const isSbs = this._liveTrans.getMode() === "side_by_side";
    const isNarrow = this.contentEl?.classList.contains("is-narrow") ?? false;
    const pad = isSbs ? 32 : isNarrow ? 16 : 48;
    const sbsW = isSbs ? this._sideBySidePaneEl?.clientWidth || 0 : 0;
    const srcW =
      this._scrollEl?.clientWidth || this.contentEl?.clientWidth || 720;
    const w = Math.max(220, (sbsW > 0 ? Math.min(srcW, sbsW) : srcW) - pad);
    const baseW =
      this._firstPageBaseWidth > 100 ? this._firstPageBaseWidth : 595;
    return Math.max(0.35, Math.min(2.4, Math.round((w / baseW) * 100) / 100));
  }

  private _updateToolbarOverflowState(): void {
    const tb = this._toolbarEl;
    if (!tb || !tb.isConnected) return;
    const maxScroll = Math.max(0, tb.scrollWidth - tb.clientWidth);
    const hasOverflow = maxScroll > 4;
    const w = this.contentEl?.clientWidth || tb.clientWidth || 0;
    const hasCollapsedTools =
      (w > 0 && w <= 880) ||
      Boolean(
        this.contentEl?.classList.contains("is-narrow") ||
        this.contentEl?.classList.contains("is-ultra-narrow")
      );
    tb.classList.toggle("is-overflow-left", hasOverflow && tb.scrollLeft > 4);
    tb.classList.toggle(
      "is-overflow-right",
      hasOverflow && tb.scrollLeft < maxScroll - 4
    );
    if (this._toolbarMoreBtn) {
      this._toolbarMoreBtn.classList.toggle(
        "pf-is-hidden",
        !hasCollapsedTools && !hasOverflow
      );
    }
  }

  private _bindNarrowObserver(): void {
    const updateNarrow = () => {
      const w = this.contentEl?.clientWidth || 0;
      if (w > 0) {
        this.contentEl.classList.toggle("is-compact", w <= 920);
        this.contentEl.classList.toggle("is-narrow", w <= 680);
        this.contentEl.classList.toggle("is-ultra-narrow", w <= 520);
        this.contentEl?.classList.toggle("pf-pdf-focus-mode", this._focusMode);
        this._syncFocusModeButton();
        this._updateToolbarOverflowState();
        if (w <= 640 && !this._sidebarUserToggled && this._sidebarOpen) {
          this._sidebarOpen = false;
          this._syncChromeState();
          this._revokeThumbUrls();
        }
        if (this._fitWidth && Math.abs(w - this._lastViewportWidth) > 8) {
          this._lastViewportWidth = w;
          if (this._resizeFitTimer) clearTimeout(this._resizeFitTimer);
          this._resizeFitTimer = setTimeout(() => {
            this._resizeFitTimer = null;
            if (!this._fitWidth || !this._doc) return;
            const nextScale = this._recomputeFitWidthScale();
            if (Math.abs(nextScale - this._scale) >= 0.03) {
              this._setScaleAnchored(nextScale, undefined, undefined, false);
            }
          }, 150);
        } else {
          this._lastViewportWidth = w;
        }
        if (this._liveTrans.getMode() === "side_by_side") {
          this._liveTrans.refreshSbsFit();
        }
      }
    };
    updateNarrow();
    if (typeof ResizeObserver === "function" && this.contentEl) {
      this._resizeObserver?.disconnect();
      this._resizeObserver = new ResizeObserver(() => updateNarrow());
      this._resizeObserver.observe(this.contentEl);
    }
  }

  async onClose(): Promise<void> {
    this._flushReadingProgress();
    this._getLayerStack()?.unregister(`${this._layerPrefix}:trans-bar`);
    this._clearEvidenceFocus();
    this._clearTocJumpFlash();
    this._zoomBurstAnchor = null;
    if (this._searchDebounceTimer) {
      clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = null;
    }
    if (this._resizeFitTimer) {
      clearTimeout(this._resizeFitTimer);
      this._resizeFitTimer = null;
    }
    if (this._zoomDebounceTimer) {
      clearTimeout(this._zoomDebounceTimer);
      this._zoomDebounceTimer = null;
    }
    if (this._zoomRafId !== null) {
      this._domWin().cancelAnimationFrame?.(this._zoomRafId);
      this._zoomRafId = null;
    }
    if (this._neighborPreloadTimer) {
      clearTimeout(this._neighborPreloadTimer);
      this._neighborPreloadTimer = null;
    }
    this._clearHiResTile();
    this._handPanCleanup?.();
    this._handPanCleanup = null;
    this._spacePanHeld = false;
    this._spacePanDragged = false;
    this._columnZoomActive = false;
    if (this._reloadDebounceTimer) {
      clearTimeout(this._reloadDebounceTimer);
      this._reloadDebounceTimer = null;
    }
    if (this._scrollSettleTimer) {
      clearTimeout(this._scrollSettleTimer);
      this._scrollSettleTimer = null;
    }
    if (this._scrollDragTimer) {
      clearTimeout(this._scrollDragTimer);
      this._scrollDragTimer = null;
    }
    if (this._renderRafId !== null) {
      this._domWin().cancelAnimationFrame?.(this._renderRafId);
      this._renderRafId = null;
    }
    this._renderQueue = [];
    this._renderRafPending = false;
    this._suppressScrollUntilTs = 0;
    if (this._wheelContentHandler && this.contentEl) {
      this.contentEl.removeEventListener("wheel", this._wheelContentHandler, {
        capture: true,
      });
      this._wheelContentHandler = null;
    }
    this._altRevealCleanup?.();
    this._altRevealCleanup = null;
    this._stopTxPoll();
    this._tx = {
      st: null,
      p: null,
      re: false,
      bar: null,
      t: null,
      ep: this._tx.ep,
      ps: null,
      pf: null,
    };
    this._liveTrans.destroy();
    this._sideBySidePaneEl = null;
    this._reconstructReader.unmount();
    this._reconstructHostEl = null;
    this._surfaceMode = "pdf";
    this._emitTransState();
    if (this._clearAiConfirmTimer) {
      clearTimeout(this._clearAiConfirmTimer);
      this._clearAiConfirmTimer = null;
    }
    for (const timer of this._placeholderHoldTimers.values()) {
      clearTimeout(timer);
    }
    this._placeholderHoldTimers.clear();
    this._errorPillEl = null;
    this._errorPillTextEl = null;
    this._errorPillCountEl = null;
    this._errorPillRetryBtn = null;
    this._lastErrorRetry = null;
    this._dismissHoverCard(true);
    this._closeVisualLightbox(false);
    this._mdComponent.unload?.();
    if (this._keyHandler && this.contentEl) {
      this.contentEl.removeEventListener("keydown", this._keyHandler);
      this._keyHandler = null;
    }
    if (this._txBarEscHandler && this.contentEl) {
      this.contentEl.removeEventListener("keydown", this._txBarEscHandler);
      this._txBarEscHandler = null;
    }
    if (this._copyHandler && this.contentEl) {
      this.contentEl.removeEventListener("copy", this._copyHandler);
      this._copyHandler = null;
    }
    for (const cleanup of Array.from(this._activeDragCleanups)) {
      cleanup();
    }
    this._activeDragCleanups.clear();
    if (this._visibilityHandler) {
      this._domDoc().removeEventListener(
        "visibilitychange",
        this._visibilityHandler
      );
      this._visibilityHandler = null;
    }
    if (this._scrollHandler && this._scrollEl) {
      this._scrollEl.removeEventListener("scroll", this._scrollHandler);
      this._scrollHandler = null;
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this._stateRef) {
      const ws = this.app?.workspace as unknown as {
        offref?: (ref: EventRef) => void;
      };
      ws?.offref?.(this._stateRef);
      this._stateRef = null;
    }
    if (this._companionOpenedRef) {
      const ws = this.app?.workspace as unknown as {
        offref?: (ref: EventRef) => void;
      };
      ws?.offref?.(this._companionOpenedRef);
      this._companionOpenedRef = null;
    }
    if (this._configChangedRef) {
      const ws = this.app?.workspace as unknown as {
        offref?: (ref: EventRef) => void;
      };
      ws?.offref?.(this._configChangedRef);
      this._configChangedRef = null;
    }
    this._teardownDocument();
    this.contentEl.empty();
  }

  private _subscribeStateChanges(): void {
    if (this._stateRef) return;
    const ws = this.app?.workspace as unknown as {
      on?: (ev: string, cb: (payload?: unknown) => void) => EventRef;
    };
    if (typeof ws?.on === "function") {
      this._stateRef = ws.on(
        "paperforge:state-changed",
        (payload?: unknown) => {
          const key = this._state.paperKey;
          const hasSurface =
            Boolean(this._doc) ||
            this._reconstructReader.isMounted() ||
            this._surfaceMode === "reconstruct";
          if (!key || !hasSurface) return;
          const state =
            payload && typeof payload === "object"
              ? (payload as {
                  changedKeys?: unknown;
                  assetsChanged?: unknown;
                  progressOnly?: unknown;
                })
              : undefined;
          if (state?.progressOnly === true) return;
          const changedKeys = Array.isArray(state?.changedKeys)
            ? state.changedKeys.filter(
                (k): k is string => typeof k === "string"
              )
            : [];
          if (changedKeys.length > 0) {
            if (changedKeys.includes(key)) {
              this._scheduleReloadAnnotations();
            }
            return;
          }
          // Non-data UI state broadcasts (banner/permission updates, etc.)
          // must not trigger an annotation reload.
          if (state?.assetsChanged === false) return;
          this._scheduleReloadAnnotations();
        }
      );
      if (!this._companionOpenedRef) {
        this._companionOpenedRef = ws.on("paperforge:companion-opened", () => {
          this._unifiedCompanionActive = true;
          this.contentEl?.toggleClass("is-unified-companion", true);
          if (!this._sidebarUserToggled && this._sidebarOpen) {
            this._sidebarOpen = false;
            this._syncChromeState();
            this._revokeThumbUrls();
          }
          this._applyCompanionSidebarTabDefault(this._sidebarOpen);
        });
      }
      if (!this._configChangedRef) {
        this._configChangedRef = ws.on("paperforge:config-changed", () => {
          if (!this._state.paperKey || !this._doc) return;
          void this._txCheck(true);
        });
      }
    }
  }

  private _syncReconstructHighlights(): void {
    if (this._reconstructReader.isMounted()) {
      this._reconstructReader.applyHighlights(
        annotationsToReconstructHighlights(this._annotations)
      );
    }
  }

  private _unloadMarginMdComponents(pageNumber?: number): void {
    if (pageNumber !== undefined) {
      const comps = this._marginMdComponents.get(pageNumber);
      if (comps) {
        for (const comp of comps) {
          try {
            comp.unload?.();
          } catch {
            // Non-fatal teardown noise
          }
        }
        this._marginMdComponents.delete(pageNumber);
      }
      return;
    }
    for (const comps of this._marginMdComponents.values()) {
      for (const comp of comps) {
        try {
          comp.unload?.();
        } catch {
          // Non-fatal teardown noise
        }
      }
    }
    this._marginMdComponents.clear();
  }

  private _scheduleReloadAnnotations(): void {
    if (this._reloadDebounceTimer) {
      clearTimeout(this._reloadDebounceTimer);
    }
    this._reloadDebounceTimer = setTimeout(() => {
      this._reloadDebounceTimer = null;
      void this._reloadAnnotationsOnly();
    }, PaperForgePdfView.RELOAD_DEBOUNCE_MS);
  }

  private async _reloadAnnotationsOnly(): Promise<void> {
    const key = this._state.paperKey;
    const loadVersion = this._loadVersion;
    if (!key) return;
    try {
      const list = await this.plugin.getClient().listAnnotations(key);
      if (this._state.paperKey !== key || this._loadVersion !== loadVersion) {
        return;
      }
      this._annotations = list;
      if (this._ctx) {
        this._ctx.annotations = list;
      }
      if (this._doc) {
        await this._loadTocOutline();
        if (this._state.paperKey !== key || this._loadVersion !== loadVersion) {
          return;
        }
      }
      this._refreshOverlays();
      this._syncReconstructHighlights();
      this._renderSidebarBody();
      this._emitReaderStateToCompanion();
      if (this._doc) {
        void this._upgradeUngroundedAnnotations(key, loadVersion);
      }
    } catch {
      // Transient reload errors stay silent so the reading flow continues
    }
  }

  private _cancelAllRenderTasks(): void {
    for (const [page, task] of this._renderTasks.entries()) {
      try {
        task.cancel();
      } catch {
        // Ignore pdf.js cancel errors
      }
      this._renderTasks.delete(page);
    }
  }

  private _cancelPageRenderTask(pageNumber: number): void {
    const task = this._renderTasks.get(pageNumber);
    if (!task) return;
    try {
      task.cancel();
    } catch {
      // Ignore pdf.js cancel errors
    }
    this._renderTasks.delete(pageNumber);
  }

  private _revokeThumbUrls(): void {
    if (
      typeof URL !== "undefined" &&
      typeof URL.revokeObjectURL === "function"
    ) {
      for (const url of this._thumbObjectUrls.values()) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore invalid blob URLs
        }
      }
    }
    this._thumbObjectUrls.clear();
  }

  private _teardownDocument(): void {
    if (this._progressSaveTimer) {
      clearTimeout(this._progressSaveTimer);
      this._progressSaveTimer = null;
    }
    this._progressReadyForKey = "";
    this._closeTransientPopups();
    this._clearEvidenceFocus();
    this._clearTocJumpFlash();
    this._zoomBurstAnchor = null;
    this._activeWheelAnchor = null;
    this._activeZoomAnchor = null;
    this._pendingOffscreenScale = false;
    if (this._loadingTask) {
      const staleTask = this._loadingTask;
      this._loadingTask = null;
      try {
        void staleTask.destroy?.();
      } catch {
        // Ignore pdf.js loading-task cancel errors
      }
    }
    if (this._resizeFitTimer) {
      clearTimeout(this._resizeFitTimer);
      this._resizeFitTimer = null;
    }
    this._stopTxPoll();
    this._getLayerStack()?.unregister(`${this._layerPrefix}:trans-bar`);
    this._tx = {
      st: null,
      p: null,
      re: false,
      bar: null,
      t: null,
      ep: this._tx.ep,
      ps: null,
      pf: null,
    };
    this._handPanCleanup?.();
    this._handPanCleanup = null;
    this._spacePanHeld = false;
    this._spacePanDragged = false;
    if (this._wheelContentHandler && this.contentEl) {
      this.contentEl.removeEventListener("wheel", this._wheelContentHandler, {
        capture: true,
      });
      this._wheelContentHandler = null;
    }
    this._altRevealCleanup?.();
    this._altRevealCleanup = null;
    this._liveTrans.cancelActiveRenders();
    this._liveTrans.setZoomSyncLocked(false);
    this._liveTrans.previewSbsScale(1);
    this._liveTrans.attachContainers(null, new Map(), null, null);
    this._sbsDividerEl = null;
    this._sbsSplitPct = 50;
    this._sideBySidePaneEl = null;
    if (this._txBarEscHandler && this.contentEl) {
      this.contentEl.removeEventListener("keydown", this._txBarEscHandler);
      this._txBarEscHandler = null;
    }
    for (const cleanup of Array.from(this._activeDragCleanups)) {
      cleanup();
    }
    this._activeDragCleanups.clear();
    this._reconstructReader.unmount();
    this._reconstructHostEl = null;
    this._reconstructStatus = null;
    this._surfaceMode = "pdf";
    this._hasPdfDoc = true;
    if (this._searchDebounceTimer) {
      clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = null;
    }
    if (this._zoomDebounceTimer) {
      clearTimeout(this._zoomDebounceTimer);
      this._zoomDebounceTimer = null;
    }
    if (this._zoomRafId !== null) {
      this._domWin().cancelAnimationFrame?.(this._zoomRafId);
      this._zoomRafId = null;
    }
    if (this._neighborPreloadTimer) {
      clearTimeout(this._neighborPreloadTimer);
      this._neighborPreloadTimer = null;
    }
    this._clearHiResTile();
    this._columnZoomActive = false;
    if (this._reloadDebounceTimer) {
      clearTimeout(this._reloadDebounceTimer);
      this._reloadDebounceTimer = null;
    }
    if (this._scrollSettleTimer) {
      clearTimeout(this._scrollSettleTimer);
      this._scrollSettleTimer = null;
    }
    if (this._scrollDragTimer) {
      clearTimeout(this._scrollDragTimer);
      this._scrollDragTimer = null;
    }
    if (this._renderRafId !== null) {
      this._domWin().cancelAnimationFrame?.(this._renderRafId);
      this._renderRafId = null;
    }
    this._renderQueue = [];
    this._renderRafPending = false;
    this._suppressScrollUntilTs = 0;
    this._pageBaseSizes.clear();
    this._pageImageRects.clear();
    this._modePillBtns.clear();
    this._reconstructLayoutBtns.clear();
    this._reconstructLangBtns.clear();
    this._pdfRightPdfOnlyEls = [];
    this._pdfNavClusterEl = null;
    this._pdfHistoryClusterEl = null;
    this._pdfZoomClusterEl = null;
    this._reconstructControlsEl = null;
    this._reconstructFontLabelEl = null;
    this._toolbarEl = null;
    this._toolbarMoreBtn = null;
    this._focusModeBtn = null;
    this._searchWrapEl = null;
    this._narrowSearchOpen = false;
    this._retransBtn = null;
    this._getLayerStack()?.unregister(`${this._layerPrefix}:search`);
    this._removeFallbackEscListener();
    if (this._clearAiConfirmTimer) {
      clearTimeout(this._clearAiConfirmTimer);
      this._clearAiConfirmTimer = null;
    }
    for (const timer of this._placeholderHoldTimers.values()) {
      clearTimeout(timer);
    }
    this._placeholderHoldTimers.clear();
    this._errorPillEl = null;
    this._errorPillTextEl = null;
    this._errorPillCountEl = null;
    this._errorPillRetryBtn = null;
    this._lastErrorRetry = null;
    this._dismissHoverCard(true);
    this._closeVisualLightbox(false);
    this._unloadMarginMdComponents();
    this._mdComponent.unload?.();
    this._isFastScrolling = false;
    this._searchGen += 1;
    this._cancelAllRenderTasks();
    this._revokeThumbUrls();
    if (this._observer) {
      this._observer.disconnect();
      this._observer = null;
    }
    if (this._scrollHandler && this._scrollEl) {
      this._scrollEl.removeEventListener("scroll", this._scrollHandler);
      this._scrollHandler = null;
    }
    for (const pageEl of this._pageEls.values()) {
      pageEl.querySelectorAll<HTMLCanvasElement>("canvas").forEach((canvas) => {
        canvas.width = 0;
        canvas.height = 0;
        canvas.remove();
      });
    }
    if (this._scrollEl) {
      this._scrollEl.textContent = "";
    }
    this._renderedPages.clear();
    this._renderingPages.clear();
    this._pageTexts.clear();
    this._pageTextsLower.clear();
    this._pageTextModels.clear();
    this._transPageTextModels.clear();
    this._transPageTextModelKey = "";
    this._transPageTextPending.clear();
    this._pageEls.clear();
    this._thumbEls.clear();
    this._annotations = [];
    this._boardObjects = [];
    this._tocItems = [];
    this._pagesStageEl = null;
    this._activeSelection = null;
    this._undoStack = [];
    this._undoInFlight = false;
    this._jumpHistory = [];
    this._jumpHistoryIdx = -1;
    this._areaMarqueeEl?.remove();
    this._areaMarqueeEl = null;
    this._searchMatches = [];
    this._searchIndex = 0;
    this._toolBtns.clear();
    if (this._doc && typeof this._doc.destroy === "function") {
      try {
        void this._doc.destroy();
      } catch {
        // Ignore pdf.js teardown noise
      }
    }
    this._doc = null;
  }

  private _dismissSelectionBar(): void {
    this._getLayerStack()?.unregister(`${this._layerPrefix}:selection-bar`);
    this._selectionBarOutsideCleanup?.();
    this._selectionBarOutsideCleanup = null;
    this._selectionBarEl?.remove();
    this._selectionBarEl = null;
  }

  private _closeHighlightDropdown(restoreFocus = true): void {
    const wasOpen = this._highlightMenuEl !== null;
    this._getLayerStack()?.unregister(`${this._layerPrefix}:highlight-menu`);
    this._highlightOutsideCleanup?.();
    this._highlightOutsideCleanup = null;
    this._highlightMenuEl?.remove();
    this._highlightMenuEl = null;
    const prev = this._highlightPrevFocus;
    this._highlightPrevFocus = null;
    if (wasOpen && restoreFocus) {
      this._restoreFocusAfterOverlayClose(prev);
    }
  }

  private _closeOverflowMenu(restoreFocus = true): void {
    const wasOpen = this._overflowMenuEl !== null;
    this._getLayerStack()?.unregister(`${this._layerPrefix}:overflow-menu`);
    this._overflowOutsideCleanup?.();
    this._overflowOutsideCleanup = null;
    this._overflowMenuEl?.remove();
    this._overflowMenuEl = null;
    this._toolbarMoreBtn?.setAttribute("aria-expanded", "false");
    const prev = this._overflowPrevFocus;
    this._overflowPrevFocus = null;
    if (wasOpen && restoreFocus) {
      this._restoreFocusAfterOverlayClose(prev);
    }
  }

  private _closeNotePopover(restoreFocus = true): void {
    const wasOpen = this._popoverEl !== null;
    this._getLayerStack()?.unregister(`${this._layerPrefix}:note-popover`);
    this._popoverOutsideCleanup?.();
    this._popoverOutsideCleanup = null;
    this._popoverEl?.remove();
    this._popoverEl = null;
    const prev = this._popoverPrevFocus;
    this._popoverPrevFocus = null;
    if (wasOpen && restoreFocus) {
      this._restoreFocusAfterOverlayClose(prev);
    }
  }

  /**
   * Dismiss strictly the single topmost transient overlay (fallback when no
   * shared LayerStack is mounted).
   */
  private _dismissTopmostTransientPopup(): boolean {
    if (this._lightboxEl) {
      this._closeVisualLightbox(true);
      return true;
    }
    if (this._popoverEl) {
      this._closeNotePopover(true);
      return true;
    }
    if (this._overflowMenuEl) {
      this._closeOverflowMenu(true);
      return true;
    }
    if (this._highlightMenuEl) {
      this._closeHighlightDropdown(true);
      return true;
    }
    if (this._selectionBarEl) {
      this._dismissSelectionBar();
      return true;
    }
    if (this._areaFloatEl || this._areaMarqueeEl) {
      this._areaFloatEl?.remove();
      this._areaFloatEl = null;
      this._areaMarqueeEl?.remove();
      this._areaMarqueeEl = null;
      return true;
    }
    if (this._hoverCardEl) {
      this._dismissHoverCard(true);
      return true;
    }
    return false;
  }

  private _closeTransientPopups(): void {
    this._dismissHoverCard(true);
    this._closeVisualLightbox(false);
    this._closeNotePopover(false);
    this._closeOverflowMenu(false);
    this._closeHighlightDropdown(false);
    this._areaFloatEl?.remove();
    this._areaFloatEl = null;
    this._areaMarqueeEl?.remove();
    this._areaMarqueeEl = null;
    this._dismissSelectionBar();
  }

  private _renderEmptyState(message: string): void {
    this.contentEl.empty();
    const wrap = this.contentEl.createDiv({ cls: "pf-pdf-empty" });
    wrap.createEl("p", { text: message });
  }

  private async _loadAndRender(): Promise<void> {
    const version = ++this._loadVersion;
    const root = this.contentEl;
    this._tracePdfDeepLink("load.start");
    this._clearEvidenceFocus();
    this._groundingAttemptedAnnIds.clear();
    this._teardownDocument();
    root.empty();
    root.addClass("pf-pdf-view");

    if (!this._state.paperKey) {
      this._renderEmptyState(
        t("pdf_select_paper_hint") ||
          "Open a paper from PaperForge Library or Companion to view its PDF."
      );
      return;
    }

    const loading = root.createDiv({ cls: "pf-pdf-empty" });
    loading.setText(t("pdf_loading") || "Loading PDF...");

    // Start loading Obsidian's PDF.js runtime concurrently while resolving context
    const pdfjsPromise = Promise.resolve()
      .then(() => loadPdfJs())
      .catch((err) => ({ __loadError: err }) as { __loadError: unknown });

    let ctx: PaperPdfContextDto;
    try {
      ctx = await this.plugin.getClient().getPdfContext(this._state.paperKey);
    } catch (err) {
      if (version !== this._loadVersion) return;
      const message = err instanceof Error ? err.message : String(err);
      const host = this.plugin as unknown as {
        _logBackgroundError?: (scope: string, err: unknown) => void;
      };
      host._logBackgroundError?.("pdf.context", err);
      const missing = /unknown paper key|not found/i.test(message);
      loading.setText(
        missing
          ? t("pdf_paper_not_found").replace("{key}", this._state.paperKey)
          : `${t("pdf_load_failed") || "Failed to load PDF"}: ${message}`
      );
      return;
    }

    if (version !== this._loadVersion) return;
    this._ctx = ctx;
    this._annotations = Array.isArray(ctx.annotations) ? ctx.annotations : [];
    const headerTitle = (this.leaf as unknown as { updateHeader?: () => void })
      .updateHeader;
    if (typeof headerTitle === "function") {
      headerTitle.call(this.leaf);
    }

    const resourceUrl = resolvePdfResourceUrl(this.app, ctx);
    if (!resourceUrl) {
      const recSt = await this.plugin
        .getClient()
        .reconstructStatus?.(this._state.paperKey)
        .catch(() => null);
      if (version !== this._loadVersion) return;
      if (recSt?.available) {
        this._reconstructStatus = recSt;
        this._hasPdfDoc = false;
        loading.remove();
        this._buildChrome();
        this._emitReaderStateToCompanion();
        void this._loadTocOutline();
        await this.setSurfaceMode("reconstruct");
        return;
      }
      loading.setText(
        t("pdf_not_available") || "Canonical PDF not available for this paper."
      );
      return;
    }

    try {
      const loaded = await pdfjsPromise;
      if (loaded && typeof loaded === "object" && "__loadError" in loaded) {
        throw (loaded as { __loadError: unknown }).__loadError;
      }
      const pdfjsLib = loaded as Awaited<ReturnType<typeof loadPdfJs>>;
      this._pdfJsLib = pdfjsLib;
      const task = pdfjsLib.getDocument(resourceUrl) as {
        destroy?: () => Promise<void> | void;
        promise: Promise<unknown>;
      };
      this._loadingTask = task;
      const loadedDoc = (await task.promise) as PdfDocumentLike;
      if (this._loadingTask === task) {
        this._loadingTask = null;
      }
      if (version !== this._loadVersion) {
        if (loadedDoc && typeof loadedDoc.destroy === "function") {
          try {
            void loadedDoc.destroy();
          } catch {
            // Ignore teardown noise on superseded load
          }
        }
        return;
      }
      this._doc = loadedDoc;
    } catch (err) {
      if (version !== this._loadVersion) return;
      loading.setText(
        `${t("pdf_render_failed") || "Unable to open PDF"}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return;
    }

    if (version !== this._loadVersion) return;
    loading.remove();
    this._buildChrome();
    await this._mountPages();
    this._liveTrans.setPaper(
      this._state.paperKey,
      this._resolveTransTargetLang(),
      this._ctx?.pdf_abs_path || undefined
    );
    this._liveTrans.attachContainers(
      this.contentEl,
      this._pageEls,
      this._sideBySidePaneEl,
      this._scrollEl
    );
    this._tx.st = null;
    this._tx.p = null;
    this._tx.re = false;
    this._stopTxPoll();
    renderTransConfirmBar(this._tx.bar, null, {}, () => {});
    const hasExplicitDeepLink =
      this._explicitOpenNav ||
      this._state.page !== undefined ||
      Boolean(this._state.annId) ||
      Boolean(this._state.targetId) ||
      Boolean(this._state.focusRects?.length) ||
      Boolean(this._state.focusLabel);
    const savedProgress = hasExplicitDeepLink
      ? null
      : getReadingProgress(this._state.paperKey);
    // Zero-cost <1ms status check on paper open (never auto-triggers translation)
    void this._txCheck(true);
    void this.plugin
      .getClient()
      .reconstructStatus?.(this._state.paperKey)
      ?.then((st) => {
        if (version !== this._loadVersion) return;
        this._reconstructStatus = st;
        if (!st?.available) return;
        if (savedProgress?.surfaceMode === "reconstruct") {
          void this.setSurfaceMode("reconstruct");
          return;
        }
        if (savedProgress?.surfaceMode) {
          return;
        }
        if (
          (st.preferred_source === "jats_xml" ||
            st.preferred_source === "clean_html") &&
          this._surfaceMode === "pdf"
        ) {
          void this.setSurfaceMode("reconstruct");
        }
      })
      .catch(() => {});
    this._altRevealCleanup?.();
    this._altRevealCleanup = this._liveTrans.attachAltKeyListeners(
      this._domWin()
    );
    this._emitReaderStateToCompanion();
    void this._loadTocOutline();
    this._tracePdfDeepLink("mount.ready", {
      totalPages: this._doc?.numPages || ctx.page_count || 1,
    });
    // One landing implementation for both fresh loads and reused leaves:
    // explicit deep-link (annotation page / explicit page) always wins over
    // saved reading progress; out-of-range pages clamp with a localized notice.
    if (hasExplicitDeepLink) {
      this._landDeepLinkTarget({
        rects: this._state.focusRects,
        label: this._state.focusLabel,
      });
    } else if (savedProgress) {
      const totalPages = this._doc?.numPages || ctx.page_count || 1;
      if (savedProgress.page > 1 && savedProgress.page <= totalPages) {
        this.scrollToPage(savedProgress.page);
      }
      if (
        savedProgress.surfaceMode === "translated" ||
        savedProgress.surfaceMode === "side_by_side"
      ) {
        void this.setLiveTransMode(savedProgress.surfaceMode).then(() => {
          this._syncChromeState();
        });
      }
    }
    this._explicitOpenNav = false;
    this._progressReadyForKey = this._state.paperKey;
    void this._upgradeUngroundedAnnotations(this._state.paperKey, version);
  }

  private _buildChrome(): void {
    const root = this.contentEl;
    const ctx = this._ctx!;
    const totalPages = this._doc?.numPages || ctx.page_count || 1;
    this._readingTheme = this._readPersistedReadingTheme();

    // Tier 1: Calm 40px Preview Toolbar
    const toolbar = root.createDiv({ cls: "pf-pdf-toolbar" });
    this._toolbarEl = toolbar;
    toolbar.addEventListener(
      "scroll",
      () => this._updateToolbarOverflowState(),
      { passive: true }
    );

    // Left: Sidebar toggle + Title + Conditional Provenance Warning
    const leftGroup = toolbar.createDiv({ cls: "pf-pdf-toolbar-left" });
    this._sideToggleBtn = createPfIconBtn(leftGroup, {
      icon: "panel-left",
      label: lbl("显示/隐藏侧栏", "Toggle Sidebar"),
      cls: "pf-pdf-icon-btn pf-pdf-hit-target",
      testid: "pdf-toggle-sidebar",
      active: this._sidebarOpen,
    });
    this._sideToggleBtn.addEventListener("click", () => {
      this._sidebarUserToggled = true;
      this._sidebarOpen = !this._sidebarOpen;
      const tabSwitched = this._sidebarOpen
        ? this._applyCompanionSidebarTabDefault(true)
        : false;
      this._syncChromeState();
      if (!this._sidebarOpen) {
        this._revokeThumbUrls();
      } else if (!tabSwitched && this._sidebarTab === "thumbs") {
        this._renderSidebarBody();
      }
      if (
        this._fitWidth &&
        !this.contentEl?.classList.contains("is-narrow") &&
        this._doc
      ) {
        requestAnimationFrame(() => {
          if (!this._fitWidth || !this._doc) return;
          const nextScale = this._recomputeFitWidthScale();
          if (Math.abs(nextScale - this._scale) >= 0.03) {
            this._setScaleAnchored(nextScale, undefined, undefined, false);
          }
        });
      }
    });

    const docTitle = leftGroup.createEl("span", {
      cls: "pf-pdf-doc-title",
      text: ctx.title || ctx.paper_id,
    });
    docTitle.title = ctx.title || ctx.paper_id;

    const hasChanged = this._annotations.some(
      (a) => a.provenance_status === "changed"
    );
    if (hasChanged) {
      const warn = leftGroup.createEl("span", {
        cls: "pf-pdf-prov-badge is-warn",
        attr: { "data-pf-testid": "pdf-prov-changed" },
      });
      const warnIcon = warn.createEl("span", { cls: "pf-pdf-inline-icon" });
      setPfIcon(warnIcon, "alert-triangle", 13);
      warn.createEl("span", {
        text: t("pdf_prov_changed") || "Source PDF modified",
      });
    }

    // Center: Contextual Mode Pill [原文 | 译文 | 并排 | 重构] + PDF / Reconstruct Controls
    const centerGroup = toolbar.createDiv({ cls: "pf-pdf-toolbar-center" });

    // Monochrome Segmented Mode Pill: [原文 | 译文 | 并排 | 重构]
    const modePill = centerGroup.createDiv({
      cls: "pf-pdf-mode-pill",
      attr: {
        role: "tablist",
        "data-pf-testid": "pdf-mode-pill",
        "aria-label": lbl("阅读模式", "Reading mode"),
      },
    });
    this._modePillBtns.clear();
    const modeItems: Array<{
      id: "original" | "translated" | "side_by_side" | "reconstruct";
      zh: string;
      en: string;
    }> = [
      { id: "original", zh: "原文", en: "Orig" },
      { id: "translated", zh: "译文", en: "Trans" },
      { id: "side_by_side", zh: "并排", en: "Split" },
      { id: "reconstruct", zh: "重构", en: "Reflow" },
    ];
    for (const m of modeItems) {
      const btn = modePill.createEl("button", {
        cls: "pf-pdf-mode-pill-btn",
        type: "button",
        text: lbl(m.zh, m.en),
        attr: {
          role: "tab",
          "data-pf-testid": `pdf-mode-${m.id}`,
          "data-mode": m.id,
        },
      });
      btn.addEventListener("click", () => {
        if (m.id === "reconstruct") {
          void this.setSurfaceMode("reconstruct");
        } else {
          void (async () => {
            if (this._surfaceMode !== "pdf") {
              await this.setSurfaceMode("pdf");
              if ((this._surfaceMode as "pdf" | "reconstruct") !== "pdf")
                return;
            }
            await this.setLiveTransMode(m.id);
            this._syncChromeState();
          })();
        }
      });
      this._modePillBtns.set(m.id, btn);
    }

    // Reconstruct Contextual Controls (shown only when `reconstruct` is active)
    const reconCtrls = centerGroup.createDiv({
      cls: "pf-pdf-reconstruct-controls pf-is-hidden",
      attr: { "data-pf-testid": "pdf-reconstruct-controls" },
    });
    this._reconstructControlsEl = reconCtrls;

    const reconLayoutSeg = reconCtrls.createDiv({
      cls: "pf-pdf-recon-seg",
      attr: {
        role: "tablist",
        "data-pf-testid": "pdf-reconstruct-layout-seg",
      },
    });
    this._reconstructLayoutBtns.clear();
    for (const [id, zh, en] of [
      ["zen", "Zen", "Zen"],
      ["journal", "双栏", "2-Col"],
    ] as const) {
      const b = reconLayoutSeg.createEl("button", {
        cls: "pf-pdf-recon-seg-btn",
        type: "button",
        text: lbl(zh, en),
        attr: {
          role: "tab",
          "data-pf-testid": `pdf-reconstruct-layout-${id}`,
        },
      });
      b.addEventListener("click", () => this.setReconstructLayout(id));
      this._reconstructLayoutBtns.set(id, b);
    }

    const reconLangSeg = reconCtrls.createDiv({
      cls: "pf-pdf-recon-seg",
      attr: {
        role: "tablist",
        "data-pf-testid": "pdf-reconstruct-lang-seg",
      },
    });
    this._reconstructLangBtns.clear();
    for (const [id, zh, en] of [
      ["zh", "中文", "ZH"],
      ["bilingual", "双语", "Bi"],
      ["en", "英文", "EN"],
    ] as const) {
      const b = reconLangSeg.createEl("button", {
        cls: "pf-pdf-recon-seg-btn",
        type: "button",
        text: lbl(zh, en),
        attr: {
          role: "tab",
          "data-pf-testid": `pdf-reconstruct-lang-${id}`,
        },
      });
      b.addEventListener("click", () => this.setReconstructLangMode(id));
      this._reconstructLangBtns.set(id, b);
    }

    const reconFontSeg = reconCtrls.createDiv({
      cls: "pf-pdf-recon-font-seg",
      attr: { "data-pf-testid": "pdf-reconstruct-font-seg" },
    });
    const fontDecBtn = reconFontSeg.createEl("button", {
      cls: "pf-pdf-recon-font-btn",
      type: "button",
      text: "A-",
      attr: {
        "data-pf-testid": "pdf-reconstruct-font-dec",
        "aria-label": lbl("减小字号", "Decrease font size"),
        title: lbl("减小字号", "Decrease font size"),
      },
    });
    this._reconstructFontLabelEl = reconFontSeg.createEl("span", {
      cls: "pf-pdf-recon-font-val pf-tnum",
      text: "100%",
    });
    const fontIncBtn = reconFontSeg.createEl("button", {
      cls: "pf-pdf-recon-font-btn",
      type: "button",
      text: "A+",
      attr: {
        "data-pf-testid": "pdf-reconstruct-font-inc",
        "aria-label": lbl("增大字号", "Increase font size"),
        title: lbl("增大字号", "Increase font size"),
      },
    });
    fontDecBtn.addEventListener("click", () => {
      const next = this._reconstructReader.adjustFontScale(-0.1);
      const nextText = `${Math.round(next * 100)}%`;
      if (
        this._reconstructFontLabelEl &&
        this._reconstructFontLabelEl.textContent !== nextText
      ) {
        this._reconstructFontLabelEl.textContent = nextText;
      }
    });
    fontIncBtn.addEventListener("click", () => {
      const next = this._reconstructReader.adjustFontScale(0.1);
      const nextText = `${Math.round(next * 100)}%`;
      if (
        this._reconstructFontLabelEl &&
        this._reconstructFontLabelEl.textContent !== nextText
      ) {
        this._reconstructFontLabelEl.textContent = nextText;
      }
    });

    const navCluster = centerGroup.createDiv({ cls: "pf-pdf-nav-cluster" });
    this._pdfNavClusterEl = navCluster;
    const prevBtn = createPfIconBtn(navCluster, {
      icon: "chevron-left",
      label: formatPdfShortcutLabel(
        "prev_page",
        lbl("上一页", "Previous page")
      ),
      cls: "pf-pdf-icon-btn pf-pdf-hit-target",
    });
    const pageInput = navCluster.createEl("input", {
      cls: "pf-pdf-page-input pf-tnum",
      type: "number",
      value: String(this._currentPage),
      attr: {
        "aria-label": lbl("当前页码", "Current page"),
        title: lbl("当前页码", "Current page"),
      },
    });
    pageInput.min = "1";
    pageInput.max = String(totalPages);
    this._pageInputEl = pageInput;
    this._syncPageInputValue(this._currentPage, true);
    navCluster.createEl("span", {
      cls: "pf-pdf-page-total pf-tnum",
      text: `/ ${totalPages}`,
    });
    const nextBtn = createPfIconBtn(navCluster, {
      icon: "chevron-right",
      label: formatPdfShortcutLabel("next_page", lbl("下一页", "Next page")),
      cls: "pf-pdf-icon-btn pf-pdf-hit-target",
    });

    const historyCluster = centerGroup.createDiv({
      cls: "pf-pdf-history-cluster pf-is-hidden",
    });
    this._pdfHistoryClusterEl = historyCluster;
    this._jumpBackBtn = historyCluster.createEl("button", {
      cls: "pf-pdf-icon-btn pf-pdf-history-btn pf-pdf-hit-target",
      type: "button",
      attr: {
        "data-pf-testid": "pdf-jump-back",
        "aria-label": formatPdfShortcutLabel(
          "jump_back",
          lbl("后退跳转", "Jump back")
        ),
        title: formatPdfShortcutLabel(
          "jump_back",
          lbl("后退跳转", "Jump back")
        ),
      },
    });
    setArrowIconSvg(this._jumpBackBtn, "left", 14);
    this._jumpForwardBtn = historyCluster.createEl("button", {
      cls: "pf-pdf-icon-btn pf-pdf-history-btn pf-pdf-hit-target",
      type: "button",
      attr: {
        "data-pf-testid": "pdf-jump-forward",
        "aria-label": formatPdfShortcutLabel(
          "jump_forward",
          lbl("前进跳转", "Jump forward")
        ),
        title: formatPdfShortcutLabel(
          "jump_forward",
          lbl("前进跳转", "Jump forward")
        ),
      },
    });
    setArrowIconSvg(this._jumpForwardBtn, "right", 14);
    this._jumpBackBtn.addEventListener("click", () => this._jumpBack());
    this._jumpForwardBtn.addEventListener("click", () => this._jumpForward());
    this._syncJumpHistoryButtons();

    prevBtn.addEventListener("click", () => {
      this.scrollToPage(Math.max(1, this._currentPage - 1));
    });
    nextBtn.addEventListener("click", () => {
      this.scrollToPage(Math.min(totalPages, this._currentPage + 1));
    });
    pageInput.addEventListener("change", () => {
      const target = Math.max(
        1,
        Math.min(totalPages, Number(pageInput.value) || 1)
      );
      this.scrollToPage(target);
    });
    pageInput.addEventListener("blur", () => {
      this._syncPageInputValue(this._currentPage, true);
    });

    const zoomCluster = centerGroup.createDiv({ cls: "pf-pdf-zoom-cluster" });
    this._pdfZoomClusterEl = zoomCluster;
    const zoomOut = createPfIconBtn(zoomCluster, {
      icon: "minus",
      label: formatPdfShortcutLabel("zoom_out", lbl("缩小", "Zoom out")),
      cls: "pf-pdf-icon-btn pf-pdf-hit-target",
    });
    const zoomResetTitle = formatPdfShortcutLabel(
      "zoom_reset",
      lbl("点击重置为 100%", "Click to reset to 100%")
    );
    this._zoomLabelEl = zoomCluster.createEl("button", {
      cls: "pf-pdf-zoom-label pf-tnum",
      type: "button",
      text: `${Math.round(this._scale * 100)}%`,
      attr: {
        "data-pf-testid": "pdf-zoom-reset",
        title: zoomResetTitle,
        "aria-label": zoomResetTitle,
      },
    });
    this._zoomLabelEl.addEventListener("click", () => {
      this._fitWidth = false;
      this._setScaleAnchored(1.0, undefined, undefined, false);
    });
    const zoomIn = createPfIconBtn(zoomCluster, {
      icon: "plus",
      label: formatPdfShortcutLabel("zoom_in", lbl("放大", "Zoom in")),
      cls: "pf-pdf-icon-btn pf-pdf-hit-target",
    });
    this._fitWidthBtn = createPfIconBtn(zoomCluster, {
      icon: "maximize-2",
      label: t("pdf_fit_width") || "Zoom to Fit",
      cls: "pf-pdf-icon-btn pf-pdf-hit-target",
      testid: "pdf-fit-width-btn",
      active: this._fitWidth,
    });

    zoomOut.addEventListener("click", () => {
      this._adjustZoom(-1);
    });
    zoomIn.addEventListener("click", () => {
      this._adjustZoom(1);
    });
    this._fitWidthBtn.addEventListener("click", () => {
      this._fitWidth = !this._fitWidth;
      if (this._fitWidth && this._scrollEl) {
        this._setScaleAnchored(
          this._recomputeFitWidthScale(),
          undefined,
          undefined,
          false
        );
      } else {
        this._syncChromeState();
      }
    });

    // Right: Reading Theme + Apple Preview Split Highlight + Markup + AI Layer + Note Split + Search
    const rightGroup = toolbar.createDiv({ cls: "pf-pdf-toolbar-right" });
    this._pdfRightPdfOnlyEls = [];

    // PDF Reading Theme Toggle (Paper / Sepia / Dark)
    this._themeToggleBtn = rightGroup.createEl("button", {
      cls: "pf-pdf-theme-toggle-btn pf-pdf-tb-p2 pf-pdf-hit-target",
      type: "button",
      attr: { "data-pf-testid": "pdf-theme-toggle" },
    });
    this._themeToggleBtn.addEventListener("click", () => {
      this._cycleReadingTheme();
    });
    this._applyReadingTheme();

    // Split Highlight Button
    const splitWrap = rightGroup.createDiv({ cls: "pf-pdf-split-highlight" });
    this._pdfRightPdfOnlyEls.push(splitWrap);
    this._splitMainBtn = splitWrap.createEl("button", {
      cls: "pf-pdf-split-main pf-pdf-hit-target",
      type: "button",
      attr: {
        "data-pf-testid": "pdf-highlight-tool",
        "aria-label": t("pdf_highlight_tool") || "Highlight",
        title: t("pdf_highlight_tool") || "Highlight",
      },
    });
    this._splitMainBtn.addEventListener("click", () => {
      void this._handleSplitHighlightClick();
    });

    const splitCaret = splitWrap.createEl("button", {
      cls: "pf-pdf-split-caret pf-pdf-hit-target",
      type: "button",
      attr: {
        "data-pf-testid": "pdf-highlight-menu-btn",
        "aria-label": lbl("高亮颜色与样式", "Highlight style menu"),
        title: lbl("高亮颜色与样式", "Highlight style menu"),
      },
    });
    setPfIcon(splitCaret, "chevron-down", 12);
    splitCaret.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this._toggleHighlightDropdown(splitWrap);
    });

    this._markupToggleBtn = createPfIconBtn(rightGroup, {
      icon: "pen-tool",
      label: t("pdf_markup_toggle") || "Show Markup Toolbar",
      cls: "pf-pdf-icon-btn pf-pdf-tb-p2 pf-pdf-hit-target",
      testid: "pdf-markup-toggle",
      active: this._markupOpen,
    });
    this._pdfRightPdfOnlyEls.push(this._markupToggleBtn);
    this._markupToggleBtn.addEventListener("click", () => {
      this._markupOpen = !this._markupOpen;
      if (!this._markupOpen) {
        this._activeTool = "select";
      }
      this._syncChromeState();
    });

    this._retransBtn = createPfIconBtn(rightGroup, {
      icon: "refresh-cw",
      label: lbl("强制重译本篇译文", "Force re-translate paper"),
      cls: "pf-pdf-icon-btn pf-pdf-retrans-btn pf-pdf-tb-secondary pf-pdf-hit-target pf-is-hidden",
      testid: "pdf-retranslate-btn",
    });
    this._pdfRightPdfOnlyEls.push(this._retransBtn);
    this._retransBtn.addEventListener("click", () => {
      this.requestRetranslate();
    });

    this._aiToggleBtn = createPfIconBtn(rightGroup, {
      icon: "sparkles",
      label: t("pdf_ai_layer_toggle") || "AI Guide",
      cls: "pf-pdf-icon-btn pf-pdf-ai-toggle-btn pf-pdf-tb-secondary pf-pdf-hit-target",
      testid: "pdf-toggle-ai-layer",
      active: this._showAgentLayer,
    });
    this._pdfRightPdfOnlyEls.push(this._aiToggleBtn);
    this._aiToggleBtn.addEventListener("click", () => {
      this._showAgentLayer = !this._showAgentLayer;
      this._syncChromeState();
      this._refreshOverlays();
      this._renderSidebarBody();
      if (this._showAgentLayer) {
        const aiCnt = this._annotations.filter(
          (a) => a.author === "agent"
        ).length;
        if (aiCnt === 0) {
          const isZh = getActiveLang() === "zh";
          pfNotify(
            this.plugin,
            isZh
              ? "已开启 AI 导读图层（当前文献暂无 AI 批注，运行 AI 精读后将自动叠加显示）"
              : "AI Guide layer enabled (no AI annotations on this paper yet)",
            4000
          );
        }
      }
    });

    this._marginToggleBtn = createPfIconBtn(rightGroup, {
      icon: "panel-right",
      label: t("pdf_margin_rail_toggle") || "Margin Notes",
      cls: "pf-pdf-icon-btn pf-pdf-tb-secondary pf-pdf-hit-target",
      testid: "pdf-toggle-margin-rail",
      active: this._showMarginRail,
    });
    this._pdfRightPdfOnlyEls.push(this._marginToggleBtn);
    this._marginToggleBtn.addEventListener("click", () => {
      this._showMarginRail = !this._showMarginRail;
      this._syncChromeState();
      this._refreshOverlays();
      if (this._showMarginRail) {
        const commentedCount = this._annotations.filter((a) =>
          Boolean(a.comment?.trim())
        ).length;
        if (commentedCount === 0) {
          const isZh = getActiveLang() === "zh";
          pfNotify(
            this.plugin,
            isZh
              ? "已开启页边批注栏（当前文献暂无批注，划词高亮并添加评论后将显示在页边）"
              : "Margin Notes enabled (no commented highlights yet — add a comment to any highlight to see it here)",
            4200
          );
        }
      }
    });

    this._focusModeBtn = createPfIconBtn(rightGroup, {
      icon: this._focusMode ? "x" : "maximize-2",
      label: this._focusMode
        ? lbl("退出专注阅读模式", "Exit focus reading mode")
        : lbl("专注阅读模式", "Focus reading mode"),
      cls: "pf-pdf-icon-btn pf-pdf-focus-toggle-btn pf-pdf-tb-secondary pf-pdf-hit-target",
      testid: "pdf-focus-mode-toggle",
      active: this._focusMode,
    });
    this._focusModeBtn.setAttribute("aria-pressed", String(this._focusMode));
    this._focusModeBtn.addEventListener("click", () => {
      this.toggleFocusMode();
    });
    this.contentEl?.classList.toggle("pf-pdf-focus-mode", this._focusMode);

    const splitNoteBtn = createPfIconBtn(rightGroup, {
      icon: "columns-2",
      label: t("pdf_open_note_split") || "Open Note Beside PDF",
      cls: "pf-pdf-icon-btn pf-pdf-tb-secondary pf-pdf-hit-target",
      testid: "pdf-open-note-btn",
    });
    splitNoteBtn.addEventListener("click", () => {
      void this._openNoteSideBySide();
    });

    // Search input with Prev/Next navigation, live match counter, and Esc/Clear
    const searchWrap = rightGroup.createDiv({ cls: "pf-pdf-search-wrap" });
    this._searchWrapEl = searchWrap;
    this._pdfRightPdfOnlyEls.push(searchWrap);
    const searchIcon = searchWrap.createEl("span", {
      cls: "pf-pdf-search-icon",
    });
    setPfIcon(searchIcon, "search", 13);
    const searchInput = searchWrap.createEl("input", {
      cls: "pf-pdf-search-input",
      type: "text",
      placeholder: t("pdf_search_placeholder") || "Search",
      attr: { "data-pf-testid": "pdf-search-input" },
    });
    this._searchInputEl = searchInput;
    this._searchCountEl = searchWrap.createEl("span", {
      cls: "pf-pdf-search-count pf-tnum",
      attr: { "data-pf-testid": "pdf-search-count" },
    });
    const searchNav = searchWrap.createDiv({ cls: "pf-pdf-search-nav" });
    this._searchPrevBtn = createPfIconBtn(searchNav, {
      icon: "chevron-left",
      label: lbl("上一处匹配 (Shift+Enter)", "Previous match (Shift+Enter)"),
      cls: "pf-pdf-search-nav-btn",
      testid: "pdf-search-prev",
      size: 12,
    });
    this._searchNextBtn = createPfIconBtn(searchNav, {
      icon: "chevron-right",
      label: lbl("下一处匹配 (Enter)", "Next match (Enter)"),
      cls: "pf-pdf-search-nav-btn",
      testid: "pdf-search-next",
      size: 12,
    });
    this._searchClearBtn = createPfIconBtn(searchNav, {
      icon: "x",
      label: lbl("清除搜索 (Esc)", "Clear search (Esc)"),
      cls: "pf-pdf-search-nav-btn pf-pdf-search-clear-btn",
      testid: "pdf-search-clear",
      size: 12,
    });
    this._searchPrevBtn.classList.add("pf-is-hidden");
    this._searchNextBtn.classList.add("pf-is-hidden");
    this._searchClearBtn.classList.add("pf-is-hidden");
    this._searchPrevBtn.addEventListener("click", () => {
      void this._runSearch(true, -1);
    });
    this._searchNextBtn.addEventListener("click", () => {
      void this._runSearch(true, 1);
    });
    this._searchClearBtn.addEventListener("click", () => {
      this._clearSearch(true);
    });
    searchInput.addEventListener("input", () => {
      this._searchQuery = searchInput.value.trim().toLowerCase();
      this._syncSearchControls();
      if (this._searchQuery || this._narrowSearchOpen) {
        this._getLayerStack()?.register(
          `${this._layerPrefix}:search`,
          () => {
            this._clearSearch(true);
          },
          { priority: LAYER_PRIORITY.inline, element: searchWrap }
        );
      } else {
        this._getLayerStack()?.unregister(`${this._layerPrefix}:search`);
      }
      if (this._searchDebounceTimer) clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = setTimeout(() => {
        this._searchDebounceTimer = null;
        void this._runSearch(false);
      }, 160);
    });
    searchInput.addEventListener("blur", (ev) => {
      if (
        this._narrowSearchOpen &&
        !this._searchQuery &&
        !searchInput.value.trim()
      ) {
        const nextFocus = ev.relatedTarget as Node | null;
        if (!nextFocus || !searchWrap.contains(nextFocus)) {
          this._setNarrowSearchOpen(false);
        }
      }
    });
    searchInput.addEventListener("keydown", (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Enter") {
        ev.preventDefault();
        if (this._searchDebounceTimer) {
          clearTimeout(this._searchDebounceTimer);
          this._searchDebounceTimer = null;
        }
        void this._runSearch(true, ev.shiftKey ? -1 : 1);
      } else if (ev.key === "Escape") {
        if (this._getLayerStack()?.topId() === `${this._layerPrefix}:search`) {
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        this._clearSearch(true);
      }
    });

    // Sticky-right Overflow "More" menu trigger as direct toolbar child outside rightGroup clipping
    this._toolbarMoreBtn = createPfIconBtn(toolbar, {
      icon: "more-horizontal",
      label: lbl("更多工具", "More tools"),
      cls: "pf-pdf-icon-btn pf-pdf-toolbar-more-btn pf-pdf-toolbar-more pf-pdf-hit-target pf-is-hidden",
      testid: "pdf-toolbar-more-btn",
    });
    this._toolbarMoreBtn.setAttribute("aria-haspopup", "menu");
    this._toolbarMoreBtn.setAttribute("aria-expanded", "false");
    this._toolbarMoreBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (this._toolbarMoreBtn) {
        this._toggleOverflowMenu(this._toolbarMoreBtn);
      }
    });

    // 2px hairline reading progress bar directly below the primary toolbar
    const progressTrack = root.createDiv({
      cls: "pf-pdf-progress-track",
      attr: { "data-pf-testid": "pdf-progress-track" },
    });
    this._progressFillEl = progressTrack.createDiv({
      cls: "pf-pdf-progress-fill",
      attr: {
        "data-pf-testid": "pdf-progress-fill",
        role: "progressbar",
        "aria-valuemin": "0",
        "aria-valuemax": "100",
      },
    });
    this._updateReadingProgress();

    // Non-blocking Scheme A translation confirmation / live progress bar
    this._tx.bar = root.createDiv({
      cls: "pf-trans-confirm-bar pf-is-hidden",
      attr: { "data-pf-testid": "pdf-trans-confirm-bar" },
    });
    if (this._txBarEscHandler) {
      root.removeEventListener("keydown", this._txBarEscHandler);
    }
    this._txBarEscHandler = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (
        ev.key === "Escape" &&
        this._tx.bar &&
        !this._tx.bar.classList.contains("pf-is-hidden")
      ) {
        if (this._getLayerStack()?.hasOpen()) return;
        ev.stopPropagation();
        this._txHide();
      }
    };
    root.addEventListener("keydown", this._txBarEscHandler);
    this.contentEl?.classList.toggle("pf-pdf-focus-mode", this._focusMode);
    this._syncFocusModeButton();
    this._updateToolbarOverflowState();

    // Tier 2: Collapsible 36px Apple Preview Markup Bar
    this._markupBarEl = root.createDiv({ cls: "pf-pdf-markup-bar" });
    this._buildMarkupBar(this._markupBarEl);

    // Body: Left Collapsible Sidebar + Central Page Viewport
    const body = root.createDiv({ cls: "pf-pdf-body" });

    this._sidebarEl = body.createDiv({ cls: "pf-pdf-sidebar" });
    const tabHeader = this._sidebarEl.createDiv({ cls: "pf-pdf-sidebar-tabs" });
    const seg = tabHeader.createDiv({ cls: "pf-segmented" });
    const tabs: Array<{ id: SidebarTab; icon: PfIconName; label: string }> = [
      {
        id: "thumbs",
        icon: "layers",
        label: t("pdf_sidebar_thumbs") || "Thumbnails",
      },
      {
        id: "toc",
        icon: "list",
        label: t("pdf_sidebar_toc") || "TOC",
      },
      {
        id: "figures",
        icon: "layout-grid",
        label: lbl("图表", "Figures"),
      },
      {
        id: "annotations",
        icon: "highlighter",
        label: t("pdf_sidebar_annotations") || "Annotations",
      },
    ];
    for (const tab of tabs) {
      const btn = seg.createEl("button", {
        cls: `pf-segmented-btn${this._sidebarTab === tab.id ? " is-active" : ""}`,
        type: "button",
        attr: {
          "data-pf-testid": `pdf-tab-${tab.id}`,
          title: tab.label,
          "aria-label": tab.label,
        },
      });
      const ic = btn.createEl("span", { cls: "pf-pdf-tab-icon" });
      setPfIcon(ic, tab.icon, 13);
      btn.createEl("span", { cls: "pf-pdf-tab-label", text: tab.label });
      btn.addEventListener("click", () => {
        this._sidebarTabUserPicked = true;
        this._setSidebarTabActive(tab.id, true);
      });
    }

    this._sidebarContentEl = this._sidebarEl.createDiv({
      cls: "pf-pdf-sidebar-content",
    });

    this._scrollEl = body.createDiv({ cls: "pf-pdf-scroll" });
    this._sbsDividerEl = body.createDiv({
      cls: "pf-split-divider pf-is-hidden",
      attr: {
        role: "separator",
        "aria-orientation": "vertical",
        "aria-valuemin": "30",
        "aria-valuemax": "70",
        "aria-valuenow": String(this._sbsSplitPct),
        "aria-label": lbl(
          "调整原文与译文分栏宽度",
          "Resize original and translated panes"
        ),
        tabindex: "0",
        "data-pf-testid": "pdf-sbs-split-divider",
      },
    });
    this._bindSbsDivider(this._sbsDividerEl, body);
    this._sideBySidePaneEl = body.createDiv({
      cls: "pf-trans-side-by-side-pane pf-is-hidden",
      attr: { "data-pf-testid": "pdf-trans-sbs-pane" },
    });
    this._reconstructHostEl = body.createDiv({
      cls: "pf-reconstruct-surface pf-is-hidden",
      attr: { "data-pf-testid": "pdf-reconstruct-surface" },
    });
    if (this._wheelContentHandler && this.contentEl) {
      this.contentEl.removeEventListener("wheel", this._wheelContentHandler, {
        capture: true,
      });
    }
    this._wheelContentHandler = (ev: WheelEvent) => {
      if (this._surfaceMode !== "pdf" || this._lightboxEl) return;
      const target = ev.target as Node | null;
      if (!target) return;
      const inLeft =
        Boolean(this._scrollEl) &&
        !this._scrollEl!.classList.contains("pf-is-hidden") &&
        (this._scrollEl!.contains(target) || target === this._scrollEl);
      const inRight =
        Boolean(this._sideBySidePaneEl) &&
        !this._sideBySidePaneEl!.classList.contains("pf-is-hidden") &&
        (this._sideBySidePaneEl!.contains(target) ||
          target === this._sideBySidePaneEl);
      const inPdfSurface = inLeft || inRight;
      if (!inPdfSurface) return;

      const targetEl =
        target instanceof Element ? target : target.parentElement;
      if (
        targetEl?.closest(
          ".pf-pdf-popover, .pf-pdf-overflow-menu, .pf-pdf-highlight-dropdown, .pf-pdf-visual-lightbox, .pf-reconstruct-lightbox"
        )
      ) {
        return;
      }

      if (ev.shiftKey && !ev.ctrlKey && !ev.metaKey && this._scrollEl) {
        const activeScroller = inRight
          ? ((this._sideBySidePaneEl?.querySelector(
              ".pf-trans-sbs-scroll"
            ) as HTMLElement | null) ?? this._scrollEl)
          : this._scrollEl;
        if (
          activeScroller.scrollWidth > activeScroller.clientWidth &&
          ev.deltaX === 0 &&
          Number.isFinite(ev.deltaY) &&
          ev.deltaY !== 0
        ) {
          ev.preventDefault();
          let dy = ev.deltaY;
          if (ev.deltaMode === 1) dy *= 16;
          else if (ev.deltaMode === 2) dy *= 100;
          activeScroller.scrollLeft = Math.max(
            0,
            activeScroller.scrollLeft + dy
          );
        }
        return;
      }

      if (!ev.ctrlKey && !ev.metaKey) {
        this._lastPlainScrollTs = performance.now();
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      if (!Number.isFinite(ev.deltaY) || ev.deltaY === 0) return;

      // Normalize wheel delta into CSS pixels (matching Mozilla PDF.js normalizeWheelEventDelta)
      let dy = ev.deltaY;
      if (ev.deltaMode === 1) {
        dy *= 32; // DOM_DELTA_LINE (3 lines/notch ≈ 96px)
      } else if (ev.deltaMode === 2) {
        dy *= 120; // DOM_DELTA_PAGE
      }
      const clamped = Math.max(-120, Math.min(120, dy));

      // Distinguish trackpad pinch (synthetic ctrlKey without physical Ctrl/Meta key held,
      // small pixel deltas) from physical Ctrl+Wheel (discrete or Windows smooth mouse wheel).
      const isTrackpadPinch =
        ev.deltaMode === 0 &&
        !this._isCtrlKeyDown &&
        !this._isMetaKeyDown &&
        Math.abs(dy) <= 24;

      // PDF.js #7022 momentum guard: if the user was plain-scrolling moments ago and
      // just pressed Ctrl, ignore residual scroll inertia for 150ms so the page doesn't fly.
      if (
        !isTrackpadPinch &&
        (this._isCtrlKeyDown || this._isMetaKeyDown) &&
        performance.now() - this._lastPlainScrollTs < 150
      ) {
        return;
      }

      // Continuous, event-split-invariant log scaling:
      // - Physical Ctrl+Wheel: exp(100 / 1200) ≈ 1.087x per 100px (1.105x per 120px notch)
      //   whether delivered as 1×100px discrete notch OR 5×20px Windows smooth-wheel sub-ticks.
      // - Trackpad pinch: exp(-clamped / 225) for smooth proportional two-finger tracking.
      const factor = isTrackpadPinch
        ? Math.exp(-clamped / 225)
        : Math.exp(-clamped / 1200);
      if (this._fitWidth || this._columnZoomActive) {
        this._fitWidth = false;
        this._columnZoomActive = false;
        this._fitWidthBtn?.toggleClass("is-active", false);
      }
      // When zooming over the right translated pane, mirror cursor coordinates
      // onto the equivalent viewport fraction of the left pane so both panes
      // scale around the exact same reading point in lockstep.
      let anchorX = ev.clientX;
      let anchorY = ev.clientY;
      if (inRight && this._scrollEl && this._sideBySidePaneEl) {
        const lr = this._scrollEl.getBoundingClientRect();
        const rr = this._sideBySidePaneEl.getBoundingClientRect();
        if (lr.width > 0 && lr.height > 0 && rr.width > 0 && rr.height > 0) {
          const rx = Math.max(
            0,
            Math.min(1, (ev.clientX - rr.left) / rr.width)
          );
          const ry = Math.max(
            0,
            Math.min(1, (ev.clientY - rr.top) / rr.height)
          );
          anchorX = lr.left + rx * lr.width;
          anchorY = lr.top + ry * lr.height;
        }
      }
      this._setScaleAnchored(this._scale * factor, anchorX, anchorY, true);
    };
    this.contentEl.addEventListener("wheel", this._wheelContentHandler, {
      passive: false,
      capture: true,
    });
    this._scrollEl.addEventListener("pointerdown", () => {
      if (
        this._sidebarOpen &&
        this.contentEl?.classList.contains("is-narrow")
      ) {
        this._sidebarOpen = false;
        this._syncChromeState();
        this._revokeThumbUrls();
      }
    });
    this._bindHandPan();
    const initialWidth = this.contentEl?.clientWidth || 0;
    this._unifiedCompanionActive = this._isCompanionSidebarVisible();
    this.contentEl?.toggleClass(
      "is-unified-companion",
      this._unifiedCompanionActive
    );
    if (this._unifiedCompanionActive) {
      this._applyCompanionSidebarTabDefault(false);
    }
    if (
      !this._sidebarUserToggled &&
      (this._unifiedCompanionActive ||
        (initialWidth > 0 && initialWidth <= 640))
    ) {
      this._sidebarOpen = false;
    }
    this._syncChromeState();
    this._renderSidebarBody();
  }

  private _captureZoomAnchor(
    anchorClientX?: number,
    anchorClientY?: number
  ): {
    pageEl: HTMLElement;
    pageNumber: number;
    relX: number;
    relY: number;
    relViewportX: number;
    relViewportY: number;
    cx: number;
    cy: number;
    prevRatio: number;
    scrollLeft0: number;
    scrollTop0: number;
    stageOriginX?: number;
    stageOriginY?: number;
  } | null {
    const scrollEl = this._scrollEl;
    if (!scrollEl || this._pageEls.size === 0) return null;
    const scrollLeft0 = scrollEl.scrollLeft;
    const scrollTop0 = scrollEl.scrollTop;
    const prevRatio =
      scrollEl.scrollHeight > 0 ? scrollTop0 / scrollEl.scrollHeight : 0;
    const scrollRect = scrollEl.getBoundingClientRect();
    let anchorPageEl: HTMLElement | null = null;
    let anchorPageNumber = this._currentPage || 1;
    let relX = 0.5;
    let relY = 0;
    let relViewportX = 0.5;
    let relViewportY = 0.5;
    let cx = 0;
    let cy = 0;
    let stageOriginX: number | undefined;
    let stageOriginY: number | undefined;

    if (scrollRect.width > 0 && scrollRect.height > 0) {
      cx =
        typeof anchorClientX === "number" && Number.isFinite(anchorClientX)
          ? Math.max(scrollRect.left, Math.min(scrollRect.right, anchorClientX))
          : scrollRect.left + scrollRect.width / 2;
      cy =
        typeof anchorClientY === "number" && Number.isFinite(anchorClientY)
          ? Math.max(scrollRect.top, Math.min(scrollRect.bottom, anchorClientY))
          : scrollRect.top + scrollRect.height / 2;
      relViewportX = Math.max(
        0,
        Math.min(1, (cx - scrollRect.left) / scrollRect.width)
      );
      relViewportY = Math.max(
        0,
        Math.min(1, (cy - scrollRect.top) / scrollRect.height)
      );
      if (this._pagesStageEl) {
        const sr = this._pagesStageEl.getBoundingClientRect();
        if (sr.width > 0 && sr.height > 0) {
          stageOriginX = Math.max(0, Math.min(sr.width, cx - sr.left));
          stageOriginY = Math.max(0, Math.min(sr.height, cy - sr.top));
        }
      }

      let bestDist = Infinity;
      for (const [pageNumber, pageEl] of this._pageEls.entries()) {
        const pr = pageEl.getBoundingClientRect();
        if (pr.width <= 0 || pr.height <= 0) continue;
        if (cy >= pr.top && cy <= pr.bottom) {
          anchorPageEl = pageEl;
          anchorPageNumber = pageNumber;
          break;
        }
        const dist = cy < pr.top ? pr.top - cy : cy - pr.bottom;
        if (dist < bestDist) {
          bestDist = dist;
          anchorPageEl = pageEl;
          anchorPageNumber = pageNumber;
        }
      }
      if (anchorPageEl) {
        const pr = anchorPageEl.getBoundingClientRect();
        if (pr.width > 0 && pr.height > 0) {
          relX = Math.max(-0.5, Math.min(1.5, (cx - pr.left) / pr.width));
          relY = Math.max(-0.5, Math.min(1.5, (cy - pr.top) / pr.height));
          return {
            pageEl: anchorPageEl,
            pageNumber: anchorPageNumber,
            relX,
            relY,
            relViewportX,
            relViewportY,
            cx,
            cy,
            prevRatio,
            scrollLeft0,
            scrollTop0,
            stageOriginX,
            stageOriginY,
          };
        }
      }
    }
    const fallbackPage = this._pageEls.get(this._currentPage) ?? null;
    if (!fallbackPage) return null;
    return {
      pageEl: fallbackPage,
      pageNumber: this._currentPage || 1,
      relX: 0.5,
      relY: 0,
      relViewportX,
      relViewportY,
      cx: 0,
      cy: 0,
      prevRatio,
      scrollLeft0,
      scrollTop0,
      stageOriginX,
      stageOriginY,
    };
  }

  private _flushZoomPreviewFrame(): void {
    const stage = this._pagesStageEl;
    if (!stage || !this._zoomBurstAnchor) return;
    if (this._zoomLabelEl) {
      this._zoomLabelEl.setText(`${Math.round(this._scale * 100)}%`);
    }
    const ratio =
      this._committedScale > 0 ? this._scale / this._committedScale : 1;
    const anchor = this._zoomBurstAnchor;
    let dx = 0;
    let dy = 0;
    stage.style.transform = `scale(${ratio.toFixed(4)})`;
    // Pure O(1) scalar edge-clamp compensation ONLY when zooming out near bottom/right edge
    // — ZERO getBoundingClientRect() forced Blink layout flushes during wheel gestures!
    const scrollEl = this._scrollEl;
    if (
      ratio < 1 &&
      scrollEl &&
      (anchor.scrollTop0 > 0 || anchor.scrollLeft0 > 0)
    ) {
      dx = scrollEl.scrollLeft - anchor.scrollLeft0;
      dy = scrollEl.scrollTop - anchor.scrollTop0;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        stage.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${ratio.toFixed(4)})`;
      }
    }
    if (this._liveTrans.getMode() === "side_by_side") {
      this._liveTrans.previewSbsScale(ratio, {
        pageNumber: anchor.pageNumber,
        pageRelX: anchor.relX,
        pageRelY: anchor.relY,
        relViewportX: anchor.relViewportX,
        relViewportY: anchor.relViewportY,
      });
    }
  }

  private _applyPageBoxScale(
    pageEl: HTMLElement,
    pageNumber: number,
    isTranslated: boolean
  ): void {
    const base = this._pageBaseSizes.get(pageNumber) ?? {
      width: this._firstPageBaseWidth,
      height: this._firstPageBaseHeight,
    };
    const targetW = `${Math.max(150, Math.round(base.width * this._scale))}px`;
    const targetH = `${Math.max(200, Math.round(base.height * this._scale))}px`;
    if (pageEl.style.width !== targetW) {
      pageEl.style.width = targetW;
    }
    if (pageEl.style.height !== targetH) {
      pageEl.style.height = targetH;
    }
    if (pageEl.childElementCount === 0) return;
    if (isTranslated) {
      const transCanvas = pageEl.querySelector(
        ".pf-trans-pdf-canvas"
      ) as HTMLCanvasElement | null;
      if (transCanvas) {
        transCanvas.style.removeProperty("width");
        transCanvas.style.removeProperty("height");
      }
    }
    const oldCanvas = pageEl.querySelector(
      ".pf-pdf-canvas"
    ) as HTMLCanvasElement | null;
    if (oldCanvas) {
      if (oldCanvas.style.width !== targetW) {
        oldCanvas.style.width = targetW;
      }
      if (oldCanvas.style.height !== targetH) {
        oldCanvas.style.height = targetH;
      }
    }
  }

  private _flushPendingOffscreenScale(): void {
    if (!this._pendingOffscreenScale || !this._scrollEl) return;
    this._pendingOffscreenScale = false;
    const anchor = this._activeZoomAnchor;
    const isTranslated = this._liveTrans.getMode() === "translated";
    const beforePr =
      anchor && anchor.cx > 0 && anchor.cy > 0
        ? anchor.pageEl.getBoundingClientRect()
        : null;
    for (const [p, pageEl] of this._pageEls.entries()) {
      this._applyPageBoxScale(pageEl, p, isTranslated);
    }
    if (
      anchor &&
      anchor.cx > 0 &&
      anchor.cy > 0 &&
      beforePr &&
      beforePr.width > 0 &&
      beforePr.height > 0
    ) {
      const afterPr = anchor.pageEl.getBoundingClientRect();
      if (afterPr.width > 0 && afterPr.height > 0) {
        const deltaX = afterPr.left + anchor.relX * afterPr.width - anchor.cx;
        const deltaY = afterPr.top + anchor.relY * afterPr.height - anchor.cy;
        if (Math.abs(deltaX) > 0.5) {
          this._scrollEl.scrollLeft = Math.max(
            0,
            this._scrollEl.scrollLeft + deltaX
          );
        }
        if (Math.abs(deltaY) > 0.5) {
          this._scrollEl.scrollTop = Math.max(
            0,
            this._scrollEl.scrollTop + deltaY
          );
        }
      }
    }
    this._lastScrollTop = this._scrollEl.scrollTop;
    this._lastScrollTs = performance.now();
  }

  private _commitScaleAnchored(opts?: { skipRerender?: boolean }): void {
    if (this._zoomRafId !== null) {
      this._domWin().cancelAnimationFrame?.(this._zoomRafId);
      this._zoomRafId = null;
    }
    const scrollEl = this._scrollEl;
    const anchor = this._zoomBurstAnchor;
    this._zoomBurstAnchor = null;
    this._committedScale = this._scale;
    if (this._zoomLabelEl) {
      this._zoomLabelEl.setText(`${Math.round(this._scale * 100)}%`);
    }

    if (this._pagesStageEl) {
      this._pagesStageEl.classList.remove("is-zoom-burst");
      this._pagesStageEl.style.removeProperty("transform");
      this._pagesStageEl.style.removeProperty("transform-origin");
    }
    const isSbs = this._liveTrans.getMode() === "side_by_side";
    const isTranslated = this._liveTrans.getMode() === "translated";
    if (isSbs) {
      this._liveTrans.setZoomSyncLocked(true);
    }

    try {
      if (scrollEl && this._pageEls.size > 0) {
        const deferOffscreen =
          Boolean(opts?.skipRerender) && this._pageEls.size > 20;
        if (deferOffscreen) {
          this._activeZoomAnchor = anchor;
          this._pendingOffscreenScale = true;
          const centerPage = anchor?.pageNumber ?? (this._currentPage || 1);
          const targets = new Set<number>(this._renderedPages);
          for (
            let p = Math.max(1, centerPage - 3);
            p <= Math.min(this._pageEls.size, centerPage + 3);
            p++
          ) {
            targets.add(p);
          }
          for (const p of targets) {
            const pageEl = this._pageEls.get(p);
            if (pageEl) this._applyPageBoxScale(pageEl, p, isTranslated);
          }
        } else {
          this._pendingOffscreenScale = false;
          this._activeZoomAnchor = null;
          for (const [p, pageEl] of this._pageEls.entries()) {
            this._applyPageBoxScale(pageEl, p, isTranslated);
          }
        }

        if (anchor && anchor.cx > 0 && anchor.cy > 0) {
          const newPr = anchor.pageEl.getBoundingClientRect();
          if (newPr.width > 0 && newPr.height > 0) {
            const deltaX = newPr.left + anchor.relX * newPr.width - anchor.cx;
            const deltaY = newPr.top + anchor.relY * newPr.height - anchor.cy;
            if (Math.abs(deltaX) > 0.5) {
              scrollEl.scrollLeft = Math.max(0, scrollEl.scrollLeft + deltaX);
            }
            if (Math.abs(deltaY) > 0.5) {
              scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + deltaY);
            }
          }
        } else if (
          !deferOffscreen &&
          anchor &&
          anchor.prevRatio > 0 &&
          scrollEl.scrollHeight > 0
        ) {
          scrollEl.scrollTop = Math.round(
            anchor.prevRatio * scrollEl.scrollHeight
          );
        }

        this._suppressScrollUntilTs = performance.now() + 60;
        this._lastScrollTop = scrollEl.scrollTop;
        this._lastScrollTs = performance.now();
      }

      if (isSbs) {
        this._liveTrans.previewSbsScale(1);
        this._liveTrans.syncSbsLayoutAndScroll();
      }
      if (!opts?.skipRerender) {
        this._commitZoomCrispRerender();
      }
    } finally {
      if (isSbs) {
        this._liveTrans.setZoomSyncLocked(false);
      }
    }
  }

  private _setScaleAnchored(
    targetScale: number,
    anchorClientX?: number,
    anchorClientY?: number,
    debounced = true
  ): void {
    if (!Number.isFinite(targetScale) || targetScale <= 0) return;
    const nextScale = Math.max(
      PaperForgePdfView.MIN_SCALE,
      Math.min(
        PaperForgePdfView.MAX_SCALE,
        Math.round(targetScale * 1000) / 1000
      )
    );
    if (
      debounced &&
      Math.abs(nextScale - this._scale) < 0.0005 &&
      !this._zoomBurstAnchor
    ) {
      return;
    }
    this._scale = nextScale;
    this._dismissSelectionBar();

    // PDF.js-style synchronous page-box scaling + exact cursor anchoring:
    // eliminates CSS transform-vs-layout mismatch and single-frame commit jumps
    // (previously caused 300px+ jumps when zooming past 200% on variable-height pages).
    if (debounced) {
      this._cancelAllRenderTasks();
      this._liveTrans.cancelActiveRenders();
      this._clearHiResTile();
      if (this._neighborPreloadTimer) {
        clearTimeout(this._neighborPreloadTimer);
        this._neighborPreloadTimer = null;
      }
    }
    const nowMs = performance.now();
    const cachedWheel = this._activeWheelAnchor;
    if (
      debounced &&
      cachedWheel &&
      nowMs - cachedWheel.ts < 180 &&
      this._pageEls.get(cachedWheel.anchor.pageNumber) ===
        cachedWheel.anchor.pageEl &&
      (anchorClientX === undefined ||
        Math.abs(anchorClientX - cachedWheel.anchor.cx) <= 24) &&
      (anchorClientY === undefined ||
        Math.abs(anchorClientY - cachedWheel.anchor.cy) <= 24)
    ) {
      cachedWheel.ts = nowMs;
      this._zoomBurstAnchor = cachedWheel.anchor;
    } else {
      const captured = this._captureZoomAnchor(anchorClientX, anchorClientY);
      this._zoomBurstAnchor = captured;
      this._activeWheelAnchor =
        debounced && captured ? { anchor: captured, ts: nowMs } : null;
    }
    this._commitScaleAnchored({ skipRerender: debounced });

    if (debounced) {
      if (this._zoomDebounceTimer) {
        clearTimeout(this._zoomDebounceTimer);
      }
      this._zoomDebounceTimer = setTimeout(() => {
        this._zoomDebounceTimer = null;
        this._commitZoomCrispRerender();
      }, PaperForgePdfView.ZOOM_DEBOUNCE_MS);
    } else if (this._zoomDebounceTimer) {
      clearTimeout(this._zoomDebounceTimer);
      this._zoomDebounceTimer = null;
    }
  }

  private _buildMarkupBar(bar: HTMLElement): void {
    bar.empty();
    const toolsGroup = bar.createDiv({ cls: "pf-pdf-markup-tools" });

    const registerToolBtn = (
      id: string,
      icon: PfIconName,
      label: string,
      testid: string,
      onClick: () => void,
      parent: HTMLElement = toolsGroup
    ) => {
      const btn = createPfIconBtn(parent, {
        icon,
        label,
        cls: "pf-pdf-icon-btn",
        testid,
      });
      this._toolBtns.set(id, btn);
      btn.addEventListener("click", onClick);
      return btn;
    };

    registerToolBtn(
      "select",
      "text-cursor",
      lbl("文本选择", "Text Selection"),
      "pdf-tool-select",
      () => this._setTool("select")
    );
    registerToolBtn(
      "area",
      "box-select",
      t("pdf_area_mode") || "Rectangular Selection",
      "pdf-area-mode-btn",
      () => this._setTool(this._activeTool === "area" ? "select" : "area")
    );
    registerToolBtn(
      "ink",
      "pencil",
      lbl("自由画笔", "Sketch / Ink"),
      "pdf-tool-ink",
      () => this._setTool(this._activeTool === "ink" ? "select" : "ink")
    );

    const shapeCluster = toolsGroup.createDiv({ cls: "pf-pdf-shape-cluster" });

    const shapes: Array<{
      subtype: ShapeSubtype;
      icon: PfIconName;
      zh: string;
      en: string;
    }> = [
      { subtype: "rect", icon: "square", zh: "矩形", en: "Rectangle" },
      { subtype: "ellipse", icon: "circle", zh: "椭圆", en: "Ellipse" },
      { subtype: "arrow", icon: "arrow-up-right", zh: "箭头", en: "Arrow" },
      { subtype: "line", icon: "minus", zh: "直线", en: "Line" },
    ];
    for (const sh of shapes) {
      registerToolBtn(
        `shape:${sh.subtype}`,
        sh.icon,
        lbl(sh.zh, sh.en),
        `pdf-tool-shape-${sh.subtype}`,
        () => {
          if (
            this._activeTool === "shape" &&
            this._shapeSubtype === sh.subtype
          ) {
            this._setTool("select");
          } else {
            this._shapeSubtype = sh.subtype;
            this._setTool("shape");
          }
        },
        shapeCluster
      );
    }

    toolsGroup.createDiv({ cls: "pf-pdf-bar-sep" });

    registerToolBtn(
      "textbox",
      "type",
      lbl("文本框", "Text Box"),
      "pdf-tool-textbox",
      () => this._setTool(this._activeTool === "textbox" ? "select" : "textbox")
    );
    registerToolBtn(
      "note",
      "sticky-note",
      lbl("便签", "Sticky Note"),
      "pdf-tool-note",
      () => this._setTool(this._activeTool === "note" ? "select" : "note")
    );

    const styleGroup = bar.createDiv({
      cls: "pf-pdf-markup-styles",
      attr: { "data-pf-markup-group": "styles" },
    });
    const swatchGroup = styleGroup.createDiv({
      cls: "pf-pdf-swatch-group",
      attr: { "data-pf-markup-group": "color" },
    });
    for (const sw of MARKUP_STROKE_SWATCHES) {
      const btn = swatchGroup.createEl("button", {
        cls: `pf-pdf-mini-swatch${
          this._markupColor === sw.id ? " is-selected" : ""
        }`,
        type: "button",
        attr: {
          "aria-label": lbl(sw.zh, sw.en),
          title: lbl(sw.zh, sw.en),
        },
      });
      btn.style.background = sw.hex;
      btn.addEventListener("click", () => {
        this._markupColor = sw.id;
        this._markupStrokeHex = sw.hex;
        swatchGroup
          .querySelectorAll(".pf-pdf-mini-swatch")
          .forEach((el) => el.classList.remove("is-selected"));
        btn.addClass("is-selected");
      });
    }

    const fillWrap = styleGroup.createDiv({
      cls: "pf-pdf-fill-group",
      attr: { "data-pf-markup-group": "fill" },
    });
    fillWrap.createDiv({ cls: "pf-pdf-bar-sep" });
    const fillBtn = fillWrap.createEl("button", {
      cls: `pf-btn pf-btn-ghost pf-pdf-pill-ctrl${
        !this._markupFillTransparent ? " is-active" : ""
      }`,
      type: "button",
      text: lbl("填充", "Fill"),
    });
    fillBtn.addEventListener("click", () => {
      this._markupFillTransparent = !this._markupFillTransparent;
      fillBtn.toggleClass("is-active", !this._markupFillTransparent);
    });

    const widthWrap = styleGroup.createDiv({
      cls: "pf-pdf-width-group pf-pdf-stroke-group",
      attr: { "data-pf-markup-group": "stroke" },
    });
    for (const w of STROKE_WIDTHS) {
      const wb = widthWrap.createEl("button", {
        cls: `pf-pdf-pill-ctrl pf-pdf-stroke-btn${
          this._markupStrokeWidth === w ? " is-active" : ""
        }`,
        type: "button",
        attr: {
          "aria-label": `${w}pt`,
          title: `${w}pt`,
        },
      });
      const bar = wb.createEl("span", { cls: "pf-stroke-bar" });
      bar.style.height = `${w === 1.5 ? 1.5 : w === 2.5 ? 2.5 : 4}px`;
      wb.addEventListener("click", () => {
        this._markupStrokeWidth = w;
        widthWrap
          .querySelectorAll(".pf-pdf-pill-ctrl")
          .forEach((el) => el.classList.remove("is-active"));
        wb.addClass("is-active");
      });
    }

    const fontWrap = styleGroup.createDiv({
      cls: "pf-pdf-width-group pf-pdf-font-group",
      attr: { "data-pf-markup-group": "font" },
    });
    fontWrap.createEl("span", { cls: "pf-pdf-font-prefix", text: "Aa" });
    for (const fs of TEXTBOX_FONT_SIZES) {
      const fb = fontWrap.createEl("button", {
        cls: `pf-pdf-pill-ctrl pf-tnum${
          this._markupFontSize === fs ? " is-active" : ""
        }`,
        type: "button",
        text: String(fs),
        attr: {
          "aria-label": `${fs}px`,
          title: `${fs}px`,
        },
      });
      fb.addEventListener("click", () => {
        this._markupFontSize = fs;
        fontWrap
          .querySelectorAll(".pf-pdf-pill-ctrl")
          .forEach((el) => el.classList.remove("is-active"));
        fb.addClass("is-active");
      });
    }
  }

  private _updateReadingProgress(): void {
    if (!this._progressFillEl) return;
    const total = Math.max(
      1,
      this._doc?.numPages || this._ctx?.page_count || 1
    );
    const pct = Math.max(0, Math.min(100, (this._currentPage / total) * 100));
    this._progressFillEl.style.width = `${pct.toFixed(2)}%`;
    this._progressFillEl.setAttribute("aria-valuenow", String(Math.round(pct)));
    this._emitReaderStateToCompanion();
    this._scheduleSaveReadingProgress();
  }

  public getLiveTransMode(): LiveTransMode {
    return this._liveTrans.getMode();
  }

  public getLiveTransController(): PdfLiveTranslationController {
    return this._liveTrans;
  }

  private _resolveTransTargetLang(): string {
    const raw = (
      this.plugin as unknown as { settings?: { trans_target_lang?: string } }
    )?.settings?.trans_target_lang;
    return typeof raw === "string" && raw.trim() ? raw.trim() : "zh";
  }

  private _resolveTransFontPreset(): string {
    const raw = (
      this.plugin as unknown as { settings?: { trans_font_preset?: string } }
    )?.settings?.trans_font_preset;
    return typeof raw === "string" && raw.trim() ? raw.trim() : "medium_serif";
  }

  public getTranslationSnapshot() {
    const st = this._tx.st;
    return {
      mode: this._liveTrans.getMode(),
      status: st?.status ?? ("none" as const),
      pageCount: st?.page_count ?? this._doc?.numPages ?? this._ctx?.page_count,
      cacheBytes: st?.cache_bytes,
      progressPct: st?.progress_pct,
      stage: st?.stage,
      error: st?.error,
      missingUnits: st?.missing_units,
      tasksHit: st?.tasks_hit,
      tasksTotal: st?.tasks_total,
      ocrBundleMissing:
        st?.ocr_bundle_missing === true || st?.has_ocr_bundle === false,
      hasApiKey: st?.has_api_key ?? true,
      hasTransBin: st?.has_trans_bin ?? true,
      targetLang: this._resolveTransTargetLang(),
      fontPreset: this._resolveTransFontPreset(),
      setMode: (mode: LiveTransMode) => this.setLiveTransMode(mode),
      setPendingTargetMode: (mode: LiveTransMode) => {
        if (mode !== "original") this._tx.p = mode;
      },
      startTranslate: (opts?: {
        force?: boolean;
        targetMode?: LiveTransMode;
      }) => this.startTranslation(opts),
      cancelTranslate: () => this.cancelTranslation(),
      setTargetLang: (lang: string) => this.setTranslationTargetLang(lang),
      setFontPreset: (preset: string) => this.setTranslationFontPreset(preset),
      refreshStatus: () => {
        void this._txCheck(true);
      },
      openSettings: () => openTransSettings(this.app, this.plugin),
    };
  }

  public async startTranslation(opts?: {
    force?: boolean;
    targetMode?: LiveTransMode;
  }): Promise<void> {
    const tx = this._tx;
    const c = this.plugin?.getClient?.() as TransPdfClient | undefined;
    const key = this._state.paperKey;
    if (!key) return;
    const lang = this._resolveTransTargetLang();
    const force = Boolean(opts?.force);
    if (opts?.targetMode && opts.targetMode !== "original") {
      tx.p = opts.targetMode;
    } else if (!tx.p) {
      tx.p =
        this._liveTrans.getMode() === "side_by_side"
          ? "side_by_side"
          : "translated";
    }
    if (!c?.nativeTransStart) {
      const msg =
        getActiveLang() === "zh"
          ? "当前服务暂不支持启动翻译任务，请检查本地服务状态"
          : "Translation service is unavailable — check service connection";
      const b: TransPaperStatusLike = tx.st ?? {
        status: "none",
        paper_key: key,
        target_lang: lang,
        has_trans_bin: true,
        has_api_key: true,
      };
      tx.st = { ...b, status: "failed", error: msg };
      tx.re = false;
      this._emitTransState();
      if (tx.p) this._txBar();
      pfNotify(this.plugin, msg, 4500);
      return;
    }
    tx.re = false;
    let r: Awaited<
      ReturnType<NonNullable<TransPdfClient["nativeTransStart"]>>
    > = null;
    let startErr = "";
    try {
      r = await c.nativeTransStart({
        paperKey: key,
        pdfPath: this._ctx?.pdf_abs_path || undefined,
        targetLang: lang,
        force,
      });
    } catch (e) {
      startErr = e instanceof Error ? e.message : String(e || "");
    }
    const rErr = (r as { error?: string } | null)?.error;
    const ok = Boolean(r?.job_id && !rErr);
    if (ok && force) {
      this._liveTrans.invalidatePaperCache(key, lang);
    }
    const b: TransPaperStatusLike = tx.st ?? {
      status: "none",
      paper_key: key,
      target_lang: lang,
      has_trans_bin: true,
      has_api_key: true,
    };
    tx.st =
      ok && r
        ? {
            ...b,
            status: r.status,
            job_id: r.job_id,
            progress_pct: 0,
            error: undefined,
          }
        : {
            ...b,
            status: "failed",
            error:
              (rErr || startErr || "").trim() ||
              (getActiveLang() === "zh"
                ? "无法启动翻译任务"
                : "Unable to start translation"),
          };
    this._emitTransState();
    if (tx.p) this._txBar();
    if (ok) this._txPoll();
  }

  public requestRetranslate(): void {
    const tx = this._tx;
    if (tx.st?.status === "done" && tx.bar) {
      tx.re = true;
      tx.p =
        this._liveTrans.getMode() === "side_by_side"
          ? "side_by_side"
          : "translated";
      this._txBar();
      return;
    }
    void this.startTranslation({ force: true });
  }

  public async cancelTranslation(): Promise<void> {
    const tx = this._tx;
    const c = this.plugin?.getClient?.() as TransPdfClient | undefined;
    this._stopTxPoll();
    if (tx.st?.job_id) await c?.daemonCancelJob?.(tx.st.job_id);
    this._txHide();
    this._emitTransState();
    await this._txCheck();
  }

  public async setTranslationTargetLang(lang: string): Promise<void> {
    const next = (lang || "zh").trim() || "zh";
    const p = this.plugin as unknown as {
      settings?: { trans_target_lang?: string };
      saveSettings?: () => Promise<void>;
      getClient?: () => {
        configSet?: (k: string, v: string) => Promise<unknown>;
      };
    };
    if (p?.settings) p.settings.trans_target_lang = next;
    void p?.saveSettings?.();
    try {
      await p?.getClient?.()?.configSet?.("trans_target_lang", next);
    } catch {
      // Non-fatal: daemon will still receive explicit target_lang per call
    }
    this._stopTxPoll();
    this._tx.st = null;
    this._tx.p = null;
    this._tx.re = false;
    this._liveTrans.setPaper(
      this._state.paperKey,
      next,
      this._ctx?.pdf_abs_path || undefined
    );
    if (this._liveTrans.getMode() !== "original") {
      this._liveTrans.setMode("original");
    }
    this._emitTransState();
    await this._txCheck(true);
  }

  public async setTranslationFontPreset(preset: string): Promise<void> {
    const next = (preset || "medium_serif").trim() || "medium_serif";
    const p = this.plugin as unknown as {
      settings?: { trans_font_preset?: string };
      saveSettings?: () => Promise<void>;
      getClient?: () => {
        configSet?: (k: string, v: string) => Promise<unknown>;
      };
    };
    if (p?.settings) p.settings.trans_font_preset = next;
    void p?.saveSettings?.();
    try {
      await p?.getClient?.()?.configSet?.("trans_font_preset", next);
    } catch {
      // Non-fatal: daemon may still render with local/default preset
    }
    this._liveTrans.invalidatePaperCache(
      this._state.paperKey,
      this._resolveTransTargetLang()
    );
    this._emitTransState();
    if (this._liveTrans.getMode() !== "original") {
      await this._loadLiveTransPdf();
    }
  }

  private _emitTransState(): void {
    const ws = this.app?.workspace as unknown as {
      trigger?: (name: string, payload?: unknown) => void;
    };
    if (typeof ws?.trigger !== "function") return;
    try {
      ws.trigger("paperforge:trans-state-changed", {
        paperKey: this._state.paperKey,
      });
    } catch {
      // Non-fatal
    }
  }

  public async setLiveTransMode(mode: LiveTransMode | string): Promise<void> {
    this._closeTransientPopups();
    const next = normalizeLiveTransMode(mode);
    const lang = this._resolveTransTargetLang();
    const tx = this._tx;
    this._liveTrans.setPaper(
      this._state.paperKey,
      lang,
      this._ctx?.pdf_abs_path || undefined
    );
    this._liveTrans.attachContainers(
      this.contentEl,
      this._pageEls,
      this._sideBySidePaneEl,
      this._scrollEl
    );
    if (next === "original") {
      this._txHide();
      this._liveTrans.setMode("original");
      this._clearVisualSelection();
      this._refreshOverlays();
      this._syncChromeState();
      this._emitTransState();
      return;
    }
    if (this._liveTrans.hasCachedDoc(this._state.paperKey, lang)) {
      this._txHide();
      this._liveTrans.setMode(next);
      this._clearVisualSelection();
      this._syncChromeState();
      this._emitTransState();
      this._scheduleSaveReadingProgress();
      void this._loadLiveTransPdf().then(() => {
        if (next === "translated") {
          void this._warmTransTextModels([this._currentPage]);
        }
        this._refreshOverlays();
      });
      return;
    }
    const client = this.plugin?.getClient?.() as TransPdfClient | undefined;
    const st =
      tx.st ??
      (typeof client?.nativeTransPaperStatus === "function"
        ? await this._txCheck()
        : null);
    if (!st || st.status === "done") {
      if (st) this._txHide();
      this._liveTrans.setMode(next);
      this._clearVisualSelection();
      this._syncChromeState();
      this._emitTransState();
      this._scheduleSaveReadingProgress();
      void this._loadLiveTransPdf().then(() => {
        if (next === "translated") {
          void this._warmTransTextModels([this._currentPage]);
        }
        this._refreshOverlays();
      });
      return;
    }
    tx.re = false;
    tx.p = next;
    this._liveTrans.setMode("original");
    this._syncChromeState();
    this._emitTransState();
    this._txBar();
    if (st.status === "queued" || st.status === "translating") this._txPoll();
  }

  private async _txCheck(
    autoOpen = false
  ): Promise<TransPaperStatusLike | null> {
    const key = this._state.paperKey;
    const client = this.plugin?.getClient?.() as TransPdfClient | undefined;
    if (!key || typeof client?.nativeTransPaperStatus !== "function") {
      return null;
    }
    const st = await client.nativeTransPaperStatus({
      paperKey: key,
      pdfPath: this._ctx?.pdf_abs_path || undefined,
      targetLang: this._resolveTransTargetLang(),
    });
    if (key !== this._state.paperKey || !st) return null;
    const tx = this._tx;
    tx.st = st;
    if (st.status === "queued" || st.status === "translating") {
      this._txPoll();
      if (tx.p) this._txBar();
    } else {
      this._stopTxPoll();
      if (st.status === "done") {
        if (tx.p && !tx.re) {
          const dest = tx.p;
          this._reconstructReader.unmount();
          this._txHide();
          this._liveTrans.setMode(dest);
          void this._loadLiveTransPdf();
        } else if (autoOpen && this._liveTrans.getMode() !== "original") {
          void this._loadLiveTransPdf();
        }
      } else {
        if (autoOpen && this._liveTrans.getMode() !== "original") {
          this._liveTrans.setMode("original");
        }
        if (tx.p && st.status === "failed") this._txBar();
      }
    }
    this._emitTransState();
    return st;
  }

  private _txPoll(): void {
    const tx = this._tx;
    if (tx.t) return;
    const ep = tx.ep;
    tx.t = setTimeout(() => {
      tx.t = null;
      if (ep === tx.ep) void this._txCheck();
    }, 1000);
  }

  private _stopTxPoll(): void {
    const tx = this._tx;
    tx.ep += 1;
    if (tx.t) {
      clearTimeout(tx.t);
      tx.t = null;
    }
  }

  private _txHide(): void {
    this._getLayerStack()?.unregister(`${this._layerPrefix}:trans-bar`);
    this._tx.p = null;
    this._tx.re = false;
    renderTransConfirmBar(this._tx.bar, null, {}, () => {});
  }

  private _txBar(): void {
    const tx = this._tx;
    renderTransConfirmBar(
      tx.bar,
      tx.st,
      {
        isZh: getActiveLang() === "zh",
        retranslate: tx.re,
        pageCount: this._doc?.numPages ?? this._ctx?.page_count,
      },
      (k) => {
        if (k === "dismiss") {
          this._txHide();
          return;
        }
        if (k === "settings") {
          openTransSettings(this.app, this.plugin);
          return;
        }
        if (k === "cancel") {
          void this.cancelTranslation();
          return;
        }
        void this.startTranslation({ force: k === "force" });
      }
    );
    if (tx.bar && !tx.bar.classList.contains("pf-is-hidden")) {
      this._getLayerStack()?.register(
        `${this._layerPrefix}:trans-bar`,
        () => {
          this._txHide();
        },
        { priority: LAYER_PRIORITY.inline, element: tx.bar }
      );
    } else {
      this._getLayerStack()?.unregister(`${this._layerPrefix}:trans-bar`);
    }
  }

  private _appendKbdHint(
    parent: HTMLElement,
    keys: ReadonlyArray<string>,
    suffix?: string,
    cls = "pf-pdf-popover-hint"
  ): HTMLElement {
    const wrap = parent.createDiv({ cls });
    for (const k of keys) {
      wrap.createEl("kbd", { cls: "pf-kbd", text: k });
    }
    if (suffix) {
      wrap.createEl("span", { text: suffix });
    }
    return wrap;
  }

  private _applySbsSplitRatio(pct: number): void {
    const clamped = Math.max(30, Math.min(70, Math.round(pct * 10) / 10));
    this._sbsSplitPct = clamped;
    this._sbsDividerEl?.setAttribute(
      "aria-valuenow",
      String(Math.round(clamped))
    );
    if (this._scrollEl && this._sideBySidePaneEl) {
      const restPct = Math.round((100 - clamped) * 10) / 10;
      this._scrollEl.style.setProperty("flex", `0 0 ${clamped}%`);
      this._sideBySidePaneEl.style.setProperty("flex", `0 0 ${restPct}%`);
    }
  }

  private _syncSbsDividerVisibility(): void {
    const show =
      this._surfaceMode === "pdf" &&
      this._liveTrans.getMode() === "side_by_side";
    this._sbsDividerEl?.classList.toggle("pf-is-hidden", !show);
    if (!show) {
      this._scrollEl?.style.removeProperty("flex");
      this._sideBySidePaneEl?.style.removeProperty("flex");
    } else if (Math.abs(this._sbsSplitPct - 50) > 0.1) {
      this._applySbsSplitRatio(this._sbsSplitPct);
    }
  }

  private _bindSbsDivider(divider: HTMLElement, body: HTMLElement): void {
    const win = this._domWin();
    divider.addEventListener("dblclick", () => {
      this._sbsSplitPct = 50;
      divider.setAttribute("aria-valuenow", "50");
      this._scrollEl?.style.removeProperty("flex");
      this._sideBySidePaneEl?.style.removeProperty("flex");
      this._liveTrans.refreshSbsFit();
    });
    divider.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
        ev.preventDefault();
        const delta = ev.key === "ArrowLeft" ? -3 : 3;
        this._applySbsSplitRatio(this._sbsSplitPct + delta);
        this._liveTrans.refreshSbsFit();
      } else if (ev.key === "Home") {
        ev.preventDefault();
        this._sbsSplitPct = 50;
        divider.setAttribute("aria-valuenow", "50");
        this._scrollEl?.style.removeProperty("flex");
        this._sideBySidePaneEl?.style.removeProperty("flex");
        this._liveTrans.refreshSbsFit();
      }
    });
    divider.addEventListener("pointerdown", (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const bodyRect = body.getBoundingClientRect();
      const leftOffset =
        this._sidebarOpen && this._sidebarEl
          ? this._sidebarEl.getBoundingClientRect().width
          : 0;
      const availW = Math.max(1, bodyRect.width - leftOffset);
      const startX = ev.clientX;
      const startPct = this._sbsSplitPct;
      divider.classList.add("is-dragging");
      const onMove = (mv: PointerEvent) => {
        const dx = mv.clientX - startX;
        this._applySbsSplitRatio(startPct + (dx / availW) * 100);
      };
      const cleanup = () => {
        divider.classList.remove("is-dragging");
        win.removeEventListener("pointermove", onMove);
        win.removeEventListener("pointerup", onUp);
        win.removeEventListener("pointercancel", onUp);
        this._activeDragCleanups.delete(cleanup);
      };
      const onUp = () => {
        cleanup();
        this._liveTrans.refreshSbsFit();
      };
      this._activeDragCleanups.add(cleanup);
      win.addEventListener("pointermove", onMove);
      win.addEventListener("pointerup", onUp);
      win.addEventListener("pointercancel", onUp);
    });
  }

  private _handleLiveTransModeChanged(
    mode: LiveTransMode,
    prevMode: LiveTransMode
  ): void {
    this._clearHiResTile();
    this._syncSbsDividerVisibility();
    const tx = this._tx;
    if (!this._suppressSurfaceEmit) {
      this._syncChromeState();
      this._emitTransState();
    }
    if (mode === "side_by_side" && prevMode !== "side_by_side") {
      if (this._preSideBySideSidebarOpen === null) {
        this._preSideBySideSidebarOpen = this._sidebarOpen;
      }
      if (tx.ps === null) {
        tx.ps = this._scale;
        tx.pf = this._fitWidth;
      }
      if (this._sidebarOpen) {
        this._sidebarOpen = false;
        if (!this._suppressSurfaceEmit) {
          this._syncChromeState();
        }
      }
      const fit = () => {
        if (this._liveTrans.getMode() !== "side_by_side") return;
        const h = this._recomputeFitWidthScale();
        if (h > 0.25 && h < this._scale - 0.02) {
          this._fitWidth = true;
          this._setScaleAnchored(h, undefined, undefined, false);
        }
        this._liveTrans.refreshSbsFit();
      };
      const raf = this._domWin().requestAnimationFrame;
      if (typeof raf === "function") raf(fit);
      else fit();
    } else if (prevMode === "side_by_side" && mode !== "side_by_side") {
      if (this._preSideBySideSidebarOpen !== null) {
        this._sidebarOpen = this._preSideBySideSidebarOpen;
        this._preSideBySideSidebarOpen = null;
        if (!this._suppressSurfaceEmit) {
          this._syncChromeState();
        }
      }
      if (tx.ps !== null) {
        const s = tx.ps;
        const f = tx.pf ?? false;
        tx.ps = null;
        tx.pf = null;
        this._fitWidth = f;
        this._setScaleAnchored(s, undefined, undefined, false);
      }
    }
    if (prevMode === "translated" && mode !== "translated") {
      this._scheduleVisibleRender(true);
    }
    if (mode === "translated" && this._scale >= 1.85) {
      this._scheduleHiResTile(40);
    }
    if (!this._suppressSurfaceEmit) {
      this._emitReaderStateToCompanion();
    }
  }

  private async _loadLiveTransPdf(): Promise<boolean> {
    if (!this._state.paperKey || this._liveTrans.getMode() === "original")
      return false;
    const ok = await this._liveTrans.ensureLoadedAndRender(
      ({ paperKey, pdfPath, targetLang }) =>
        loadTransPdfDocument({
          client: this.plugin?.getClient?.() as TransPdfClient | undefined,
          paperKey,
          pdfPath,
          targetLang,
          hasPaperStatus: this._tx.st !== null,
          getPdfJs: async () =>
            this._pdfJsLib ??
            (this._pdfJsLib = await loadPdfJs().catch(() => null)),
          adapter: this.app?.vault?.adapter as unknown as {
            readBinary?: (p: string) => Promise<ArrayBuffer>;
          },
          onRenderMeta: (meta) => {
            if (meta.cacheIncomplete && (meta.missingUnits ?? 0) > 0) {
              const cur = this._tx.st;
              this._tx.st = {
                ...(cur ?? {
                  paper_key: paperKey,
                  target_lang: targetLang,
                  has_trans_bin: true,
                  has_api_key: true,
                }),
                status: "stale",
                cache_incomplete: true,
                missing_units: meta.missingUnits,
                tasks_hit: meta.tasksHit,
                tasks_total: meta.tasksTotal,
              };
              this._txBar();
              this._emitTransState();
            }
          },
        }),
      [this._currentPage],
      this._scale
    );
    if (ok && this._liveTrans.getMode() === "translated") {
      void this._warmTransTextModels([this._currentPage]);
      if (this._scale >= 1.85) {
        this._scheduleHiResTile(40);
      }
    }
    this._refreshOverlays();
    return ok;
  }

  private async _ensureTransPageTextModel(
    pageNumber: number
  ): Promise<PageTextModel | null> {
    const cacheKey = this._liveTrans.getCurrentCacheKey();
    if (cacheKey !== this._transPageTextModelKey) {
      this._transPageTextModels.clear();
      this._transPageTextPending.clear();
      this._transPageTextModelKey = cacheKey;
    }
    const existing = this._transPageTextModels.get(pageNumber);
    if (existing) return existing;
    if (this._transPageTextPending.has(pageNumber)) return null;
    this._transPageTextPending.add(pageNumber);
    try {
      const page = await this._liveTrans.getTranslatedPage(pageNumber);
      if (!page || typeof page.getTextContent !== "function") return null;
      const tc = (await page.getTextContent()) as PdfTextContentLike | null;
      if (!tc) return null;
      const vp = page.getViewport({ scale: 1 }) as unknown as PdfViewportLike;
      const model = buildPageTextModel(tc, vp, { spatialSort: true });
      if (cacheKey === this._transPageTextModelKey && model.runs.length > 0) {
        this._transPageTextModels.set(pageNumber, model);
        return model;
      }
      return null;
    } catch {
      return null;
    } finally {
      this._transPageTextPending.delete(pageNumber);
    }
  }

  private async _warmTransTextModels(pages: number[]): Promise<void> {
    const targets = new Set<number>();
    const maxP = this._doc?.numPages ?? this._ctx?.page_count ?? 1;
    for (const p of pages) {
      if (p >= 1 && p <= maxP) targets.add(p);
      if (p + 1 <= maxP) targets.add(p + 1);
    }
    for (const p of targets) {
      await this._ensureTransPageTextModel(p);
    }
  }

  private _activeTextModel(pageNumber: number): PageTextModel | undefined {
    if (this._liveTrans.getMode() === "translated") {
      const cacheKey = this._liveTrans.getCurrentCacheKey();
      if (cacheKey !== this._transPageTextModelKey) {
        this._transPageTextModels.clear();
        this._transPageTextPending.clear();
        this._transPageTextModelKey = cacheKey;
      }
      const transModel = this._transPageTextModels.get(pageNumber);
      if (transModel && transModel.runs.length > 0) return transModel;
      void this._ensureTransPageTextModel(pageNumber);
    }
    return this._pageTextModels.get(pageNumber);
  }

  private _activeTextAnchorStyle(
    kind: AnnotationKind,
    base?: AnnotationStyleDto
  ): AnnotationStyleDto | undefined {
    const isTextKind =
      kind === "highlight" || kind === "underline" || kind === "strikethrough";
    if (!isTextKind || this._liveTrans.getMode() !== "translated") {
      return base;
    }
    return {
      ...(base ?? {}),
      anchor_lang: this._resolveTransTargetLang(),
    };
  }

  public getReaderBridgeState(): {
    paperKey: string;
    page: number;
    totalPages: number;
    progressPct: number;
    transMode: LiveTransMode;
    annotationCount: number;
    figureCount: number;
  } {
    const total = Math.max(
      1,
      this._doc?.numPages || this._ctx?.page_count || 1
    );
    return {
      paperKey: this._state.paperKey,
      page: this._currentPage,
      totalPages: total,
      progressPct: Math.max(
        0,
        Math.min(100, (this._currentPage / total) * 100)
      ),
      transMode:
        this._surfaceMode === "reconstruct"
          ? "original"
          : this._liveTrans.getMode(),
      annotationCount: this._annotations.length,
      figureCount: this._boardObjects.length,
    };
  }

  private _emitReaderStateToCompanion(): void {
    const ws = this.app?.workspace as unknown as {
      trigger?: (name: string, payload?: unknown) => void;
    };
    if (typeof ws?.trigger !== "function" || !this._state.paperKey) return;
    try {
      ws.trigger("paperforge:pdf-state", this.getReaderBridgeState());
    } catch {
      // Non-fatal: standalone or mock workspaces may omit event trigger
    }
  }

  private _setTool(next: MarkupTool): void {
    this._activeTool = next;
    if (next !== "select") {
      this._continuousHighlight = false;
    }
    this._syncChromeState();
  }

  private _syncChromeState(): void {
    const isReconstruct = this._surfaceMode === "reconstruct";
    const activePillMode = isReconstruct
      ? "reconstruct"
      : this._liveTrans.getMode();
    for (const [id, btn] of this._modePillBtns.entries()) {
      const act = id === activePillMode;
      btn.classList.toggle("is-active", act);
      btn.setAttribute("aria-selected", String(act));
      btn.setAttribute("aria-pressed", String(act));
      if (id !== "reconstruct") {
        const pdfUnavailable = !this._hasPdfDoc;
        btn.classList.toggle("is-unavailable", pdfUnavailable);
        if (pdfUnavailable) {
          btn.setAttribute("aria-disabled", "true");
          btn.title = lbl(
            "当前文献仅支持重构阅读，尚未关联原文 PDF 文件",
            "Reflowable view only — no original PDF attached"
          );
        } else {
          btn.removeAttribute("aria-disabled");
        }
      }
    }
    this._pdfNavClusterEl?.classList.toggle("pf-is-hidden", isReconstruct);
    this._pdfZoomClusterEl?.classList.toggle("pf-is-hidden", isReconstruct);
    this._syncSbsDividerVisibility();
    this._syncPageInputValue(this._currentPage);
    this._syncJumpHistoryButtons();
    for (const el of this._pdfRightPdfOnlyEls) {
      el.classList.toggle("pf-is-hidden", isReconstruct);
    }
    if (this._retransBtn) {
      const showRetrans =
        !isReconstruct &&
        this._hasPdfDoc &&
        (activePillMode === "translated" || activePillMode === "side_by_side");
      this._retransBtn.classList.toggle("pf-is-hidden", !showRetrans);
    }
    this.contentEl?.classList.toggle("pf-pdf-focus-mode", this._focusMode);
    this._syncFocusModeButton();
    this._updateToolbarOverflowState();
    this._reconstructControlsEl?.classList.toggle(
      "pf-is-hidden",
      !isReconstruct
    );
    for (const [lid, b] of this._reconstructLayoutBtns.entries()) {
      const act = this._reconstructLayout === lid;
      b.classList.toggle("is-active", act);
      b.setAttribute("aria-selected", String(act));
      b.setAttribute("aria-pressed", String(act));
    }
    for (const [mid, b] of this._reconstructLangBtns.entries()) {
      const act = this._reconstructLangMode === mid;
      b.classList.toggle("is-active", act);
      b.setAttribute("aria-selected", String(act));
      b.setAttribute("aria-pressed", String(act));
    }
    if (this._reconstructFontLabelEl) {
      const nextFontLabel = `${Math.round(this._reconstructReader.getFontScale() * 100)}%`;
      if (this._reconstructFontLabelEl.textContent !== nextFontLabel) {
        this._reconstructFontLabelEl.textContent = nextFontLabel;
      }
    }

    if (this._markupBarEl) {
      this._markupBarEl.style.display =
        this._markupOpen && !isReconstruct ? "flex" : "none";
      const styles = this._markupBarEl.querySelector<HTMLElement>(
        '[data-pf-markup-group="styles"]'
      );
      const fillEl = this._markupBarEl.querySelector<HTMLElement>(
        '[data-pf-markup-group="fill"]'
      );
      const strokeEl = this._markupBarEl.querySelector<HTMLElement>(
        '[data-pf-markup-group="stroke"]'
      );
      const fontEl = this._markupBarEl.querySelector<HTMLElement>(
        '[data-pf-markup-group="font"]'
      );
      const tool = this._activeTool;
      const showStyles =
        tool === "ink" ||
        tool === "shape" ||
        tool === "textbox" ||
        tool === "note";
      const showStroke = tool === "ink" || tool === "shape";
      const showFill =
        tool === "shape" &&
        (this._shapeSubtype === "rect" || this._shapeSubtype === "ellipse");
      const showFont = tool === "textbox" || tool === "note";
      if (styles) styles.style.display = showStyles ? "inline-flex" : "none";
      if (fillEl) fillEl.style.display = showFill ? "inline-flex" : "none";
      if (strokeEl)
        strokeEl.style.display = showStroke ? "inline-flex" : "none";
      if (fontEl) fontEl.style.display = showFont ? "inline-flex" : "none";
    }
    if (this._sidebarEl) {
      this._sidebarEl.style.display = this._sidebarOpen ? "flex" : "none";
    }
    if (this._scrollEl) {
      this._scrollEl.classList.toggle(
        "is-area-mode",
        this._activeTool === "area"
      );
      this._scrollEl.classList.toggle(
        "is-ink-mode",
        this._activeTool === "ink"
      );
      this._scrollEl.classList.toggle(
        "is-shape-mode",
        this._activeTool === "shape"
      );
      this._scrollEl.classList.toggle(
        "is-textbox-mode",
        this._activeTool === "textbox"
      );
      this._scrollEl.classList.toggle(
        "is-note-mode",
        this._activeTool === "note"
      );
      this._scrollEl.classList.toggle(
        "is-continuous-hl",
        this._continuousHighlight && this._activeTool === "select"
      );
    }

    this._sideToggleBtn?.classList.toggle("is-active", this._sidebarOpen);
    this._markupToggleBtn?.classList.toggle("is-active", this._markupOpen);
    this._aiToggleBtn?.classList.toggle("is-active", this._showAgentLayer);
    if (this._aiToggleBtn) {
      const aiBase = t("pdf_ai_layer_toggle") || "AI Guide";
      const aiCnt = this._annotations.filter(
        (a) => a.author === "agent"
      ).length;
      const aiTip = `${aiBase} (${aiCnt})`;
      this._aiToggleBtn.setAttribute("aria-label", aiTip);
      this._aiToggleBtn.setAttribute("title", aiTip);
    }
    this._marginToggleBtn?.classList.toggle("is-active", this._showMarginRail);
    if (this._marginToggleBtn) {
      const baseLabel = t("pdf_margin_rail_toggle") || "Margin Notes";
      const noteCnt = this._annotations.filter((a) =>
        Boolean(a.comment?.trim())
      ).length;
      const tip = `${baseLabel} (${noteCnt})`;
      this._marginToggleBtn.setAttribute("aria-label", tip);
      this._marginToggleBtn.setAttribute("title", tip);
    }
    this._pagesStageEl?.classList.toggle(
      "is-margin-rail-open",
      this._showMarginRail
    );
    this._fitWidthBtn?.classList.toggle("is-active", this._fitWidth);

    if (this._splitMainBtn) {
      this._splitMainBtn.empty();
      const iconName: PfIconName =
        this._highlightKind === "underline"
          ? "underline"
          : this._highlightKind === "strikethrough"
            ? "strikethrough"
            : "highlighter";
      const ic = this._splitMainBtn.createEl("span", {
        cls: "pf-pdf-split-ic",
      });
      setPfIcon(ic, iconName, 14);
      const swatchHex =
        PREVIEW_HIGHLIGHT_SWATCHES.find((s) => s.id === this._highlightColor)
          ?.hex ?? "#fde047";
      const dot = this._splitMainBtn.createEl("span", {
        cls: "pf-pdf-split-dot",
      });
      dot.style.background = swatchHex;
      this._splitMainBtn.toggleClass(
        "is-active",
        this._continuousHighlight && this._activeTool === "select"
      );
    }

    this._toolBtns.forEach((btn, key) => {
      if (key.startsWith("shape:")) {
        const sub = key.slice("shape:".length);
        btn.toggleClass(
          "is-active",
          this._activeTool === "shape" && this._shapeSubtype === sub
        );
      } else {
        btn.toggleClass("is-active", this._activeTool === key);
      }
    });
  }

  private _commitZoomCrispRerender(): void {
    this._zoomGen += 1;
    this._flushPendingOffscreenScale();
    this._activeWheelAnchor = null;
    this._activeZoomAnchor = null;
    this._syncChromeState();
    this._cancelAllRenderTasks();
    this._renderQueue = [];
    this._renderingPages.clear();
    if (
      !this._doc ||
      !this._scrollEl ||
      this._pageEls.size === 0 ||
      this._pageEls.size !== this._doc.numPages
    ) {
      void this._mountPages();
      return;
    }
    if (this._pageBaseSizes.size === 0) {
      void this._doc.getPage(1).then((firstPage) => {
        const vp = firstPage.getViewport({ scale: this._scale });
        const targetW = `${Math.max(150, Math.round(vp.width))}px`;
        const targetH = `${Math.max(200, Math.round(vp.height))}px`;
        for (const pageEl of this._pageEls.values()) {
          pageEl.style.width = targetW;
          pageEl.style.height = targetH;
          const c = pageEl.querySelector(
            ".pf-pdf-canvas"
          ) as HTMLCanvasElement | null;
          if (c) {
            c.style.width = targetW;
            c.style.height = targetH;
          }
        }
      });
    }
    if (this._neighborPreloadTimer) {
      clearTimeout(this._neighborPreloadTimer);
      this._neighborPreloadTimer = null;
    }
    this._clearHiResTile();
    for (const p of Array.from(this._renderedPages)) {
      const renderedAt = this._pageRenderedScale.get(p) ?? this._scale;
      const ratio = renderedAt > 0 ? this._scale / renderedAt : 1;
      // Reuse sharper GPU bitmap on zoom-out (down to 0.6x supersampled) for 0ms crispness
      if (ratio > 1.06 || ratio < 0.6) {
        this._renderedPages.delete(p);
      }
    }
    const { visible, primaryPage } = this._getVisiblePageRange();
    if (primaryPage !== this._currentPage) {
      this._updateVisiblePageState();
    }
    const skipHiddenEnglish =
      this._liveTrans.getMode() === "translated" &&
      this._liveTrans.hasLoadedDoc();
    if (!skipHiddenEnglish) {
      // Render ONLY visible page(s) immediately; defer off-screen neighbors by 200ms
      this._scheduleVisibleRender(false);
      const gen = this._zoomGen;
      this._neighborPreloadTimer = setTimeout(() => {
        this._neighborPreloadTimer = null;
        if (gen === this._zoomGen && !this._zoomBurstAnchor) {
          this._scheduleVisibleRender(true);
        }
      }, 200);
    }
    this._evictDistantCanvases(primaryPage);
    this._liveTrans.setScale(
      this._scale,
      visible.length ? visible : [primaryPage]
    );
    this._scheduleHiResTile(90);
  }

  private _clearHiTileLru(): void {
    for (const entry of this._hiTileLru.values()) {
      if (typeof (entry.bmp as ImageBitmap).close === "function") {
        try {
          (entry.bmp as ImageBitmap).close();
        } catch {
          // Ignore already-closed bitmap
        }
      } else {
        const c = entry.bmp as HTMLCanvasElement;
        c.width = 0;
        c.height = 0;
      }
    }
    this._hiTileLru.clear();
  }

  private _putHiTileLru(
    key: string,
    entry: {
      page: number;
      scaleKey: string;
      l: number;
      t: number;
      r: number;
      b: number;
      pxW: number;
      pxH: number;
      bmp: ImageBitmap | HTMLCanvasElement;
    }
  ): void {
    const prev = this._hiTileLru.get(key);
    if (prev) {
      if (typeof (prev.bmp as ImageBitmap).close === "function") {
        try {
          (prev.bmp as ImageBitmap).close();
        } catch {
          // Ignore
        }
      }
      this._hiTileLru.delete(key);
    }
    this._hiTileLru.set(key, entry);
    let totalPx = 0;
    for (const v of this._hiTileLru.values()) totalPx += v.pxW * v.pxH;
    while (
      this._hiTileLru.size > 4 ||
      (totalPx > 12_000_000 && this._hiTileLru.size > 1)
    ) {
      const oldestKey = this._hiTileLru.keys().next().value as
        | string
        | undefined;
      if (!oldestKey) break;
      const old = this._hiTileLru.get(oldestKey);
      this._hiTileLru.delete(oldestKey);
      if (old) {
        totalPx -= old.pxW * old.pxH;
        if (typeof (old.bmp as ImageBitmap).close === "function") {
          try {
            (old.bmp as ImageBitmap).close();
          } catch {
            // Ignore
          }
        } else {
          (old.bmp as HTMLCanvasElement).width = 0;
          (old.bmp as HTMLCanvasElement).height = 0;
        }
      }
    }
  }

  private _clearHiResTile(): void {
    if (this._hiTileTimer) {
      clearTimeout(this._hiTileTimer);
      this._hiTileTimer = null;
    }
    if (this._hiTileTask) {
      try {
        this._hiTileTask.cancel();
      } catch {
        // Ignore already-completed cancel
      }
      this._hiTileTask = null;
    }
    for (const rec of this._hiTiles.values()) {
      rec.el.width = 0;
      rec.el.height = 0;
      rec.el.remove();
    }
    this._hiTiles.clear();
    this._clearHiTileLru();
  }

  private _bindHandPan(): void {
    this._handPanCleanup?.();
    this._handPanCleanup = null;
    const scrollEl = this._scrollEl;
    const win = this._domWin();
    if (!scrollEl || !this.contentEl) return;

    const sbsHost = this._sideBySidePaneEl;
    let pan: {
      el: HTMLElement;
      x: number;
      y: number;
      sl: number;
      st: number;
    } | null = null;
    const isInput = (el: EventTarget | null): boolean => {
      const h = el as HTMLElement | null;
      const tag = h?.tagName?.toLowerCase();
      return (
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        Boolean(h?.isContentEditable)
      );
    };
    const endPan = () => {
      if (!pan) return;
      pan.el.classList.remove("is-hand-panning");
      pan = null;
      scrollEl.classList.remove("is-hand-panning");
      if (this._scale >= 1.85) this._scheduleHiResTile(50);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Control") this._isCtrlKeyDown = true;
      if (ev.key === "Meta") this._isMetaKeyDown = true;
      if (ev.isComposing || ev.keyCode === 229) return;
      if (this._surfaceMode === "reconstruct") return;
      if (ev.code !== "Space" || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (!this.contentEl?.isConnected || isInput(ev.target)) return;
      const doc = this._domDoc();
      const target = ev.target instanceof Node ? ev.target : null;
      const active = doc.activeElement;
      if (
        target &&
        target !== doc.body &&
        target !== doc.documentElement &&
        !this.contentEl.contains(target)
      ) {
        return;
      }
      if (
        active &&
        active !== doc.body &&
        active !== doc.documentElement &&
        !this.contentEl.contains(active)
      ) {
        return;
      }
      ev.preventDefault();
      if (!this._spacePanHeld) {
        this._spacePanHeld = true;
        this._spacePanDragged = false;
        scrollEl.classList.add("is-hand-ready");
        sbsHost?.classList.add("is-hand-ready");
      }
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.key === "Control") this._isCtrlKeyDown = false;
      if (ev.key === "Meta") this._isMetaKeyDown = false;
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.code !== "Space" || !this._spacePanHeld) return;
      const dragged = this._spacePanDragged;
      this._spacePanHeld = false;
      this._spacePanDragged = false;
      scrollEl.classList.remove("is-hand-ready");
      sbsHost?.classList.remove("is-hand-ready");
      endPan();
      if (!dragged && !isInput(ev.target)) {
        const delta = Math.round(scrollEl.clientHeight * 0.82);
        scrollEl.scrollBy?.({
          top: ev.shiftKey ? -delta : delta,
          behavior: "smooth",
        });
      }
    };
    const onBlur = () => {
      this._isCtrlKeyDown = false;
      this._isMetaKeyDown = false;
      this._spacePanHeld = false;
      this._spacePanDragged = false;
      scrollEl.classList.remove("is-hand-ready");
      sbsHost?.classList.remove("is-hand-ready");
      endPan();
    };
    const startPanOn = (el: HTMLElement) => (ev: MouseEvent) => {
      const isMiddle = ev.button === 1;
      const isSpaceLeft = ev.button === 0 && this._spacePanHeld;
      if (!isMiddle && !isSpaceLeft) return;
      ev.preventDefault();
      ev.stopPropagation();
      this._spacePanDragged = true;
      const scroller =
        el === sbsHost
          ? ((sbsHost.querySelector(
              ".pf-trans-sbs-scroll"
            ) as HTMLElement | null) ?? scrollEl)
          : el;
      pan = {
        el: scroller,
        x: ev.clientX,
        y: ev.clientY,
        sl: scroller.scrollLeft,
        st: scroller.scrollTop,
      };
      scroller.classList.add("is-hand-panning");
    };
    const onMouseDownLeft = startPanOn(scrollEl);
    const onMouseDownRight = sbsHost ? startPanOn(sbsHost) : null;
    const onMouseMove = (ev: MouseEvent) => {
      if (!pan) return;
      ev.preventDefault();
      pan.el.scrollLeft = Math.max(0, pan.sl - (ev.clientX - pan.x));
      pan.el.scrollTop = Math.max(0, pan.st - (ev.clientY - pan.y));
    };
    const onMouseUp = () => endPan();

    win.addEventListener("keydown", onKeyDown);
    win.addEventListener("keyup", onKeyUp);
    win.addEventListener("blur", onBlur);
    scrollEl.addEventListener("mousedown", onMouseDownLeft, { capture: true });
    if (sbsHost && onMouseDownRight) {
      sbsHost.addEventListener("mousedown", onMouseDownRight, {
        capture: true,
      });
    }
    win.addEventListener("mousemove", onMouseMove);
    win.addEventListener("mouseup", onMouseUp);
    this._handPanCleanup = () => {
      win.removeEventListener("keydown", onKeyDown);
      win.removeEventListener("keyup", onKeyUp);
      win.removeEventListener("blur", onBlur);
      scrollEl.removeEventListener("mousedown", onMouseDownLeft, {
        capture: true,
      });
      if (sbsHost && onMouseDownRight) {
        sbsHost.removeEventListener("mousedown", onMouseDownRight, {
          capture: true,
        });
      }
      win.removeEventListener("mousemove", onMouseMove);
      win.removeEventListener("mouseup", onMouseUp);
      scrollEl.classList.remove("is-hand-ready", "is-hand-panning");
      sbsHost?.classList.remove("is-hand-ready", "is-hand-panning");
    };
  }

  private _detectColumnBounds(
    pageNumber: number,
    clickNormX: number
  ): { x0: number; x1: number; isTwoCol: boolean } {
    const model = this._activeTextModel(pageNumber);
    const runs = model?.runs ?? [];
    let minX = 1;
    let maxX = 0;
    let leftCount = 0;
    let rightCount = 0;
    let crossCenter = 0;
    let lMin = 1;
    let lMax = 0;
    let rMin = 1;
    let rMax = 0;
    for (const run of runs) {
      if (run.t < 0.06 || run.b > 0.94) continue;
      if (run.l < minX) minX = run.l;
      if (run.r > maxX) maxX = run.r;
      if (run.r <= 0.515) {
        leftCount++;
        if (run.l < lMin) lMin = run.l;
        if (run.r > lMax) lMax = run.r;
      } else if (run.l >= 0.485) {
        rightCount++;
        if (run.l < rMin) rMin = run.l;
        if (run.r > rMax) rMax = run.r;
      } else if (run.r - run.l > 0.16) {
        crossCenter++;
      }
    }
    const isTwoCol =
      leftCount >= 4 &&
      rightCount >= 4 &&
      crossCenter < Math.min(leftCount, rightCount) * 0.5 &&
      rMin - lMax > -0.02;
    if (isTwoCol) {
      return clickNormX > 0.52
        ? {
            x0: Math.max(0.47, rMin - 0.015),
            x1: Math.min(0.99, rMax + 0.015),
            isTwoCol: true,
          }
        : {
            x0: Math.max(0.01, lMin - 0.015),
            x1: Math.min(0.53, lMax + 0.015),
            isTwoCol: true,
          };
    }
    if (maxX - minX >= 0.35 && maxX - minX <= 0.92) {
      return {
        x0: Math.max(0.01, minX - 0.02),
        x1: Math.min(0.99, maxX + 0.02),
        isTwoCol: false,
      };
    }
    if (runs.length > 0 && maxX > minX) {
      return {
        x0: Math.max(0.01, minX - 0.02),
        x1: Math.min(0.99, maxX + 0.02),
        isTwoCol: false,
      };
    }
    // Clean default fallback for 2-column academic papers before text model loads
    return clickNormX > 0.52
      ? { x0: 0.49, x1: 0.95, isTwoCol: true }
      : { x0: 0.05, x1: 0.51, isTwoCol: true };
  }

  private _toggleSmartColumnZoom(
    pageNumber: number,
    clickNormX?: number,
    anchorClientY?: number
  ): void {
    const scrollEl = this._scrollEl;
    const pageEl = this._pageEls.get(pageNumber);
    if (!scrollEl || !pageEl) return;
    if (this._columnZoomActive) {
      this._columnZoomActive = false;
      this.setFitWidth(true);
      return;
    }
    const scRect = scrollEl.getBoundingClientRect();
    const pgRect = pageEl.getBoundingClientRect();
    const fitsViewportWidth =
      this._fitWidth || scrollEl.scrollWidth <= scrollEl.clientWidth + 24;
    const normX =
      typeof clickNormX === "number"
        ? clickNormX
        : fitsViewportWidth
          ? 0.25
          : pgRect.width > 0
            ? Math.max(
                0,
                Math.min(
                  1,
                  (scRect.left + scRect.width * 0.5 - pgRect.left) /
                    pgRect.width
                )
              )
            : 0.25;
    const { x0, x1, isTwoCol } = this._detectColumnBounds(pageNumber, normX);
    const baseW =
      this._pageBaseSizes.get(pageNumber)?.width ||
      (pgRect.width > 0 && this._scale > 0 ? pgRect.width / this._scale : 612);
    const colFrac = Math.max(0.28, Math.min(0.95, x1 - x0));
    const availW = Math.max(240, scrollEl.clientWidth - 28);
    const fitWidthScale = this._recomputeFitWidthScale();
    const targetScale = computeSmartColumnZoomScale({
      isTwoCol,
      colFrac,
      baseW,
      availW,
      fitWidthScale,
    });
    const colCenterNormX = (x0 + x1) * 0.5;
    const anchorClientX = pgRect.left + pgRect.width * colCenterNormX;
    this._fitWidth = false;
    this._fitWidthBtn?.toggleClass("is-active", false);
    this._columnZoomActive = true;
    this._setScaleAnchored(
      targetScale,
      anchorClientX,
      anchorClientY ?? scRect.top + scRect.height * 0.45,
      false
    );
    // Center the focused column horizontally inside the scroll viewport
    const nextPgRect = pageEl.getBoundingClientRect();
    const nextScRect = scrollEl.getBoundingClientRect();
    const colCenterInScroll =
      scrollEl.scrollLeft +
      (nextPgRect.left - nextScRect.left) +
      nextPgRect.width * colCenterNormX;
    scrollEl.scrollLeft = Math.max(
      0,
      Math.round(colCenterInScroll - scrollEl.clientWidth * 0.5)
    );
  }

  private _checkHiResTileProximity(): void {
    const scrollEl = this._scrollEl;
    if (
      !scrollEl ||
      this._scale < 1.85 ||
      this._zoomBurstAnchor ||
      this._surfaceMode === "reconstruct"
    ) {
      return;
    }
    const scRect = scrollEl.getBoundingClientRect();
    if (scRect.width <= 0 || scRect.height <= 0) return;
    const { visible } = this._getVisiblePageRange();
    const pages = (visible.length ? visible : [this._currentPage || 1]).slice(
      0,
      2
    );
    const margin = 64;
    for (const p of pages) {
      const pageEl = this._pageEls.get(p);
      if (!pageEl) continue;
      const rec = this._hiTiles.get(p);
      if (!rec || !rec.el.isConnected) {
        this._scheduleHiResTile(24);
        return;
      }
      const pgRect = pageEl.getBoundingClientRect();
      const needL = Math.max(0, Math.floor(scRect.left - pgRect.left));
      const needT = Math.max(0, Math.floor(scRect.top - pgRect.top));
      const needR = Math.min(
        Math.ceil(pgRect.width),
        Math.ceil(scRect.right - pgRect.left)
      );
      const needB = Math.min(
        Math.ceil(pgRect.height),
        Math.ceil(scRect.bottom - pgRect.top)
      );
      const nearL = needL > 0 && needL < rec.l + margin;
      const nearT = needT > 0 && needT < rec.t + margin;
      const nearR = needR < Math.ceil(pgRect.width) && needR > rec.r - margin;
      const nearB = needB < Math.ceil(pgRect.height) && needB > rec.b - margin;
      if (nearL || nearT || nearR || nearB) {
        this._scheduleHiResTile(24);
        return;
      }
    }
  }

  private _scheduleHiResTile(delayMs = 80): void {
    if (this._hiTileTimer) {
      clearTimeout(this._hiTileTimer);
      this._hiTileTimer = null;
    }
    if (
      this._scale < 1.85 ||
      this._zoomBurstAnchor ||
      this._surfaceMode === "reconstruct" ||
      !this._scrollEl ||
      !this._doc
    ) {
      this._clearHiResTile();
      return;
    }
    const gen = this._zoomGen;
    this._hiTileTimer = setTimeout(() => {
      this._hiTileTimer = null;
      if (gen !== this._zoomGen || this._zoomBurstAnchor) return;
      void this._renderHiResTile();
    }, delayMs);
  }

  private async _renderHiResTile(): Promise<void> {
    const scrollEl = this._scrollEl;
    if (
      !scrollEl ||
      !this._doc ||
      this._scale < 1.85 ||
      this._zoomBurstAnchor ||
      this._surfaceMode === "reconstruct" ||
      this._domDoc().hidden
    ) {
      return;
    }
    const scRect = scrollEl.getBoundingClientRect();
    if (scRect.width <= 0 || scRect.height <= 0) return;

    const { visible } = this._getVisiblePageRange();
    const targetPages = (
      visible.length ? visible : [this._currentPage || 1]
    ).slice(0, 2);
    const keepSet = new Set(targetPages);
    for (const [p, rec] of Array.from(this._hiTiles.entries())) {
      if (!keepSet.has(p)) {
        rec.el.width = 0;
        rec.el.height = 0;
        rec.el.remove();
        this._hiTiles.delete(p);
      }
    }

    const startScale = this._scale;
    const startGen = this._zoomGen;
    const mode = this._liveTrans.getMode();
    const isTrans = mode === "translated" && this._liveTrans.hasLoadedDoc();
    const pad = 260;
    const maxTilePx = 3_000_000;

    const mountTile = (
      pageEl: HTMLElement,
      pageNumber: number,
      tile: HTMLCanvasElement,
      recKey: string,
      l: number,
      t: number,
      r: number,
      b: number
    ) => {
      tile.className = isTrans
        ? "pf-pdf-hi-tile is-trans-tile"
        : "pf-pdf-hi-tile";
      tile.setAttribute("data-pf-testid", "pdf-hi-res-tile");
      tile.setAttribute("data-page-number", String(pageNumber));
      tile.style.left = `${l}px`;
      tile.style.top = `${t}px`;
      tile.style.width = `${r - l}px`;
      tile.style.height = `${b - t}px`;
      // Atomic swap: mount new crisp tile BEFORE removing previous tile (zero flash)
      const anchor =
        pageEl.querySelector(".pf-pdf-text-layer") ??
        pageEl.querySelector(".pf-pdf-overlay-layer");
      if (anchor) pageEl.insertBefore(tile, anchor);
      else pageEl.appendChild(tile);
      const prev = this._hiTiles.get(pageNumber);
      if (prev && prev.el !== tile) {
        prev.el.width = prev.el.height = 0;
        prev.el.remove();
      }
      this._hiTiles.set(pageNumber, { el: tile, key: recKey, l, t, r, b });
    };

    for (const pageNumber of targetPages) {
      const pageEl = this._pageEls.get(pageNumber);
      if (!pageEl || !pageEl.isConnected) continue;
      const pgRect = pageEl.getBoundingClientRect();
      if (pgRect.width <= 0 || pgRect.height <= 0) continue;

      const visL = Math.max(0, Math.floor(scRect.left - pgRect.left - pad));
      const visT = Math.max(0, Math.floor(scRect.top - pgRect.top - pad));
      const visR = Math.min(
        Math.ceil(pgRect.width),
        Math.ceil(scRect.right - pgRect.left + pad)
      );
      const visB = Math.min(
        Math.ceil(pgRect.height),
        Math.ceil(scRect.bottom - pgRect.top + pad)
      );
      const tileW = visR - visL;
      const tileH = visB - visT;
      if (tileW < 32 || tileH < 32) continue;

      const scaleKey = `${startScale.toFixed(3)}:${isTrans ? "t" : "s"}:${this._readingTheme}`;
      const key = `${pageNumber}@${scaleKey}:${visL},${visT},${tileW},${tileH}`;
      const existing = this._hiTiles.get(pageNumber);
      if (existing && existing.key === key && existing.el.isConnected) continue;

      const needL = Math.max(0, Math.floor(scRect.left - pgRect.left));
      const needT = Math.max(0, Math.floor(scRect.top - pgRect.top));
      const needR = Math.min(
        Math.ceil(pgRect.width),
        Math.ceil(scRect.right - pgRect.left)
      );
      const needB = Math.min(
        Math.ceil(pgRect.height),
        Math.ceil(scRect.bottom - pgRect.top)
      );

      // Fast-path LRU containment hit (<0.5ms, zero PDF.js re-rasterization!)
      let lruHit:
        | [string, NonNullable<ReturnType<typeof this._hiTileLru.get>>]
        | null = null;
      for (const entry of this._hiTileLru.entries()) {
        const v = entry[1];
        if (
          v.page === pageNumber &&
          v.scaleKey === scaleKey &&
          v.l <= needL &&
          v.t <= needT &&
          v.r >= needR &&
          v.b >= needB
        ) {
          lruHit = entry;
          break;
        }
      }
      if (lruHit) {
        const [k, v] = lruHit;
        this._tileCacheHits += 1;
        this._hiTileLru.delete(k);
        this._hiTileLru.set(k, v);
        const tile = this._domDoc().createElement("canvas");
        tile.width = v.pxW;
        tile.height = v.pxH;
        const bctx = tile.getContext("2d", { alpha: false });
        if (bctx) {
          bctx.drawImage(v.bmp as CanvasImageSource, 0, 0);
          mountTile(pageEl, pageNumber, tile, k, v.l, v.t, v.r, v.b);
          continue;
        }
      }

      if (this._hiTileTask) {
        try {
          this._hiTileTask.cancel();
        } catch {
          // Ignore
        }
        this._hiTileTask = null;
      }

      const pdfPage = isTrans
        ? await this._liveTrans.getTranslatedPage(pageNumber)
        : await this._doc.getPage(pageNumber).catch(() => null);
      if (
        !pdfPage ||
        startGen !== this._zoomGen ||
        Math.abs(this._scale - startScale) > 0.001 ||
        this._zoomBurstAnchor
      ) {
        return;
      }

      const viewport = pdfPage.getViewport({ scale: startScale });
      const rawDpr = Math.min(this._domWin().devicePixelRatio || 1, 2);
      const budgetDpr = Math.sqrt(maxTilePx / Math.max(1, tileW * tileH));
      const dpr = Math.max(0.75, Math.min(rawDpr, budgetDpr));
      const pxW = Math.max(1, Math.floor(tileW * dpr));
      const pxH = Math.max(1, Math.floor(tileH * dpr));

      const useOffscreen =
        this._readingTheme !== "dark" &&
        typeof OffscreenCanvas !== "undefined" &&
        typeof OffscreenCanvas.prototype.transferToImageBitmap === "function";
      const workCanvas: HTMLCanvasElement | OffscreenCanvas = useOffscreen
        ? new OffscreenCanvas(pxW, pxH)
        : this._domDoc().createElement("canvas");
      if (!useOffscreen) {
        (workCanvas as HTMLCanvasElement).width = pxW;
        (workCanvas as HTMLCanvasElement).height = pxH;
      }

      const ctx = workCanvas.getContext("2d", {
        alpha: false,
        willReadFrequently: this._readingTheme === "dark",
      }) as CanvasRenderingContext2D | null;
      if (!ctx) continue;
      // Pre-fill opaque backing store white under identity transform, then pass
      // PDF.js's native `transform` matrix so beginDrawing fills 100% of the tile
      // white instead of only [0..pxH] in shifted coordinates (prevents black halves).
      ctx.setTransform?.(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, pxW, pxH);
      const renderTask = pdfPage.render({
        canvasContext: ctx,
        viewport: viewport as never,
        transform: [dpr, 0, 0, dpr, -visL * dpr, -visT * dpr],
      });
      const handle = {
        cancel: () => {
          try {
            renderTask?.cancel?.();
          } catch {
            // Ignore
          }
        },
      };
      this._hiTileTask = handle;
      try {
        await renderTask.promise;
      } catch {
        workCanvas.width = workCanvas.height = 0;
        return;
      } finally {
        if (this._hiTileTask === handle) this._hiTileTask = null;
      }

      if (
        startGen !== this._zoomGen ||
        Math.abs(this._scale - startScale) > 0.001 ||
        this._zoomBurstAnchor ||
        !pageEl.isConnected
      ) {
        workCanvas.width = workCanvas.height = 0;
        return;
      }
      if (this._readingTheme === "dark" && !useOffscreen) {
        const vpW = Math.max(1, viewport.width || pgRect.width);
        const vpH = Math.max(1, viewport.height || pgRect.height);
        const tileNormRect: [number, number, number, number] = [
          Math.max(0, Math.min(1, visL / vpW)),
          Math.max(0, Math.min(1, visT / vpH)),
          Math.max(0, Math.min(1, visR / vpW)),
          Math.max(0, Math.min(1, visB / vpH)),
        ];
        const baseCanvas = pageEl.querySelector<HTMLCanvasElement>(
          isTrans ? ".pf-trans-pdf-canvas" : ".pf-pdf-canvas"
        );
        if (baseCanvas?.dataset.pfDarkMode === "preserved") {
          (workCanvas as HTMLCanvasElement).dataset.pfDarkMode = "preserved";
        } else {
          const tileImageRects = isTrans
            ? await this._liveTrans.ensureTranslatedPageImageRects(
                pageNumber,
                pdfPage as never
              )
            : this._pageImageRects.get(pageNumber);
          if (
            startGen !== this._zoomGen ||
            Math.abs(this._scale - startScale) > 0.001 ||
            this._zoomBurstAnchor ||
            !pageEl.isConnected
          ) {
            workCanvas.width = workCanvas.height = 0;
            return;
          }
          applyOklabDarkModeToCanvas(workCanvas as HTMLCanvasElement, {
            imageRects: tileImageRects,
            preserveRects: this._getDarkPreserveRects(pageNumber),
            tileNormRect,
            forceTransform: baseCanvas?.dataset.pfDarkMode === "oklab",
            preserveEmbeddedPhotos: true,
          });
        }
      }

      let tile: HTMLCanvasElement;
      if (useOffscreen) {
        const bmp = (workCanvas as OffscreenCanvas).transferToImageBitmap();
        tile = this._domDoc().createElement("canvas");
        tile.width = pxW;
        tile.height = pxH;
        const dctx = tile.getContext("2d", { alpha: false });
        if (!dctx) {
          bmp.close();
          continue;
        }
        dctx.drawImage(bmp, 0, 0);
        this._putHiTileLru(key, {
          page: pageNumber,
          scaleKey,
          l: visL,
          t: visT,
          r: visR,
          b: visB,
          pxW,
          pxH,
          bmp,
        });
      } else {
        tile = workCanvas as HTMLCanvasElement;
        if (typeof createImageBitmap === "function") {
          void createImageBitmap(tile)
            .then((bmp) => {
              if (this._zoomGen === startGen) {
                this._putHiTileLru(key, {
                  page: pageNumber,
                  scaleKey,
                  l: visL,
                  t: visT,
                  r: visR,
                  b: visB,
                  pxW,
                  pxH,
                  bmp,
                });
              } else {
                bmp.close();
              }
            })
            .catch(() => {});
        }
      }
      mountTile(pageEl, pageNumber, tile, key, visL, visT, visR, visB);
    }
  }

  private _syncZoomAndRerender(): void {
    this._setScaleAnchored(this._scale, undefined, undefined, false);
  }

  private _getSelectionData(): {
    pageEl: HTMLElement;
    pageNumber: number;
    rects: number[][];
    exactText: string;
  } | null {
    if (this._activeSelection && this._activeSelection.exactText.trim()) {
      return this._activeSelection;
    }
    const sel = this._domWin().getSelection();
    if (!sel || sel.isCollapsed) return null;
    const exactText = sel.toString().trim();
    if (!exactText) return null;
    const range = sel.getRangeAt(0);
    const anchor = range.commonAncestorContainer;
    const anchorEl =
      anchor.nodeType === 1 ? (anchor as HTMLElement) : anchor.parentElement;
    const pageEl = anchorEl?.closest?.(".pf-pdf-page") as HTMLElement | null;
    if (!pageEl) return null;
    const pageNumber = Number(pageEl.getAttribute("data-page-number") || 1);
    const pr = pageEl.getBoundingClientRect();
    let boxes: number[][] = [];
    if (
      pr.width > 0 &&
      pr.height > 0 &&
      typeof range.getClientRects === "function"
    ) {
      boxes = normalizeSelectionRects(Array.from(range.getClientRects()), pr);
    }
    if (boxes.length === 0) {
      boxes = [[0.1, 0.15, 0.85, 0.2]];
    }
    return { pageEl, pageNumber, rects: boxes, exactText };
  }

  private _clearVisualSelection(): void {
    this._activeSelection = null;
    for (const pageEl of this._pageEls.values()) {
      const tl = pageEl.querySelector(".pf-pdf-text-layer");
      if (tl) tl.textContent = "";
    }
    try {
      this._domWin().getSelection()?.removeAllRanges();
    } catch {
      // JSDOM selection clearing fallback
    }
  }

  private _renderVisualSelectionRects(
    pageEl: HTMLElement,
    pageNumber: number,
    rects: number[][],
    exactText: string
  ): void {
    for (const [p, pEl] of this._pageEls.entries()) {
      if (p !== pageNumber) {
        const otherLayer = pEl.querySelector(".pf-pdf-text-layer");
        if (otherLayer) otherLayer.textContent = "";
      }
    }
    const tl = pageEl.querySelector(".pf-pdf-text-layer") as HTMLElement | null;
    if (tl) {
      tl.textContent = "";
      const doc = this._domDoc();
      const frag = doc.createDocumentFragment();
      for (const r of rects) {
        const div = doc.createElement("div");
        div.className = "pf-pdf-sel-rect";
        div.style.left = `${(r[0] * 100).toFixed(3)}%`;
        div.style.top = `${(r[1] * 100).toFixed(3)}%`;
        div.style.width = `${Math.max(0.2, (r[2] - r[0]) * 100).toFixed(3)}%`;
        div.style.height = `${Math.max(0.4, (r[3] - r[1]) * 100).toFixed(3)}%`;
        frag.appendChild(div);
      }
      tl.appendChild(frag);
    }
    this._activeSelection = exactText
      ? { pageEl, pageNumber, rects, exactText }
      : null;
  }

  private async _handleSplitHighlightClick(): Promise<void> {
    const selData = this._getSelectionData();
    if (selData) {
      await this._commitQuickTextMarkup(selData);
      this._clearVisualSelection();
      return;
    }
    this._activeTool = "select";
    this._continuousHighlight = !this._continuousHighlight;
    this._syncChromeState();
  }

  private async _commitQuickTextMarkup(
    selData: {
      pageNumber: number;
      rects: number[][];
      exactText: string;
    },
    colorOverride?: AnnotationColor,
    kindOverride?: HighlightKind
  ): Promise<void> {
    const key = this._state.paperKey;
    if (!key) return;
    try {
      const kind = kindOverride ?? this._highlightKind;
      const saved = await this.plugin.getClient().addAnnotation(key, {
        page: selData.pageNumber,
        rects: selData.rects,
        kind,
        color: colorOverride ?? this._highlightColor,
        intent: "general",
        exact_text: normalizeQuoteText(selData.exactText),
        comment: "",
        style: this._activeTextAnchorStyle(kind),
      });
      this._annotations.push(saved);
      this._pushUndo({
        type: "create",
        annId: saved.ann_id,
        page: saved.page ?? selData.pageNumber,
      });
      this._refreshOverlays(saved.page ?? selData.pageNumber);
      this._renderSidebarBody();
      this.dismissErrorPill();
    } catch (err) {
      this.showErrorPill(formatHumanError(err), {
        onRetry: () =>
          this._commitQuickTextMarkup(selData, colorOverride, kindOverride),
      });
    }
  }

  /**
   * Position a `position: fixed` dropdown menu anchored to `anchorEl` while
   * compensating for any ancestor containing block (e.g. Obsidian's
   * `.workspace-leaf` starting above `.view-content`). Measures the true
   * fixed origin directly with animation/transform temporarily suppressed,
   * and falls back to `this.contentEl` bounds in non-layout test DOMs.
   */
  private _positionFixedMenuInRoot(
    menu: HTMLElement,
    anchorEl: HTMLElement
  ): void {
    const rect = anchorEl.getBoundingClientRect();
    if (!(rect.width > 0)) return;
    const win = this._domWin();
    const vw = win.innerWidth || 1200;
    const vh = win.innerHeight || 800;
    const root = this.contentEl;
    const rootRect = root?.getBoundingClientRect?.();
    const hasRootBox = Boolean(
      root && rootRect && rootRect.width > 0 && rootRect.height > 0
    );

    // Probe true `position: fixed` containing-block origin in laid-out DOMs.
    const setDyn = (prop: string, val: string) => {
      if (val) menu.style.setProperty(prop, val);
      else menu.style.removeProperty(prop);
    };
    const prevAnim = menu.style.getPropertyValue("animation");
    const prevTransform = menu.style.getPropertyValue("transform");
    const zeroPx = `${0}px`;
    const noneVal = "none";
    setDyn("animation", noneVal);
    setDyn("transform", noneVal);
    setDyn("top", zeroPx);
    setDyn("left", zeroPx);
    menu.style.removeProperty("right");
    const probe = menu.getBoundingClientRect();
    const hasRealProbe = probe.width > 0 && probe.height > 0;

    let originLeft = 0;
    let originTop = 0;
    let originRight = vw;
    let originBottom = vh;
    if (hasRealProbe) {
      originLeft = probe.left;
      originTop = probe.top;
      if (hasRootBox) {
        originRight = rootRect!.right;
        originBottom = rootRect!.bottom;
      }
    } else if (hasRootBox) {
      originLeft = rootRect!.left;
      originTop = rootRect!.top;
      originRight = rootRect!.right;
      originBottom = rootRect!.bottom;
    }

    const minLeft = Math.max(8, originLeft + 8);
    const maxRight = Math.min(vw - 8, originRight - 8);
    const minTop = Math.max(8, hasRootBox ? rootRect!.top + 8 : originTop + 8);
    const maxBottom = Math.min(vh - 8, originBottom - 8);
    const maxAvailW = Math.max(176, Math.round(maxRight - minLeft));

    menu.style.setProperty("max-width", `${maxAvailW}px`);

    const menuH = (hasRealProbe ? probe.height : menu.offsetHeight) || 160;
    let desiredTop = rect.bottom + 6;
    if (desiredTop + menuH > maxBottom && rect.top - 6 - menuH >= minTop) {
      desiredTop = rect.top - 6 - menuH;
    }
    desiredTop = Math.max(minTop, Math.min(desiredTop, maxBottom - 40));
    menu.style.setProperty("top", `${Math.round(desiredTop - originTop)}px`);

    const menuW = hasRealProbe ? probe.width : menu.offsetWidth;
    if (menuW > 0) {
      const clampedW = Math.min(menuW, maxAvailW);
      let desiredLeft = rect.right - clampedW;
      desiredLeft = Math.max(
        minLeft,
        Math.min(desiredLeft, maxRight - clampedW)
      );
      menu.style.setProperty(
        "left",
        `${Math.round(desiredLeft - originLeft)}px`
      );
      menu.style.removeProperty("right");
    } else {
      const rightFromOrigin = Math.round(originRight - rect.right);
      menu.style.removeProperty("left");
      menu.style.setProperty(
        "right",
        `${Math.max(8, Math.min(rightFromOrigin, Math.max(8, Math.round(originRight - minLeft - 176))))}px`
      );
    }

    // Restore animation/transform cleanly for pop-in motion.
    if (prevAnim) menu.style.setProperty("animation", prevAnim);
    else menu.style.removeProperty("animation");
    if (prevTransform) menu.style.setProperty("transform", prevTransform);
    else menu.style.removeProperty("transform");
  }

  private _toggleHighlightDropdown(anchorEl: HTMLElement): void {
    if (this._highlightMenuEl) {
      this._closeHighlightDropdown(true);
      return;
    }
    const doc = this._domDoc();
    const activeEl = doc.activeElement;
    this._highlightPrevFocus =
      activeEl instanceof HTMLElement &&
      this.contentEl?.contains(activeEl) &&
      activeEl !== this.contentEl
        ? activeEl
        : (anchorEl.querySelector<HTMLElement>("button") ?? anchorEl);
    const menu = this.contentEl.createDiv({
      cls: "pf-pdf-highlight-dropdown",
      attr: { "data-pf-testid": "pdf-highlight-dropdown" },
    });
    this._highlightMenuEl = menu;
    this._ensureFallbackEscListener();
    this._getLayerStack()?.register(
      `${this._layerPrefix}:highlight-menu`,
      () => {
        this._closeHighlightDropdown(true);
      },
      { priority: LAYER_PRIORITY.popover, element: menu }
    );
    const onOutsidePointerDown = (ev: Event) => {
      const target = ev.target as Node | null;
      if (target && (menu.contains(target) || anchorEl.contains(target))) {
        return;
      }
      this._closeHighlightDropdown(true);
    };
    doc.addEventListener("pointerdown", onOutsidePointerDown);
    this._highlightOutsideCleanup = () => {
      doc.removeEventListener("pointerdown", onOutsidePointerDown);
    };

    const swatchRow = menu.createDiv({ cls: "pf-pdf-dropdown-swatches" });
    for (const sw of PREVIEW_HIGHLIGHT_SWATCHES) {
      const btn = swatchRow.createEl("button", {
        cls: `pf-pdf-swatch${
          this._highlightKind === "highlight" && this._highlightColor === sw.id
            ? " is-selected"
            : ""
        }`,
        type: "button",
        attr: {
          "data-color": sw.id,
          "aria-label": lbl(sw.zh, sw.en),
          title: lbl(sw.zh, sw.en),
        },
      });
      btn.style.background = sw.hex;
      btn.addEventListener("click", () => {
        this._highlightKind = "highlight";
        this._highlightColor = sw.id;
        this._reconstructReader.setHighlightColor(sw.id);
        this._closeHighlightDropdown(true);
        this._syncChromeState();
        const sel = this._getSelectionData();
        if (sel) {
          void this._commitQuickTextMarkup(sel);
        }
      });
    }

    menu.createDiv({ cls: "pf-pdf-menu-divider" });

    const addStyleRow = (
      kind: HighlightKind,
      icon: PfIconName,
      text: string,
      testid: string
    ) => {
      const row = menu.createEl("button", {
        cls: `pf-pdf-menu-item${this._highlightKind === kind ? " is-selected" : ""}`,
        type: "button",
        attr: { "data-pf-testid": testid },
      });
      const ic = row.createEl("span", { cls: "pf-pdf-menu-ic" });
      setPfIcon(ic, icon, 14);
      row.createEl("span", { text });
      row.addEventListener("click", () => {
        this._highlightKind = kind;
        this._closeHighlightDropdown(true);
        this._syncChromeState();
        const sel = this._getSelectionData();
        if (sel) {
          void this._commitQuickTextMarkup(sel);
        }
      });
    };

    addStyleRow(
      "underline",
      "underline",
      t("pdf_style_underline") || "Underline",
      "pdf-menu-underline"
    );
    addStyleRow(
      "strikethrough",
      "strikethrough",
      t("pdf_style_strikethrough") || "Strikethrough",
      "pdf-menu-strikethrough"
    );

    menu.createDiv({ cls: "pf-pdf-menu-divider" });

    const noteItem = menu.createEl("button", {
      cls: "pf-pdf-menu-item",
      type: "button",
    });
    setPfIcon(
      noteItem.createEl("span", { cls: "pf-pdf-menu-ic" }),
      "sticky-note",
      14
    );
    noteItem.createEl("span", { text: t("pdf_add_note") || "Add Note" });
    noteItem.addEventListener("click", () => {
      this._closeHighlightDropdown(false);
      const sel = this._getSelectionData();
      const targetPageEl = sel?.pageEl ?? this._pageEls.get(this._currentPage);
      if (targetPageEl) {
        this._openCreatePopover({
          anchorEl: targetPageEl,
          page: sel?.pageNumber ?? this._currentPage,
          rects: sel?.rects ?? [[0.12, 0.16, 0.52, 0.2]],
          kind: sel ? this._highlightKind : "note",
          exactText: sel?.exactText ?? "",
        });
      }
    });

    this._positionFixedMenuInRoot(menu, anchorEl);
    menu.querySelector<HTMLButtonElement>("button")?.focus?.();
  }

  private _toggleOverflowMenu(anchorEl: HTMLElement): void {
    if (this._overflowMenuEl) {
      this._closeOverflowMenu(true);
      return;
    }
    const doc = this._domDoc();
    this._overflowPrevFocus = anchorEl;
    const menu = this.contentEl.createDiv({
      cls: "pf-pdf-highlight-dropdown pf-pdf-overflow-menu",
      attr: {
        role: "menu",
        "data-pf-testid": "pdf-overflow-menu",
        "aria-label": lbl("更多工具", "More tools"),
      },
    });
    this._overflowMenuEl = menu;
    anchorEl.setAttribute("aria-expanded", "true");
    this._ensureFallbackEscListener();
    this._getLayerStack()?.register(
      `${this._layerPrefix}:overflow-menu`,
      () => {
        this._closeOverflowMenu(true);
      },
      { priority: LAYER_PRIORITY.popover, element: menu }
    );
    const onOutsidePointerDown = (ev: Event) => {
      const target = ev.target as Node | null;
      if (target && (menu.contains(target) || anchorEl.contains(target))) {
        return;
      }
      this._closeOverflowMenu(true);
    };
    doc.addEventListener("pointerdown", onOutsidePointerDown);
    this._overflowOutsideCleanup = () => {
      doc.removeEventListener("pointerdown", onOutsidePointerDown);
    };

    const addRow = (
      icon: PfIconName,
      label: string,
      testid: string,
      onClick: () => void,
      active = false,
      restoreFocus = true,
      shortcut?: ReadonlyArray<string>
    ) => {
      const row = menu.createEl("button", {
        cls: `pf-pdf-menu-item${active ? " is-selected" : ""}`,
        type: "button",
        attr: { role: "menuitem", "data-pf-testid": testid },
      });
      const ic = row.createEl("span", { cls: "pf-pdf-menu-ic" });
      setPfIcon(ic, icon, 14);
      row.createEl("span", { text: label });
      if (shortcut && shortcut.length > 0) {
        const kbdWrap = row.createEl("span", { cls: "pf-pdf-menu-kbd" });
        for (const key of shortcut) {
          kbdWrap.createEl("kbd", { cls: "pf-kbd", text: key });
        }
      }
      row.addEventListener("click", () => {
        this._closeOverflowMenu(restoreFocus);
        onClick();
      });
    };

    const isReconstruct = this._surfaceMode === "reconstruct";
    addRow(
      this._readingTheme === "dark"
        ? "moon"
        : this._readingTheme === "sepia"
          ? "book-open"
          : "sun",
      lbl("切换阅读主题", "Cycle reading theme"),
      "pdf-overflow-theme",
      () => this._cycleReadingTheme(),
      this._readingTheme !== "paper",
      true,
      ["T"]
    );
    if (!isReconstruct) {
      addRow(
        "maximize-2",
        lbl(
          `重置缩放 100%（当前 ${Math.round(this._scale * 100)}%）`,
          `Reset zoom 100% (${Math.round(this._scale * 100)}%)`
        ),
        "pdf-overflow-zoom-reset",
        () => {
          this._fitWidth = false;
          this._columnZoomActive = false;
          this._setScaleAnchored(1.0, undefined, undefined, false);
        },
        Math.abs(this._scale - 1.0) < 0.01,
        true,
        ["0"]
      );
      addRow(
        "pen-tool",
        t("pdf_markup_toggle") || lbl("标记工具栏", "Markup Toolbar"),
        "pdf-overflow-markup",
        () => {
          this._markupOpen = !this._markupOpen;
          if (!this._markupOpen) this._activeTool = "select";
          this._syncChromeState();
        },
        this._markupOpen
      );
      addRow(
        "sparkles",
        t("pdf_ai_layer_toggle") || lbl("AI 导读图层", "AI Guide"),
        "pdf-overflow-ai-layer",
        () => {
          this._showAgentLayer = !this._showAgentLayer;
          this._syncChromeState();
          this._refreshOverlays();
          this._renderSidebarBody();
        },
        this._showAgentLayer
      );
      addRow(
        "panel-right",
        t("pdf_margin_rail_toggle") || lbl("页边批注栏", "Margin Notes"),
        "pdf-overflow-margin",
        () => {
          this._showMarginRail = !this._showMarginRail;
          this._syncChromeState();
          this._refreshOverlays();
        },
        this._showMarginRail
      );
      if (this._hasPdfDoc) {
        addRow(
          "refresh-cw",
          lbl("强制重译本篇译文", "Force re-translate"),
          "pdf-overflow-retranslate",
          () => this.requestRetranslate()
        );
      }
      addRow(
        "search",
        t("pdf_search_placeholder") || lbl("搜索全文", "Search PDF"),
        "pdf-overflow-search",
        () => {
          this._openAndFocusSearch();
        },
        false,
        false,
        ["Ctrl", "F"]
      );
    }
    addRow(
      "columns-2",
      t("pdf_open_note_split") || lbl("并排打开笔记", "Open Note Beside PDF"),
      "pdf-overflow-note",
      () => {
        void this._openNoteSideBySide();
      }
    );

    this._positionFixedMenuInRoot(menu, anchorEl);
    menu.querySelector<HTMLButtonElement>("button")?.focus?.();
  }

  private async _openNoteSideBySide(): Promise<void> {
    const noteRel = this._ctx?.note_rel_path;
    const key = this._state?.paperKey;
    if (!noteRel && !key) {
      pfNotify(
        this.plugin,
        t("paper_note_missing") || "Reading note path unavailable."
      );
      return;
    }
    await openVaultFileSafely(this.app, {
      filePath: noteRel,
      zoteroKey: key,
      mod: "split",
    });
  }

  private async _mountPages(): Promise<void> {
    if (!this._doc || !this._scrollEl) return;
    if (this._observer) {
      this._observer.disconnect();
      this._observer = null;
    }
    if (this._scrollHandler) {
      this._scrollEl.removeEventListener("scroll", this._scrollHandler);
      this._scrollHandler = null;
    }
    this._cancelAllRenderTasks();
    this._renderedPages.clear();
    this._pageRenderedScale.clear();
    this._pageOverlayVer.clear();
    this._annsByPage.clear();
    this._annsByPageVer = -1;
    this._searchHighlightedPages.clear();
    this._searchMatchesByPage.clear();
    this._renderingPages.clear();
    this._clearHiResTile();
    this._columnZoomActive = false;
    this._pageEls.clear();
    this._pageTextModels.clear();
    this._transPageTextModels.clear();
    this._transPageTextModelKey = "";
    this._transPageTextPending.clear();
    this._activeSelection = null;
    this._scrollEl.empty();

    const totalPages = this._doc.numPages;
    const firstPage = await this._doc.getPage(1);
    const unscaledVp = firstPage.getViewport({ scale: 1 });
    if (unscaledVp?.width > 100) {
      this._firstPageBaseWidth = unscaledVp.width;
    }
    if (unscaledVp?.height > 100) {
      this._firstPageBaseHeight = unscaledVp.height;
    }
    this._pageBaseSizes.clear();
    this._pageImageRects.clear();
    const availW = (this._scrollEl?.clientWidth || 0) - 16;
    if (
      !this._fitWidth &&
      availW > 180 &&
      this._firstPageBaseWidth * this._scale > availW
    ) {
      this._fitWidth = true;
      this._fitWidthBtn?.classList.toggle("is-active", true);
    }
    if (this._fitWidth && this._scrollEl) {
      this._scale = this._recomputeFitWidthScale();
      if (this._zoomLabelEl) {
        this._zoomLabelEl.setText(`${Math.round(this._scale * 100)}%`);
      }
    }
    this._committedScale = this._scale;
    const defaultVp = firstPage.getViewport({ scale: this._scale });
    const estW = Math.max(300, Math.round(defaultVp.width));
    const estH = Math.max(400, Math.round(defaultVp.height));

    const stage = this._scrollEl.createDiv({ cls: "pf-pdf-pages-stage" });
    this._pagesStageEl = stage;

    for (let p = 1; p <= totalPages; p++) {
      const wrap = stage.createDiv({
        cls: "pf-pdf-page",
        attr: { "data-page-number": String(p) },
      });
      wrap.style.width = `${estW}px`;
      wrap.style.height = `${estH}px`;
      wrap.createDiv({
        cls: "pf-pdf-text-layer",
        attr: { "data-pf-testid": "pdf-selection-layer" },
      });
      wrap.createDiv({ cls: "pf-pdf-overlay-layer" });
      this._pageEls.set(p, wrap);
      this._attachPageInteractions(wrap, p);
    }

    this._lastScrollTop = this._scrollEl.scrollTop;
    this._lastScrollTs = performance.now();
    this._scrollHandler = () => {
      if (!this._scrollEl || this._zoomBurstAnchor) return;
      if (
        performance.now() < this._suppressScrollUntilTs &&
        Math.abs(this._scrollEl.scrollTop - this._lastScrollTop) <= 2
      ) {
        this._lastScrollTop = this._scrollEl.scrollTop;
        this._lastScrollTs = performance.now();
        return;
      }
      const now = performance.now();
      const top = this._scrollEl.scrollTop;
      const dt = Math.max(1, now - this._lastScrollTs);
      const dy = top - this._lastScrollTop;
      if (dy !== 0) {
        this._scrollDirection = dy > 0 ? 1 : -1;
      }
      const velocity = Math.abs(dy) / dt;
      this._lastScrollTop = top;
      this._lastScrollTs = now;

      this._updateVisiblePageState();

      if (velocity >= PaperForgePdfView.FAST_SCROLL_VELOCITY_PX_MS) {
        this._isFastScrolling = true;
        if (!this._scrollDragTimer) {
          this._scrollDragTimer = setTimeout(() => {
            this._scrollDragTimer = null;
            this._updateVisiblePageState();
            this._scheduleVisibleRender(false);
          }, 140);
        }
      } else {
        this._isFastScrolling = false;
        if (this._scrollDragTimer) {
          clearTimeout(this._scrollDragTimer);
          this._scrollDragTimer = null;
        }
        this._scheduleVisibleRender(true);
        if (this._scale >= 1.85) this._checkHiResTileProximity();
      }

      if (this._scrollSettleTimer) {
        clearTimeout(this._scrollSettleTimer);
      }
      this._scrollSettleTimer = setTimeout(() => {
        this._scrollSettleTimer = null;
        if (this._scrollDragTimer) {
          clearTimeout(this._scrollDragTimer);
          this._scrollDragTimer = null;
        }
        this._isFastScrolling = false;
        const primary = this._updateVisiblePageState();
        this._scheduleVisibleRender(true);
        this._evictDistantCanvases(primary);
        if (this._scale >= 1.85) this._scheduleHiResTile(60);
      }, PaperForgePdfView.SCROLL_SETTLE_MS);
    };
    this._scrollEl.addEventListener("scroll", this._scrollHandler, {
      passive: true,
    });

    if (typeof IntersectionObserver !== "undefined") {
      this._observer = new IntersectionObserver(
        (entries) => {
          if (this._zoomBurstAnchor) return;
          if (!entries.some((e) => e.isIntersecting)) return;
          const primary = this._updateVisiblePageState();
          if (!this._isFastScrolling) {
            this._scheduleVisibleRender(true);
            this._evictDistantCanvases(primary);
          }
        },
        {
          root: this._scrollEl,
          rootMargin: "300px 0px 300px 0px",
          threshold: [0, 0.05, 0.25, 0.5],
        }
      );
      this._pageEls.forEach((el) => this._observer?.observe(el));
    }

    const startPage = this._currentPage || 1;
    await this._ensurePageRendered(startPage);
    if (startPage + 1 <= totalPages) {
      await this._ensurePageRendered(startPage + 1);
    }
    if (
      this._pendingScrollRestore !== null &&
      this._scrollEl &&
      this._pendingScrollRestore > 0
    ) {
      this._scrollEl.scrollTop = this._pendingScrollRestore;
      this._pendingScrollRestore = null;
    }
    this._refreshOverlays();
    if (this._sidebarOpen && this._sidebarTab === "thumbs") {
      this._renderSidebarBody();
    }
  }

  private _evictPageCanvas(pageNumber: number): void {
    this._clearPlaceholderHold(pageNumber);
    this._cancelPageRenderTask(pageNumber);
    this._renderingPages.delete(pageNumber);
    const pageEl = this._pageEls.get(pageNumber);
    if (pageEl) {
      const canvas = pageEl.querySelector(
        ".pf-pdf-canvas"
      ) as HTMLCanvasElement | null;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.remove();
      }
      if (this._activeSelection?.pageNumber !== pageNumber) {
        const tl = pageEl.querySelector(
          ".pf-pdf-text-layer"
        ) as HTMLElement | null;
        tl?.empty();
      }
    }
    this._renderedPages.delete(pageNumber);
    this._pageRenderedScale.delete(pageNumber);
  }

  private _evictDistantCanvases(centerPage: number): void {
    for (const p of Array.from(this._renderTasks.keys())) {
      if (Math.abs(p - centerPage) > PaperForgePdfView.CANVAS_KEEP_RADIUS) {
        this._cancelPageRenderTask(p);
        this._renderingPages.delete(p);
      }
    }
    if (this._renderedPages.size <= PaperForgePdfView.MAX_RENDERED_CANVASES) {
      return;
    }
    for (const p of Array.from(this._renderedPages)) {
      if (Math.abs(p - centerPage) <= PaperForgePdfView.CANVAS_KEEP_RADIUS) {
        continue;
      }
      this._evictPageCanvas(p);
    }
  }

  private _releaseNonCurrentCanvases(): void {
    this._evictEpoch += 1;
    if (this._renderRafId !== null) {
      this._domWin().cancelAnimationFrame?.(this._renderRafId);
      this._renderRafId = null;
    }
    this._renderRafPending = false;
    if (this._scrollSettleTimer) {
      clearTimeout(this._scrollSettleTimer);
      this._scrollSettleTimer = null;
    }
    if (this._scrollDragTimer) {
      clearTimeout(this._scrollDragTimer);
      this._scrollDragTimer = null;
    }
    const keep = this._currentPage || 1;
    this._renderQueue = this._renderQueue.filter((item) => item === keep);
    for (const p of Array.from(this._renderTasks.keys())) {
      if (p !== keep) {
        this._cancelPageRenderTask(p);
        this._renderingPages.delete(p);
      }
    }
    for (const p of Array.from(this._pageEls.keys())) {
      if (p !== keep) {
        this._evictPageCanvas(p);
      }
    }
  }

  private _getVisiblePageRange(): { visible: number[]; primaryPage: number } {
    const scrollEl = this._scrollEl;
    const cur = Math.max(1, this._currentPage || 1);
    if (!scrollEl || this._pageEls.size === 0) {
      return { visible: [cur], primaryPage: cur };
    }
    const viewTop = scrollEl.scrollTop;
    const scRect = scrollEl.getBoundingClientRect?.();
    const hasRectGeom = Boolean(scRect && scRect.height > 0);
    const viewHeight = scrollEl.clientHeight || scRect?.height || 0;
    if (viewHeight <= 0 && !hasRectGeom) {
      // Unmounted / zero-height scroller (e.g. hidden tab or detached fixture):
      // avoid O(N) layout reads across every page.
      return { visible: [cur], primaryPage: cur };
    }
    const effViewH = viewHeight > 0 ? viewHeight : 800;
    const viewBottom = viewTop + effViewH;
    const viewMid = viewTop + effViewH / 2;
    const readPageGeom = (
      p: number
    ): { top: number; height: number } | null => {
      const el = this._pageEls.get(p);
      if (!el) return null;
      const elRect = hasRectGeom ? el.getBoundingClientRect?.() : null;
      const top =
        hasRectGeom && elRect && elRect.height > 0
          ? elRect.top - scRect!.top + viewTop
          : el.offsetTop;
      const height =
        (elRect && elRect.height > 0 ? elRect.height : 0) ||
        el.offsetHeight ||
        el.clientHeight ||
        0;
      return height > 0 ? { top, height } : null;
    };

    const maxP = this._doc?.numPages || this._pageEls.size;
    const seedP = Math.max(1, Math.min(maxP, cur));
    const seedGeom = readPageGeom(seedP);
    if (seedGeom) {
      const visible: number[] = [];
      let primaryPage = seedP;
      let bestOverlap = -1;
      let bestMidDist = Infinity;

      const consider = (p: number, top: number, height: number): boolean => {
        const bottom = top + height;
        const overlap = Math.min(viewBottom, bottom) - Math.max(viewTop, top);
        if (overlap > 0) {
          visible.push(p);
          if (viewMid >= top && viewMid <= bottom) {
            primaryPage = p;
            bestOverlap = Infinity;
          } else if (overlap > bestOverlap) {
            bestOverlap = overlap;
            primaryPage = p;
          }
          return true;
        }
        if (visible.length === 0) {
          const dist = Math.abs(top + height / 2 - viewMid);
          if (dist < bestMidDist) {
            bestMidDist = dist;
            primaryPage = p;
          }
        }
        return false;
      };

      const seedBottom = seedGeom.top + seedGeom.height;
      consider(seedP, seedGeom.top, seedGeom.height);
      if (seedGeom.top > viewTop) {
        for (let p = seedP - 1; p >= 1; p--) {
          const g = readPageGeom(p);
          if (!g) continue;
          const hit = consider(p, g.top, g.height);
          if (!hit && g.top + g.height < viewTop) break;
        }
      }
      if (seedBottom < viewBottom) {
        for (let p = seedP + 1; p <= maxP; p++) {
          const g = readPageGeom(p);
          if (!g) continue;
          const hit = consider(p, g.top, g.height);
          if (!hit && g.top > viewBottom) break;
        }
      }
      if (visible.length === 0) visible.push(primaryPage);
      else if (visible.length > 1) visible.sort((a, b) => a - b);
      return { visible, primaryPage };
    }

    const visible: number[] = [];
    let primaryPage = cur;
    let bestOverlap = -1;
    let bestMidDist = Infinity;

    for (const [p, el] of this._pageEls.entries()) {
      const elRect = hasRectGeom ? el.getBoundingClientRect?.() : null;
      const top =
        hasRectGeom && elRect && elRect.height > 0
          ? elRect.top - scRect!.top + viewTop
          : el.offsetTop;
      const height =
        (elRect && elRect.height > 0 ? elRect.height : 0) ||
        el.offsetHeight ||
        el.clientHeight ||
        0;
      if (height <= 0) continue;
      const bottom = top + height;
      const overlap = Math.min(viewBottom, bottom) - Math.max(viewTop, top);
      if (overlap > 0) {
        visible.push(p);
        if (viewMid >= top && viewMid <= bottom) {
          primaryPage = p;
          bestOverlap = Infinity;
        } else if (overlap > bestOverlap) {
          bestOverlap = overlap;
          primaryPage = p;
        }
      } else if (visible.length === 0) {
        const mid = top + height / 2;
        const dist = Math.abs(mid - viewMid);
        if (dist < bestMidDist) {
          bestMidDist = dist;
          primaryPage = p;
        }
      }
    }
    if (visible.length === 0) {
      visible.push(primaryPage);
    }
    return { visible, primaryPage };
  }

  private _updateVisiblePageState(): number {
    if (Date.now() < this._programmaticScrollUntil) {
      return this._currentPage;
    }
    const { visible, primaryPage } = this._getVisiblePageRange();
    for (const p of visible) {
      if (this._pageOverlayVer.get(p) !== this._overlayVer) {
        const pEl = this._pageEls.get(p);
        if (pEl) this._renderPageOverlays(p, pEl);
      }
    }
    if (primaryPage !== this._currentPage) {
      this._currentPage = primaryPage;
      this._syncPageInputValue(primaryPage);
      this._updateReadingProgress();
      this._highlightActiveThumb();
      if (this._liveTrans.getMode() !== "original") {
        void this._loadLiveTransPdf();
      }
    } else {
      if (this._pageInputEl && this._pageInputEl.value.trim() === "") {
        this._syncPageInputValue(primaryPage);
      }
      if (this._liveTrans.getMode() === "translated") {
        const pEl = this._pageEls.get(primaryPage);
        const hasTransCanvas = Boolean(
          pEl?.querySelector(".pf-trans-pdf-canvas.is-active")
        );
        if (pEl && !hasTransCanvas) {
          if (this._liveTrans.hasLoadedDoc()) {
            this._liveTrans.syncPageRender(primaryPage, this._scale);
          } else {
            void this._loadLiveTransPdf();
          }
        }
      }
    }
    return primaryPage;
  }

  private _scheduleVisibleRender(includeAdjacent = true): void {
    if (this._domDoc().hidden) return;
    if (this._renderRafPending) return;
    this._renderRafPending = true;
    const flush = () => {
      this._renderRafPending = false;
      this._renderRafId = null;
      if (!this._doc || this._pageEls.size === 0 || this._domDoc().hidden) {
        return;
      }
      const total = this._doc.numPages || this._pageEls.size;
      const { visible, primaryPage } = this._getVisiblePageRange();
      const ordered: number[] = [];
      const pushUnique = (p: number) => {
        if (p >= 1 && p <= total && !ordered.includes(p)) {
          ordered.push(p);
        }
      };

      pushUnique(primaryPage);
      for (const p of visible) pushUnique(p);
      if (includeAdjacent) {
        const minV = Math.min(...visible);
        const maxV = Math.max(...visible);
        if (this._scrollDirection >= 0) {
          pushUnique(maxV + 1);
          pushUnique(minV - 1);
          if (!this._isFastScrolling) {
            pushUnique(maxV + 2);
            pushUnique(minV - 2);
          }
        } else {
          pushUnique(minV - 1);
          pushUnique(maxV + 1);
          if (!this._isFastScrolling) {
            pushUnique(minV - 2);
            pushUnique(maxV + 2);
          }
        }
      }

      // Rebuild pending queue in exact viewport priority order
      this._renderQueue = ordered.filter((p) => {
        if (
          this._renderedPages.has(p) &&
          !this._pageEls.get(p)?.querySelector(".pf-pdf-canvas")
        ) {
          this._renderedPages.delete(p);
        }
        return !this._renderedPages.has(p) && !this._renderingPages.has(p);
      });
      this._drainRenderQueue();
    };
    const raf = this._domWin().requestAnimationFrame;
    if (typeof raf === "function") {
      this._renderRafId = raf(flush);
    } else {
      flush();
    }
  }

  private _drainRenderQueue(): void {
    if (this._domDoc().hidden) return;
    while (
      this._renderingPages.size <
        PaperForgePdfView.MAX_CONCURRENT_PAGE_RENDERS &&
      this._renderQueue.length > 0
    ) {
      const nextPage = this._renderQueue.shift()!;
      if (
        this._renderedPages.has(nextPage) &&
        !this._pageEls.get(nextPage)?.querySelector(".pf-pdf-canvas")
      ) {
        this._renderedPages.delete(nextPage);
      }
      if (
        this._renderedPages.has(nextPage) ||
        this._renderingPages.has(nextPage)
      ) {
        continue;
      }
      void this._ensurePageRendered(nextPage);
    }
  }

  private async _ensurePageRendered(pageNumber: number): Promise<void> {
    const pageEl = this._pageEls.get(pageNumber);
    if (!this._doc || !pageEl) return;
    const startEvictEpoch = this._evictEpoch;
    if (
      this._renderedPages.has(pageNumber) &&
      !pageEl.querySelector(".pf-pdf-canvas")
    ) {
      this._renderedPages.delete(pageNumber);
    }
    if (
      this._renderedPages.has(pageNumber) ||
      this._renderingPages.has(pageNumber)
    ) {
      return;
    }
    this._renderingPages.add(pageNumber);
    this._schedulePlaceholderHold(pageNumber);
    const renderScale = this._scale;
    try {
      this._cancelPageRenderTask(pageNumber);
      const page = await this._doc.getPage(pageNumber);
      if (
        !this._doc ||
        !this._pageEls.has(pageNumber) ||
        Math.abs(this._scale - renderScale) > 0.001 ||
        (this._evictEpoch !== startEvictEpoch &&
          pageNumber !== (this._currentPage || 1))
      ) {
        return;
      }
      const unscaledPageVp = page.getViewport({ scale: 1 });
      if (unscaledPageVp?.width > 50 && unscaledPageVp?.height > 50) {
        this._pageBaseSizes.set(pageNumber, {
          width: unscaledPageVp.width,
          height: unscaledPageVp.height,
        });
      }
      const viewport = page.getViewport({ scale: renderScale });
      const newW = Math.round(viewport.width);
      const newH = Math.round(viewport.height);
      const oldH = pageEl.offsetHeight || 0;
      const scrollElRef = this._scrollEl;
      const isAboveViewport =
        oldH > 0 &&
        Math.abs(newH - oldH) > 1 &&
        Boolean(scrollElRef) &&
        pageEl.getBoundingClientRect().bottom <=
          scrollElRef!.getBoundingClientRect().top + 2;
      pageEl.style.width = `${newW}px`;
      pageEl.style.height = `${newH}px`;
      if (isAboveViewport && scrollElRef) {
        scrollElRef.scrollTop = Math.max(
          0,
          scrollElRef.scrollTop + (newH - oldH)
        );
      }

      const overlayLayer = pageEl.querySelector(".pf-pdf-overlay-layer");
      const oldCanvas = pageEl.querySelector(
        ".pf-pdf-canvas"
      ) as HTMLCanvasElement | null;
      if (oldCanvas) {
        oldCanvas.style.width = `${Math.round(viewport.width)}px`;
        oldCanvas.style.height = `${Math.round(viewport.height)}px`;
      }

      const doc = this._domDoc();
      const canvas = doc.createElement("canvas");
      canvas.className = "pf-pdf-canvas";

      const rawDpr = Math.min(this._domWin().devicePixelRatio || 1, 2);
      const baseW = Math.max(1, viewport.width);
      const baseH = Math.max(1, viewport.height);
      const baseCap =
        renderScale >= 1.85 ? 1_600_000 : PaperForgePdfView.MAX_CANVAS_PIXELS;
      const budgetDpr = Math.sqrt(baseCap / (baseW * baseH));
      const dpr = Math.max(0.5, Math.min(rawDpr, budgetDpr));
      const pxW = Math.max(1, Math.min(Math.floor(baseW * dpr), baseCap));
      const pxH = Math.max(
        1,
        Math.min(Math.floor(baseH * dpr), Math.floor(baseCap / pxW))
      );
      canvas.width = pxW;
      canvas.height = pxH;
      canvas.style.width = `${Math.round(viewport.width)}px`;
      canvas.style.height = `${Math.round(viewport.height)}px`;

      const imageRectsPromise =
        !this._pageImageRects.has(pageNumber) &&
        typeof page.getOperatorList === "function"
          ? extractPageImagePreserveRects(page, unscaledPageVp).then(
              (rects) => {
                this._pageImageRects.set(pageNumber, rects);
                return rects;
              }
            )
          : null;

      const textContentPromise = !this._pageTextModels.has(pageNumber)
        ? Promise.resolve()
            .then(() => page.getTextContent())
            .catch(() => null)
        : null;

      const ctx2d = canvas.getContext("2d", {
        alpha: false,
        willReadFrequently: this._readingTheme === "dark",
      });
      if (ctx2d) {
        ctx2d.setTransform?.(1, 0, 0, 1, 0, 0);
        ctx2d.fillStyle = "#ffffff";
        ctx2d.fillRect?.(0, 0, pxW, pxH);
        const renderTask = page.render({
          canvasContext: ctx2d,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        const taskHandle = {
          cancel: () => {
            try {
              renderTask?.cancel?.();
            } catch {
              // Ignore already-completed render task cancel noise
            }
          },
        };
        this._renderTasks.set(pageNumber, taskHandle);
        try {
          await renderTask.promise;
        } catch (err) {
          if (
            err &&
            typeof err === "object" &&
            (err as { name?: string }).name === "RenderingCancelledException"
          ) {
            canvas.width = 0;
            canvas.height = 0;
            return;
          }
          throw err;
        } finally {
          if (this._renderTasks.get(pageNumber) === taskHandle) {
            this._renderTasks.delete(pageNumber);
          }
        }
      }

      if (
        !this._doc ||
        !this._pageEls.has(pageNumber) ||
        Math.abs(this._scale - renderScale) > 0.001 ||
        (this._evictEpoch !== startEvictEpoch &&
          pageNumber !== (this._currentPage || 1))
      ) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }
      if (this._readingTheme === "dark") {
        const imageRects = imageRectsPromise
          ? await imageRectsPromise
          : this._pageImageRects.get(pageNumber);
        if (
          !this._doc ||
          !this._pageEls.has(pageNumber) ||
          Math.abs(this._scale - renderScale) > 0.001
        ) {
          canvas.width = 0;
          canvas.height = 0;
          return;
        }
        if (this._readingTheme === "dark") {
          applyOklabDarkModeToCanvas(canvas, {
            imageRects,
            preserveRects: this._getDarkPreserveRects(pageNumber),
          });
        }
      }
      this._clearPlaceholderHold(pageNumber);
      if (overlayLayer) {
        pageEl.insertBefore(canvas, overlayLayer);
      } else {
        pageEl.appendChild(canvas);
      }
      if (this._evidenceFocus?.page === pageNumber) {
        this._renderEvidenceFocusForPage(pageNumber);
        if (this._evidenceFocus.rects[0] && pageEl.clientHeight > 0) {
          this.scrollToPage(
            pageNumber,
            undefined,
            this._evidenceFocus.rects[0]
          );
        }
      }
      if (oldCanvas && oldCanvas !== canvas) {
        oldCanvas.width = 0;
        oldCanvas.height = 0;
        oldCanvas.remove();
      }
      if (canvas.classList.contains("is-entering")) {
        const win = this._domWin();
        if (typeof win.requestAnimationFrame === "function") {
          win.requestAnimationFrame(() =>
            canvas.classList.remove("is-entering")
          );
        } else {
          canvas.classList.remove("is-entering");
        }
      }

      if (!this._pageTextModels.has(pageNumber)) {
        const textContent = textContentPromise
          ? await textContentPromise
          : await page.getTextContent().catch(() => null);
        if (!this._doc || !this._pageEls.has(pageNumber)) return;
        if (textContent) {
          const model = buildPageTextModel(textContent, viewport);
          this._pageTextModels.set(pageNumber, model);
          this._pageTexts.set(pageNumber, model.plainText);
          this._pageTextsLower.set(pageNumber, model.plainText.toLowerCase());
        }
      }

      this._renderedPages.add(pageNumber);
      this._pageRenderedScale.set(pageNumber, renderScale);
      if (this._liveTrans.getMode() !== "original") {
        this._liveTrans.syncPageRender(pageNumber, renderScale);
        if (this._liveTrans.getMode() === "translated") {
          void this._ensureTransPageTextModel(pageNumber);
        }
      }
      this._evictDistantCanvases(this._currentPage || pageNumber);
      if (this._pageOverlayVer.get(pageNumber) !== this._overlayVer) {
        this._renderPageOverlays(pageNumber, pageEl);
      }
      if (renderScale >= 1.85 && pageNumber === (this._currentPage || 1)) {
        this._scheduleHiResTile(90);
      }
      if (this._sidebarOpen && this._sidebarTab === "thumbs") {
        this._updateThumbPreview(pageNumber, canvas);
      }
    } finally {
      this._clearPlaceholderHold(pageNumber);
      this._renderingPages.delete(pageNumber);
      this._drainRenderQueue();
    }
  }

  private _showSelectionMiniBar(
    pageEl: HTMLElement,
    selData: { pageNumber: number; rects: number[][]; exactText: string }
  ): void {
    this._dismissSelectionBar();
    const firstRect = selData.rects[0] ?? [0.15, 0.2, 0.5, 0.24];
    const lastRect = selData.rects[selData.rects.length - 1] ?? firstRect;
    const bar = pageEl.createDiv({
      cls: "pf-pdf-selection-bar pf-elev-floating",
      attr: { "data-pf-testid": "pdf-selection-float-bar" },
    });
    const flipBelow = firstRect[1] < 0.08;
    bar.style.left = `${Math.max(3, Math.min(62, Math.round(firstRect[0] * 100)))}%`;
    if (flipBelow) {
      bar.style.top = `${Math.min(93, Math.round(lastRect[3] * 100) + 1.5)}%`;
      bar.classList.add("is-flipped-below");
    } else {
      bar.style.top = `${Math.max(1, Math.round(firstRect[1] * 100) - 5.2)}%`;
    }
    this._selectionBarEl = bar;
    this._ensureFallbackEscListener();
    this._getLayerStack()?.register(
      `${this._layerPrefix}:selection-bar`,
      () => {
        this._dismissSelectionBar();
      },
      { priority: LAYER_PRIORITY.popover, element: bar }
    );

    const doc = this._domDoc();
    const onOutsidePointerDown = (ev: Event) => {
      const target = ev.target as Node | null;
      if (target && bar.contains(target)) return;
      this._dismissSelectionBar();
    };
    doc.addEventListener("pointerdown", onOutsidePointerDown);
    this._selectionBarOutsideCleanup = () => {
      doc.removeEventListener("pointerdown", onOutsidePointerDown);
    };

    const palette: Array<{
      color: AnnotationColor;
      label: string;
      keyHint: string;
    }> = [
      {
        color: "yellow",
        label: lbl("黄色高亮 (1)", "Yellow highlight (1)"),
        keyHint: "1",
      },
      {
        color: "green",
        label: lbl("绿色高亮 (2)", "Green highlight (2)"),
        keyHint: "2",
      },
      {
        color: "blue",
        label: lbl("蓝色高亮 (3)", "Blue highlight (3)"),
        keyHint: "3",
      },
      {
        color: "pink",
        label: lbl("粉色高亮 (4)", "Pink highlight (4)"),
        keyHint: "4",
      },
      {
        color: "purple",
        label: lbl("紫色高亮 (5)", "Purple highlight (5)"),
        keyHint: "5",
      },
    ];
    for (const item of palette) {
      const dot = bar.createEl("button", {
        cls: `pf-pdf-sel-dot pf-swatch-${item.color}`,
        type: "button",
        attr: {
          "data-pf-testid": `pdf-sel-hl-${item.color}`,
          "aria-label": item.label,
          title: item.label,
        },
      });
      const swatchHex = PREVIEW_HIGHLIGHT_SWATCHES.find(
        (s) => s.id === item.color
      )?.hex;
      if (swatchHex) dot.style.background = swatchHex;
      dot.addEventListener("mousedown", (e) => e.stopPropagation());
      dot.addEventListener("click", (e) => {
        e.stopPropagation();
        this._dismissSelectionBar();
        void this._commitQuickTextMarkup(selData, item.color, "highlight");
        this._clearVisualSelection();
      });
    }

    bar.createDiv({ cls: "pf-pdf-sel-sep" });

    const underlineBtn = createPfIconBtn(bar, {
      icon: "underline",
      label: lbl("下划线 (U)", "Underline (U)"),
      cls: "pf-pdf-sel-action-btn",
      testid: "pdf-sel-underline",
    });
    underlineBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    underlineBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this._dismissSelectionBar();
      void this._commitQuickTextMarkup(
        selData,
        this._highlightColor,
        "underline"
      );
      this._clearVisualSelection();
    });

    const noteBtn = createPfIconBtn(bar, {
      icon: "sticky-note",
      label: lbl("添加批注笔记 (N)", "Add note (N)"),
      cls: "pf-pdf-sel-action-btn",
      testid: "pdf-sel-note",
    });
    noteBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    noteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this._dismissSelectionBar();
      this._openCreatePopover({
        anchorEl: pageEl,
        page: selData.pageNumber,
        rects: selData.rects,
        kind: this._highlightKind,
        exactText: selData.exactText,
      });
    });

    const citeBtn = createPfIconBtn(bar, {
      icon: "quote",
      label: lbl("复制引用格式", "Copy citation"),
      cls: "pf-pdf-sel-action-btn",
      testid: "pdf-sel-cite",
    });
    citeBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    citeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const key = this._state.paperKey;
      const noteRel = this._ctx?.note_rel_path || "";
      const noteLink = noteRel
        ? `[[${noteRel}|${key} p.${selData.pageNumber}]]`
        : `[[${key} p.${selData.pageNumber}]]`;
      const snippet = formatMarkdownBlockquote(selData.exactText, noteLink);
      void navigator.clipboard?.writeText?.(snippet).catch(() => {});
      pfNotify(this.plugin, t("pdf_citation_copied") || "Citation copied");
      this._dismissSelectionBar();
    });

    const saveMemoryBtn = bar.createEl("button", {
      cls: "pf-pdf-sel-action-btn pf-sel-quick-btn",
      type: "button",
      attr: {
        "data-pf-testid": "pdf-sel-save-memory",
        "aria-label": lbl("收入记忆", "Save to memory"),
        title: lbl(
          `收入记忆 (p. ${selData.pageNumber})`,
          `Save to memory (p. ${selData.pageNumber})`
        ),
      },
    });
    const saveMemIcon = saveMemoryBtn.createEl("span", {
      cls: "pf-pdf-inline-icon",
    });
    setPfIcon(saveMemIcon, "layers", 13);
    saveMemoryBtn.createEl("span", {
      text: lbl("收入记忆", "Save to memory"),
    });
    saveMemoryBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    saveMemoryBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this._dismissSelectionBar();
      void this._saveSelectionToMemory(selData);
    });

    const copyQuoteBtn = bar.createEl("button", {
      cls: "pf-pdf-sel-action-btn pf-sel-quick-btn",
      type: "button",
      attr: {
        "data-pf-testid": "pdf-sel-copy-quote",
        "aria-label": lbl("复制引文", "Copy quote"),
        title: lbl(
          `复制带页码引文 (p. ${selData.pageNumber})`,
          `Copy quote with citation anchor (p. ${selData.pageNumber})`
        ),
      },
    });
    const copyQuoteIcon = copyQuoteBtn.createEl("span", {
      cls: "pf-pdf-inline-icon",
    });
    setPfIcon(copyQuoteIcon, "copy", 13);
    copyQuoteBtn.createEl("span", {
      text: lbl("复制引文", "Copy quote"),
    });
    copyQuoteBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    copyQuoteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const quote = `"${normalizeQuoteText(selData.exactText)}" (p. ${selData.pageNumber})`;
      const clip = navigator.clipboard?.writeText;
      if (typeof clip === "function") {
        void clip
          .call(navigator.clipboard, quote)
          .then(() => {
            pfNotify(this.plugin, {
              tone: "success",
              message: lbl(
                `已复制引文 (p. ${selData.pageNumber})`,
                `Copied quote (p. ${selData.pageNumber})`
              ),
            });
          })
          .catch((err: unknown) => {
            pfNotify(
              this.plugin,
              {
                tone: "danger",
                message: lbl(
                  `复制引文失败: ${formatHumanError(err)}`,
                  `Failed to copy quote: ${formatHumanError(err)}`
                ),
              },
              4500
            );
          });
      } else {
        pfNotify(
          this.plugin,
          {
            tone: "danger",
            message: lbl("当前环境无法访问剪贴板", "Clipboard unavailable"),
          },
          4500
        );
      }
      this._dismissSelectionBar();
    });

    const askAiBtn = createPfIconBtn(bar, {
      icon: "sparkles",
      label: lbl("向 AI 提问该选段", "Ask AI about selection"),
      cls: "pf-pdf-sel-action-btn pf-pdf-sel-ask-ai-btn",
      testid: "pdf-sel-ask-ai",
    });
    askAiBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    askAiBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const prompt = this._buildAskAiSelectionPrompt(selData);
      void navigator.clipboard?.writeText?.(prompt).catch(() => {});
      pfNotify(
        this.plugin,
        lbl(
          "已复制 AI 提问指令，直接粘贴给 AI 助手即可",
          "Copied AI prompt — paste into your AI assistant"
        )
      );
      this._dismissSelectionBar();
    });
  }

  private _attachPageInteractions(
    pageEl: HTMLElement,
    pageNumber: number
  ): void {
    let selAnchor: TextPosition | null = null;
    let selAnchorColId: number | undefined;
    let selStartClient: { x: number; y: number } | null = null;
    let selMoved = false;
    let selWinCleanup: (() => void) | null = null;
    let dragWinCleanup: (() => void) | null = null;

    const disarmWinListener = (which: "sel" | "drag") => {
      const fn = which === "sel" ? selWinCleanup : dragWinCleanup;
      if (fn) {
        fn();
        if (which === "sel") selWinCleanup = null;
        else dragWinCleanup = null;
      }
    };

    const armWinMouseUp = (
      which: "sel" | "drag",
      onRelease: (ev: MouseEvent) => void
    ) => {
      disarmWinListener(which);
      const win = this._domWin();
      const cleanup = () => {
        win.removeEventListener("mouseup", onWinUp);
        this._activeDragCleanups.delete(cleanup);
        if (which === "sel" && selWinCleanup === cleanup) selWinCleanup = null;
        if (which === "drag" && dragWinCleanup === cleanup) {
          dragWinCleanup = null;
        }
      };
      const onWinUp = (ev: MouseEvent) => {
        cleanup();
        onRelease(ev);
      };
      win.addEventListener("mouseup", onWinUp);
      this._activeDragCleanups.add(cleanup);
      if (which === "sel") selWinCleanup = cleanup;
      else dragWinCleanup = cleanup;
    };

    const toNorm = (ev: MouseEvent): [number, number] | null => {
      const pr = pageEl.getBoundingClientRect();
      if (pr.width <= 0 || pr.height <= 0) return null;
      return [
        Math.max(0, Math.min(1, (ev.clientX - pr.left) / pr.width)),
        Math.max(0, Math.min(1, (ev.clientY - pr.top) / pr.height)),
      ];
    };

    const finishTextSelection = (ev: MouseEvent) => {
      if (
        (ev.target as HTMLElement | null)?.closest?.(".pf-pdf-selection-bar")
      ) {
        return;
      }
      if (this._activeTool !== "select") return;
      const selData = this._getSelectionData();
      if (
        !selData ||
        selData.pageNumber !== pageNumber ||
        !selData.exactText.trim()
      ) {
        this._dismissSelectionBar();
        return;
      }
      if (this._continuousHighlight) {
        void this._commitQuickTextMarkup(selData);
        this._clearVisualSelection();
        return;
      }
      this._showSelectionMiniBar(pageEl, selData);
    };

    const completeTextDrag = (ev: MouseEvent): boolean => {
      disarmWinListener("sel");
      if (this._activeTool === "select" && selAnchor) {
        const wasMoved = selMoved;
        selAnchor = null;
        selStartClient = null;
        selMoved = false;
        if (!wasMoved && ev.detail < 2) {
          this._clearVisualSelection();
        }
        finishTextSelection(ev);
        return true;
      }
      return false;
    };

    pageEl.addEventListener("dblclick", (ev: MouseEvent) => {
      const targetEl = ev.target as HTMLElement | null;
      if (
        targetEl?.closest?.(".pf-pdf-selection-bar") ||
        targetEl?.closest?.("[data-ann-id]")
      ) {
        return;
      }
      const pt = toNorm(ev);
      if (!pt) return;
      if (ev.altKey) {
        ev.preventDefault();
        this._clearVisualSelection();
        this._toggleSmartColumnZoom(pageNumber, pt[0], ev.clientY);
        return;
      }
      if (this._activeTool !== "select") return;
      const model = this._activeTextModel(pageNumber);
      const res = model ? selectWordAt(model, pt[0], pt[1]) : null;
      if (res && res.exactText) {
        this._renderVisualSelectionRects(
          pageEl,
          pageNumber,
          res.rects,
          res.exactText
        );
        finishTextSelection(ev);
      } else {
        // Double-clicking whitespace/margin toggles Smart Two-Column Focus
        this._toggleSmartColumnZoom(pageNumber, pt[0], ev.clientY);
      }
    });

    // Selection-first highlight: instant commit if pen active, else non-intrusive floating dot bar for non-empty text selections
    pageEl.addEventListener("mouseup", (ev: MouseEvent) => {
      if (completeTextDrag(ev)) return;
      finishTextSelection(ev);
    });

    // PDF++ style native context menu on selected PDF text (no distracting floating popup on idle selection)
    pageEl.addEventListener("contextmenu", (ev: MouseEvent) => {
      const selData = this._getSelectionData();
      if (!selData || selData.pageNumber !== pageNumber) return;
      ev.preventDefault();
      this._openSelectionContextMenu(ev, pageEl, selData);
    });

    let dragStart: { x: number; y: number } | null = null;
    let marqueeEl: HTMLElement | null = null;
    let altAreaDrag = false;
    let inkPoints: number[][] = [];
    let draftSvg: SVGSVGElement | null = null;

    const completeMarkupDrag = (ev: MouseEvent) => {
      disarmWinListener("drag");
      if (!dragStart) return;
      const start = dragStart;
      dragStart = null;
      const mEl = marqueeEl;
      marqueeEl = null;
      const dSvg = draftSvg;
      draftSvg = null;
      const pt = toNorm(ev);
      if (!pt) {
        mEl?.remove();
        dSvg?.remove();
        return;
      }

      const x0 = Math.min(start.x, pt[0]);
      const y0 = Math.min(start.y, pt[1]);
      const x1 = Math.max(start.x, pt[0]);
      const y1 = Math.max(start.y, pt[1]);

      const wasAltArea = altAreaDrag;
      altAreaDrag = false;
      if (this._activeTool === "area" || wasAltArea) {
        if (x1 - x0 < 0.015 || y1 - y0 < 0.015) {
          mEl?.remove();
          return;
        }
        // Keep the crop marquee visible until user confirms or cancels the float bar
        if (mEl) {
          mEl.style.left = `${x0 * 100}%`;
          mEl.style.top = `${y0 * 100}%`;
          mEl.style.width = `${(x1 - x0) * 100}%`;
          mEl.style.height = `${(y1 - y0) * 100}%`;
          mEl.classList.add("is-confirmed-draft");
          this._areaMarqueeEl?.remove();
          this._areaMarqueeEl = mEl;
        }
        this._showAreaFloatActions(pageEl, pageNumber, [x0, y0, x1, y1]);
        return;
      }

      if (this._activeTool === "ink") {
        dSvg?.remove();
        if (inkPoints.length < 2) return;
        const xs = inkPoints.map((p) => p[0]);
        const ys = inkPoints.map((p) => p[1]);
        const bbox: [number, number, number, number] = [
          Math.min(...xs),
          Math.min(...ys),
          Math.max(...xs),
          Math.max(...ys),
        ];
        void this._saveMarkupAnnotation(pageNumber, [bbox], "ink", {
          points: inkPoints,
          stroke_color: this._markupStrokeHex,
          stroke_width: this._markupStrokeWidth,
        });
        return;
      }

      if (this._activeTool === "shape") {
        dSvg?.remove();
        if (
          Math.abs(pt[0] - start.x) < 0.01 &&
          Math.abs(pt[1] - start.y) < 0.01
        ) {
          return;
        }
        const style: AnnotationStyleDto = {
          shape_type: this._shapeSubtype,
          stroke_color: this._markupStrokeHex,
          fill_color: this._markupFillTransparent
            ? "transparent"
            : `${this._markupStrokeHex}26`,
          stroke_width: this._markupStrokeWidth,
          points: [
            [start.x, start.y],
            [pt[0], pt[1]],
          ],
        };
        void this._saveMarkupAnnotation(
          pageNumber,
          [[x0, y0, Math.max(x1, x0 + 0.005), Math.max(y1, y0 + 0.005)]],
          "shape",
          style
        );
      }
    };

    pageEl.addEventListener("mousedown", (ev) => {
      const targetEl = ev.target as HTMLElement | null;
      if (
        targetEl?.closest?.(".pf-pdf-inline-textbox") ||
        targetEl?.closest?.(".pf-pdf-selection-bar") ||
        targetEl?.closest?.(".pf-pdf-area-float") ||
        targetEl?.closest?.("[data-ann-id]")
      ) {
        return;
      }
      if (this._activeTool === "select" && ev.altKey && ev.button === 0) {
        const pt = toNorm(ev);
        if (!pt) return;
        ev.preventDefault();
        this._clearVisualSelection();
        this._dismissSelectionBar();
        this._areaFloatEl?.remove();
        this._areaFloatEl = null;
        this._areaMarqueeEl?.remove();
        this._areaMarqueeEl = null;
        altAreaDrag = true;
        dragStart = { x: pt[0], y: pt[1] };
        marqueeEl = pageEl.createDiv({
          cls: "pf-pdf-marquee",
          attr: { "data-pf-testid": "pdf-area-marquee" },
        });
        armWinMouseUp("drag", completeMarkupDrag);
        return;
      }
      if (this._activeTool === "select") {
        const model = this._activeTextModel(pageNumber);
        const pt = toNorm(ev);
        if (!model || model.runs.length === 0 || !pt) return;
        if (ev.button !== 0) return;
        ev.preventDefault();
        this.contentEl?.focus?.({ preventScroll: true });
        if (ev.detail >= 3) {
          selAnchor = null;
          selMoved = false;
          const res = selectLineOrParagraphAt(model, pt[0], pt[1]);
          if (res && res.exactText) {
            this._renderVisualSelectionRects(
              pageEl,
              pageNumber,
              res.rects,
              res.exactText
            );
          }
          return;
        }
        if (ev.detail === 2) {
          selAnchor = null;
          selMoved = false;
          return;
        }
        this._clearVisualSelection();
        this._dismissSelectionBar();
        const pos = hitTestPoint(model, pt[0], pt[1]);
        if (pos) {
          selAnchor = pos;
          selAnchorColId = model.runs[pos.runIndex]?.columnId;
          selStartClient = { x: ev.clientX, y: ev.clientY };
          selMoved = false;
          armWinMouseUp("sel", completeTextDrag);
        }
        return;
      }
      const pt = toNorm(ev);
      if (!pt) return;

      if (this._activeTool === "note") {
        ev.preventDefault();
        this._openCreatePopover({
          anchorEl: pageEl,
          page: pageNumber,
          rects: [
            [
              pt[0],
              pt[1],
              Math.min(0.98, pt[0] + 0.03),
              Math.min(0.98, pt[1] + 0.03),
            ],
          ],
          kind: "note",
          exactText: "",
        });
        return;
      }

      if (this._activeTool === "textbox") {
        ev.preventDefault();
        this._spawnInlineTextbox(pageEl, pageNumber, pt[0], pt[1]);
        return;
      }

      if (this._activeTool === "area") {
        ev.preventDefault();
        this._areaFloatEl?.remove();
        this._areaFloatEl = null;
        this._areaMarqueeEl?.remove();
        this._areaMarqueeEl = null;
        dragStart = { x: pt[0], y: pt[1] };
        marqueeEl = pageEl.createDiv({
          cls: "pf-pdf-marquee",
          attr: { "data-pf-testid": "pdf-area-marquee" },
        });
        armWinMouseUp("drag", completeMarkupDrag);
        return;
      }

      if (this._activeTool === "ink" || this._activeTool === "shape") {
        ev.preventDefault();
        dragStart = { x: pt[0], y: pt[1] };
        inkPoints = [pt];
        draftSvg = this._domDoc().createElementNS(
          "http://www.w3.org/2000/svg",
          "svg"
        );
        draftSvg.setAttribute("class", "pf-pdf-svg-draft");
        draftSvg.setAttribute("viewBox", "0 0 1000 1000");
        draftSvg.setAttribute("preserveAspectRatio", "none");
        pageEl.appendChild(draftSvg);
        armWinMouseUp("drag", completeMarkupDrag);
      }
    });

    pageEl.addEventListener("mousemove", (ev) => {
      if (this._activeTool === "select" && selAnchor) {
        if (
          selStartClient &&
          (Math.abs(ev.clientX - selStartClient.x) >= 3 ||
            Math.abs(ev.clientY - selStartClient.y) >= 3)
        ) {
          selMoved = true;
        }
        if (!selMoved) return;
        const model = this._activeTextModel(pageNumber);
        const pt = toNorm(ev);
        if (!model || !pt) return;
        const focus = hitTestPoint(model, pt[0], pt[1], selAnchorColId);
        if (!focus) return;
        const res = selectRange(model, selAnchor, focus);
        if (res.exactText) {
          this._renderVisualSelectionRects(
            pageEl,
            pageNumber,
            res.rects,
            res.exactText
          );
        } else {
          this._clearVisualSelection();
        }
        return;
      }
      if (!dragStart) return;
      const pt = toNorm(ev);
      if (!pt) return;

      if (marqueeEl && (this._activeTool === "area" || altAreaDrag)) {
        const x0 = Math.min(dragStart.x, pt[0]);
        const y0 = Math.min(dragStart.y, pt[1]);
        const x1 = Math.max(dragStart.x, pt[0]);
        const y1 = Math.max(dragStart.y, pt[1]);
        marqueeEl.style.left = `${x0 * 100}%`;
        marqueeEl.style.top = `${y0 * 100}%`;
        marqueeEl.style.width = `${(x1 - x0) * 100}%`;
        marqueeEl.style.height = `${(y1 - y0) * 100}%`;
        return;
      }

      if (draftSvg && this._activeTool === "ink") {
        inkPoints.push(pt);
        draftSvg.textContent = "";
        const pl = this._domDoc().createElementNS(
          "http://www.w3.org/2000/svg",
          "polyline"
        );
        pl.setAttribute(
          "points",
          inkPoints.map((p) => `${p[0] * 1000},${p[1] * 1000}`).join(" ")
        );
        pl.setAttribute("fill", "none");
        pl.setAttribute("stroke", this._markupStrokeHex);
        pl.setAttribute("stroke-width", String(this._markupStrokeWidth * 2));
        pl.setAttribute("stroke-linecap", "round");
        pl.setAttribute("stroke-linejoin", "round");
        draftSvg.appendChild(pl);
        return;
      }

      if (draftSvg && this._activeTool === "shape") {
        draftSvg.textContent = "";
        this._renderSvgShape(draftSvg, this._shapeSubtype, {
          rect: [
            Math.min(dragStart.x, pt[0]),
            Math.min(dragStart.y, pt[1]),
            Math.max(dragStart.x, pt[0]),
            Math.max(dragStart.y, pt[1]),
          ],
          points: [
            [dragStart.x, dragStart.y],
            [pt[0], pt[1]],
          ],
          stroke: this._markupStrokeHex,
          fill: this._markupFillTransparent
            ? "none"
            : `${this._markupStrokeHex}26`,
          strokeWidth: this._markupStrokeWidth,
          idSeed: "draft",
        });
      }
    });

    pageEl.addEventListener("mouseup", (ev) => {
      completeMarkupDrag(ev);
    });
  }

  private async _saveMarkupAnnotation(
    page: number,
    rects: number[][],
    kind: AnnotationKind,
    style: AnnotationStyleDto,
    comment = ""
  ): Promise<void> {
    const key = this._state.paperKey;
    if (!key) return;
    try {
      const saved = await this.plugin.getClient().addAnnotation(key, {
        page,
        rects,
        kind,
        color: kind === "textbox" ? "transparent" : this._markupColor,
        intent: "general",
        exact_text: "",
        comment,
        style,
      });
      this._annotations.push(saved);
      this._pushUndo({
        type: "create",
        annId: saved.ann_id,
        page: saved.page ?? page,
      });
      this._refreshOverlays(saved.page ?? page);
      this._renderSidebarBody();
      this.dismissErrorPill();
    } catch (err) {
      this.showErrorPill(formatHumanError(err));
    }
  }

  private _spawnInlineTextbox(
    pageEl: HTMLElement,
    pageNumber: number,
    nx: number,
    ny: number
  ): void {
    pageEl.querySelector(".pf-pdf-inline-textbox")?.remove();
    const ta = pageEl.createEl("textarea", {
      cls: "pf-pdf-inline-textbox",
      placeholder: lbl(
        "输入批注文字 (Enter 保存)…",
        "Type text (Enter to save)…"
      ),
      attr: { "data-pf-testid": "pdf-inline-textbox" },
    });
    ta.style.left = `${Math.min(75, Math.round(nx * 100))}%`;
    ta.style.top = `${Math.min(90, Math.round(ny * 100))}%`;
    ta.style.fontSize = `${this._markupFontSize}px`;
    ta.style.color = this._markupStrokeHex;
    ta.focus();

    let committed = false;
    const commit = async () => {
      if (committed) return;
      committed = true;
      const val = ta.value.trim();
      ta.remove();
      if (!val) return;
      await this._saveMarkupAnnotation(
        pageNumber,
        [[nx, ny, Math.min(0.96, nx + 0.25), Math.min(0.96, ny + 0.07)]],
        "textbox",
        {
          font_size: this._markupFontSize,
          stroke_color: this._markupStrokeHex,
        },
        val
      );
    };

    ta.addEventListener("keydown", (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        void commit();
      } else if (ev.key === "Escape") {
        committed = true;
        ta.remove();
        this._focusPdfSurface();
      }
    });
    ta.addEventListener("blur", () => {
      void commit();
    });
  }

  private _showAreaFloatActions(
    pageEl: HTMLElement,
    pageNumber: number,
    rect: [number, number, number, number]
  ): void {
    this._areaFloatEl?.remove();
    const floatEl = pageEl.createDiv({
      cls: "pf-pdf-area-float",
      attr: { "data-pf-testid": "pdf-area-float" },
    });
    this._areaFloatEl = floatEl;
    floatEl.style.left = `${Math.min(62, Math.round(rect[0] * 100))}%`;
    floatEl.style.top = `${Math.min(92, Math.round(rect[3] * 100 + 1))}%`;

    const dismissAreaUi = () => {
      floatEl.remove();
      if (this._areaFloatEl === floatEl) this._areaFloatEl = null;
      this._areaMarqueeEl?.remove();
      this._areaMarqueeEl = null;
    };

    const saveCrop = async (mode: "insert_or_copy" | "copy" | "save_only") => {
      dismissAreaUi();
      const key = this._state.paperKey;
      if (!key) return;
      try {
        const saved = await this.plugin.getClient().addAnnotation(key, {
          page: pageNumber,
          rects: [rect],
          kind: "area",
          color: this._highlightColor,
          intent: "general",
        });
        this._annotations.push(saved);
        this._pushUndo({
          type: "create",
          annId: saved.ann_id,
          page: saved.page ?? pageNumber,
        });
        this._refreshOverlays(saved.page ?? pageNumber);
        this._renderSidebarBody();
        const payload = saved.embed_wikilink || this._buildCitationText(saved);
        if (mode === "insert_or_copy") {
          const inserted = payload
            ? this._insertIntoAdjacentSplitNote(payload)
            : false;
          if (inserted) {
            pfNotify(
              this.plugin,
              lbl("已插入当前分栏笔记", "Inserted crop into split note")
            );
          } else if (payload && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(payload);
            pfNotify(
              this.plugin,
              lbl(
                "未检测到打开的笔记，已复制图片嵌入链接",
                "No open note found — copied embed link"
              )
            );
          }
        } else if (mode === "copy") {
          if (payload && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(payload);
            pfNotify(this.plugin, t("pdf_crop_copied") || "Selection copied");
          }
        } else {
          pfNotify(this.plugin, t("pdf_ann_saved") || "Area saved");
        }
      } catch (err) {
        this.showErrorPill(formatHumanError(err), {
          onRetry: () => saveCrop(mode),
        });
      }
    };

    const insertBtn = floatEl.createEl("button", {
      cls: "pf-btn pf-btn-primary",
      type: "button",
      text: lbl("插入分栏笔记", "Insert into Note"),
      attr: { "data-pf-testid": "pdf-area-insert-note" },
    });
    insertBtn.addEventListener("click", () => {
      void saveCrop("insert_or_copy");
    });

    const copyImgBtn = floatEl.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      type: "button",
      text: lbl("复制嵌入链接", "Copy Embed"),
      attr: { "data-pf-testid": "pdf-area-copy-embed" },
    });
    copyImgBtn.addEventListener("click", () => {
      void saveCrop("copy");
    });

    const saveBtn = floatEl.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      type: "button",
      text: lbl("存为框选", "Save Area"),
    });
    saveBtn.addEventListener("click", () => {
      void saveCrop("save_only");
    });

    const noteBtn = floatEl.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      type: "button",
      text: t("pdf_add_note") || "Add Note",
    });
    noteBtn.addEventListener("click", () => {
      dismissAreaUi();
      this._openCreatePopover({
        anchorEl: pageEl,
        page: pageNumber,
        rects: [rect],
        kind: "area",
        exactText: "",
      });
    });

    const cancelBtn = createPfIconBtn(floatEl, {
      icon: "x",
      label: lbl("取消", "Cancel"),
      cls: "pf-pdf-icon-btn",
    });
    cancelBtn.addEventListener("click", () => {
      dismissAreaUi();
    });
  }

  /** Position edit/note popover anchored cleanly inside `.pf-pdf-view` without edge clipping. */
  private _positionPopover(
    pop: HTMLElement,
    anchorEl: HTMLElement,
    rects: number[][]
  ): void {
    const host = this.contentEl;
    if (!host) return;
    const hr = host.getBoundingClientRect();
    const ar = anchorEl.getBoundingClientRect();
    if (hr.width <= 0 || hr.height <= 0 || ar.width <= 0 || ar.height <= 0) {
      return;
    }
    const first = rects?.[0] ?? [0.1, 0.2, 0.5, 0.24];
    const targetLeft = ar.left - hr.left + first[0] * ar.width;
    const targetTop = ar.top - hr.top + first[1] * ar.height;
    const targetBottom = ar.top - hr.top + first[3] * ar.height;

    const popW = Math.min(300, Math.max(220, hr.width - 24));
    const popH = Math.min(250, Math.max(180, pop.offsetHeight || 228));
    const toolbarBottom =
      (this._markupOpen && this._markupBarEl
        ? this._markupBarEl.getBoundingClientRect().bottom - hr.top
        : 44) || 44;
    const minTop = Math.max(46, toolbarBottom + 8);
    const maxTop = Math.max(minTop, hr.height - popH - 12);
    const maxLeft = Math.max(12, hr.width - popW - 12);

    const placeBelow = targetBottom + 8 + popH <= hr.height - 12;
    const rawTop = placeBelow ? targetBottom + 8 : targetTop - popH - 8;
    const clampedTop = Math.max(minTop, Math.min(maxTop, Math.round(rawTop)));
    const clampedLeft = Math.max(12, Math.min(maxLeft, Math.round(targetLeft)));

    pop.style.left = `${clampedLeft}px`;
    pop.style.top = `${clampedTop}px`;
    pop.classList.add("pf-pop-anchored-right");
    pop.style.width = `${popW}px`;
  }

  /** Open floating color + note popover and persist via backend authority. */
  public _openCreatePopover(params: {
    anchorEl: HTMLElement;
    page: number;
    rects: number[][];
    kind: AnnotationKind;
    exactText: string;
    existingAnn?: PdfAnnotationDto;
  }): void {
    const doc = this._domDoc();
    const activeEl = doc.activeElement;
    const prevFocus =
      activeEl instanceof HTMLElement &&
      this.contentEl?.contains(activeEl) &&
      activeEl !== this.contentEl &&
      (!this._popoverEl || !this._popoverEl.contains(activeEl))
        ? activeEl
        : null;
    this._popoverOutsideCleanup?.();
    this._popoverOutsideCleanup = null;
    this._popoverEl?.remove();
    this._popoverEl = null;
    this._popoverPrevFocus = prevFocus;

    const pop = this.contentEl.createDiv({
      cls: "pf-pdf-popover",
      attr: {
        "data-pf-testid": "pdf-create-popover",
        role: "dialog",
        "aria-label": params.existingAnn
          ? lbl(`编辑第 ${params.page} 页批注`, `Edit Note (p.${params.page})`)
          : lbl(`第 ${params.page} 页批注`, `Note (p.${params.page})`),
      },
    });
    this._popoverEl = pop;
    this._positionPopover(pop, params.anchorEl, params.rects);
    this._popoverColor =
      (params.existingAnn?.color as AnnotationColor) || this._highlightColor;

    let mutating = false;
    const closePop = () => {
      if (mutating) return;
      this._closeNotePopover(true);
    };

    this._ensureFallbackEscListener();
    this._getLayerStack()?.register(
      `${this._layerPrefix}:note-popover`,
      closePop,
      { priority: LAYER_PRIORITY.popover, element: pop }
    );
    const onOutsidePointerDown = (ev: Event) => {
      const target = ev.target as Node | null;
      if (target && pop.contains(target)) return;
      closePop();
    };
    doc.addEventListener("pointerdown", onOutsidePointerDown);
    this._popoverOutsideCleanup = () => {
      doc.removeEventListener("pointerdown", onOutsidePointerDown);
    };

    const header = pop.createDiv({ cls: "pf-pdf-popover-header" });
    header.createEl("span", {
      cls: "pf-pdf-popover-title",
      text: params.existingAnn
        ? lbl(`编辑第 ${params.page} 页批注`, `Edit Note (p.${params.page})`)
        : params.kind === "area"
          ? lbl(
              `第 ${params.page} 页框选批注`,
              `Area Selection (p.${params.page})`
            )
          : lbl(
              `第 ${params.page} 页高亮与笔记`,
              `Highlight & Note (p.${params.page})`
            ),
    });
    const closeIcon = createPfIconBtn(header, {
      icon: "x",
      label: lbl("关闭", "Close"),
      cls: "pf-pdf-icon-btn",
    });

    if (params.existingAnn?.author === "agent") {
      const metaRow = pop.createDiv({
        cls: "pf-pdf-popover-agent-meta",
        attr: { "data-pf-testid": "pdf-popover-agent-meta" },
      });
      const lensText = params.existingAnn.lens
        ? ` · ${this._formatLensLabel(params.existingAnn.lens)}`
        : "";
      metaRow.createEl("span", {
        cls: "pf-pdf-ann-agent-badge",
        text: `AI${lensText}`,
      });
      if (params.existingAnn.grounding_tier) {
        const tierLabel = this._formatGroundingTierLabel(
          params.existingAnn.grounding_tier
        );
        metaRow.createEl("span", {
          cls: "pf-pdf-popover-grounding",
          text: tierLabel,
          attr: {
            "data-pf-testid": "pdf-popover-grounding-badge",
            title: tierLabel,
          },
        });
      }
    }

    const swatchRow = pop.createDiv({ cls: "pf-pdf-swatch-row" });
    for (const sw of PREVIEW_HIGHLIGHT_SWATCHES) {
      const btn = swatchRow.createEl("button", {
        cls: `pf-pdf-swatch${this._popoverColor === sw.id ? " is-selected" : ""}`,
        type: "button",
        attr: {
          "data-color": sw.id,
          "aria-label": lbl(sw.zh, sw.en),
          title: lbl(sw.zh, sw.en),
        },
      });
      btn.style.background = sw.hex;
      btn.addEventListener("click", () => {
        this._popoverColor = sw.id;
        swatchRow
          .querySelectorAll(".pf-pdf-swatch")
          .forEach((b) => b.classList.remove("is-selected"));
        btn.addClass("is-selected");
      });
    }

    if (params.exactText) {
      pop.createEl("div", {
        cls: "pf-pdf-popover-quote",
        text:
          params.exactText.length > 140
            ? `${params.exactText.slice(0, 140)}…`
            : params.exactText,
      });
    }

    const commentBox = pop.createEl("textarea", {
      cls: "pf-pdf-popover-comment",
      placeholder:
        t("pdf_comment_placeholder") || lbl("写下你的批注…", "Write a note…"),
      attr: { "data-pf-testid": "pdf-popover-comment" },
    });
    commentBox.value = params.existingAnn?.comment ?? "";
    commentBox.rows = 3;

    const isMac = Boolean(
      (obsidian as unknown as { Platform?: { isMacOS?: boolean } }).Platform
        ?.isMacOS
    );
    this._appendKbdHint(
      pop,
      [isMac ? "⌘" : "Ctrl", "Enter"],
      lbl("保存", "to save")
    );

    const actions = pop.createDiv({ cls: "pf-pdf-popover-actions" });
    let cancelBtnRef: HTMLButtonElement | null = null;
    let saveBtnRef: HTMLButtonElement | null = null;
    const setMutating = (busy: boolean) => {
      mutating = busy;
      if (cancelBtnRef) cancelBtnRef.disabled = busy;
      closeIcon.disabled = busy;
      if (saveBtnRef) saveBtnRef.disabled = busy;
    };

    if (params.existingAnn) {
      const existing = params.existingAnn;
      const delBtn = actions.createEl("button", {
        cls: "pf-btn pf-btn-ghost pf-pdf-popover-del-btn",
        type: "button",
        text: t("pdf_delete") || "Delete",
        attr: { "data-pf-testid": "pdf-popover-delete-btn" },
      });
      delBtn.addEventListener("click", () => {
        if (mutating) return;
        void (async () => {
          delBtn.disabled = true;
          setMutating(true);
          try {
            await this._deleteAnnotationWithUndo(existing);
            setMutating(false);
            closePop();
          } catch (err) {
            setMutating(false);
            delBtn.disabled = false;
            this.showErrorPill(formatHumanError(err));
          }
        })();
      });

      if (existing.author === "agent") {
        const adoptBtn = actions.createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          type: "button",
          text: lbl("✓ 采纳", "✓ Adopt"),
          attr: { "data-pf-testid": "pdf-popover-adopt-btn" },
        });
        adoptBtn.addEventListener("click", () => {
          if (mutating) return;
          void (async () => {
            const snapshot = this._cloneAnnotationSnapshot(existing);
            adoptBtn.disabled = true;
            setMutating(true);
            try {
              const updated = await this.plugin
                .getClient()
                .adoptAnnotation(this._state.paperKey, existing.ann_id);
              const idx = this._annotations.findIndex(
                (a) => a.ann_id === existing.ann_id
              );
              if (idx >= 0) this._annotations[idx] = updated;
              this._pushUndo({ type: "adopt", ann: snapshot });
              setMutating(false);
              closePop();
              this._refreshOverlays(updated.page ?? existing.page);
              this._syncReconstructHighlights();
              this._renderSidebarBody();
              this._emitReaderStateToCompanion();
              pfNotify(
                this.plugin,
                t("pdf_adopted_notice") || "Adopted into your annotations"
              );
            } catch (err) {
              setMutating(false);
              adoptBtn.disabled = false;
              this.showErrorPill(formatHumanError(err));
            }
          })();
        });
      }
    }

    const cancelBtn = actions.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      type: "button",
      text: t("wizard_cancel") || "Cancel",
    });
    const saveBtn = actions.createEl("button", {
      cls: "pf-btn pf-btn-primary",
      type: "button",
      text: t("pdf_save_annotation") || "Save",
      attr: { "data-pf-testid": "pdf-save-ann-btn" },
    });
    cancelBtnRef = cancelBtn;
    saveBtnRef = saveBtn;

    closeIcon.addEventListener("click", closePop);
    cancelBtn.addEventListener("click", closePop);

    const submitPopover = () => {
      if (saveBtn.disabled || mutating) return;
      saveBtn.click();
    };
    pop.addEventListener("keydown", (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Tab") {
        const focusable = Array.from(
          pop.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        ).filter(
          (el) => !el.closest("[hidden]") && !el.closest(".pf-is-hidden")
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = doc.activeElement;
        if (ev.shiftKey) {
          if (active === first || !pop.contains(active)) {
            ev.preventDefault();
            last.focus();
          }
        } else if (active === last || !pop.contains(active)) {
          ev.preventDefault();
          first.focus();
        }
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        ev.stopPropagation();
        submitPopover();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closePop();
      }
    });

    // Auto-focus note input immediately so researcher can type without an extra click
    try {
      commentBox.focus();
      const len = commentBox.value.length;
      commentBox.setSelectionRange?.(len, len);
    } catch {
      // Non-fatal in minimal test DOM
    }
    const win = this._domWin();
    if (typeof win?.requestAnimationFrame === "function") {
      win.requestAnimationFrame(() => {
        if (commentBox.isConnected) {
          try {
            commentBox.focus();
          } catch {
            // ignore
          }
        }
      });
    }

    saveBtn.addEventListener("click", () => {
      if (mutating) return;
      void (async () => {
        setMutating(true);
        try {
          const client = this.plugin.getClient();
          const key = this._state.paperKey;
          if (params.existingAnn) {
            const prev = {
              color: params.existingAnn.color,
              comment: params.existingAnn.comment ?? "",
              intent: params.existingAnn.intent,
              tags: Array.isArray(params.existingAnn.tags)
                ? [...params.existingAnn.tags]
                : undefined,
              style: params.existingAnn.style
                ? { ...params.existingAnn.style }
                : undefined,
            };
            const upd = await client.updateAnnotation(
              key,
              params.existingAnn.ann_id,
              {
                color: this._popoverColor,
                comment: commentBox.value.trim(),
              }
            );
            const idx = this._annotations.findIndex(
              (a) => a.ann_id === upd.ann_id
            );
            if (idx >= 0) this._annotations[idx] = upd;
            this._pushUndo({
              type: "update",
              annId: upd.ann_id,
              page: upd.page ?? params.existingAnn.page,
              prev,
            });
          } else {
            const saved = await client.addAnnotation(key, {
              page: params.page,
              rects: params.rects,
              kind: params.kind,
              color: this._popoverColor,
              intent: "general",
              exact_text: params.exactText,
              comment: commentBox.value.trim(),
              style: this._activeTextAnchorStyle(params.kind),
            });
            this._annotations.push(saved);
            this._pushUndo({
              type: "create",
              annId: saved.ann_id,
              page: saved.page ?? params.page,
            });
            if (saved.embed_wikilink && navigator.clipboard?.writeText) {
              try {
                await navigator.clipboard.writeText(saved.embed_wikilink);
                pfNotify(
                  this.plugin,
                  t("pdf_crop_copied") || "Copied embed link"
                );
              } catch {
                // Clipboard non-critical
              }
            }
          }
          setMutating(false);
          closePop();
          this._refreshOverlays(params.existingAnn?.page ?? params.page);
          this._syncReconstructHighlights();
          this._renderSidebarBody();
          this._emitReaderStateToCompanion();
          this.dismissErrorPill();
        } catch (err) {
          setMutating(false);
          this.showErrorPill(formatHumanError(err));
        }
      })();
    });
  }

  private _rebuildAnnsByPage(): void {
    const byPage = new Map<number, PdfAnnotationDto[]>();
    const anns = this._annotations;
    const showAgent = this._showAgentLayer;
    for (let i = 0; i < anns.length; i++) {
      const ann = anns[i];
      if (ann.author === "agent" && !showAgent) continue;
      let list = byPage.get(ann.page);
      if (!list) {
        list = [];
        byPage.set(ann.page, list);
      }
      list.push(ann);
    }
    this._annsByPage = byPage;
    this._annsByPageVer = this._overlayVer;
  }

  private _getAnnsForPage(pageNumber: number): PdfAnnotationDto[] {
    if (this._annsByPageVer !== this._overlayVer) {
      this._rebuildAnnsByPage();
    }
    return this._annsByPage.get(pageNumber) ?? [];
  }

  private _refreshOverlays(targetPage?: number): void {
    if (targetPage !== undefined) {
      const pageEl = this._pageEls.get(targetPage);
      const showAgent = this._showAgentLayer;
      const list: PdfAnnotationDto[] = [];
      for (let i = 0; i < this._annotations.length; i++) {
        const ann = this._annotations[i];
        if (ann.page !== targetPage) continue;
        if (ann.author === "agent" && !showAgent) continue;
        list.push(ann);
      }
      if (this._annsByPageVer === this._overlayVer) {
        if (list.length > 0) this._annsByPage.set(targetPage, list);
        else this._annsByPage.delete(targetPage);
      }
      if (pageEl) {
        this._renderPageOverlays(targetPage, pageEl, list);
      }
      return;
    }
    // Viewport-lazy dirty-page refresh: group once in O(A), rebuild ONLY
    // currently visible pages immediately, and leave off-screen pages marked
    // dirty via `_overlayVer` so they mount lazily on scroll or jump.
    this._overlayVer += 1;
    this._rebuildAnnsByPage();
    const { visible } = this._getVisiblePageRange();
    const mounted = new Set<number>(visible);
    if (this._currentPage >= 1) mounted.add(this._currentPage);
    for (const pageNumber of mounted) {
      const pageEl = this._pageEls.get(pageNumber);
      if (!pageEl) continue;
      this._renderPageOverlays(
        pageNumber,
        pageEl,
        this._annsByPage.get(pageNumber) ?? []
      );
    }
  }

  private _clearHoverTimers(): void {
    if (this._hoverShowTimer) {
      clearTimeout(this._hoverShowTimer);
      this._hoverShowTimer = null;
    }
    if (this._hoverHideTimer) {
      clearTimeout(this._hoverHideTimer);
      this._hoverHideTimer = null;
    }
  }

  private _dismissHoverCard(immediate = false): void {
    this._clearHoverTimers();
    if (immediate) {
      this._hoverCardEl?.remove();
      this._hoverCardEl = null;
      this._hoverAnnId = null;
      return;
    }
    this._hoverHideTimer = setTimeout(() => {
      this._hoverHideTimer = null;
      this._hoverCardEl?.remove();
      this._hoverCardEl = null;
      this._hoverAnnId = null;
    }, 180);
  }

  private _closeVisualLightbox(restoreFocus = true): void {
    const wasOpen = this._lightboxEl !== null;
    if (this._lightboxRevealTimer !== null) {
      clearTimeout(this._lightboxRevealTimer);
      this._lightboxRevealTimer = null;
    }
    this._getLayerStack()?.unregister(`${this._layerPrefix}:lightbox`);
    this._lightboxEl?.remove();
    this._lightboxEl = null;
    const prev = this._lightboxPrevFocus;
    this._lightboxPrevFocus = null;
    if (wasOpen && restoreFocus) {
      this._restoreFocusAfterOverlayClose(prev);
    }
  }

  private _openVisualLightbox(
    title: string,
    renderFn: (host: HTMLElement) => void,
    opts?: {
      jumpPage?: number;
      onJumpToPage?: () => void;
    }
  ): void {
    const doc = this._domDoc();
    const activeEl = doc.activeElement;
    const prevFocus =
      activeEl instanceof HTMLElement &&
      this.contentEl?.contains(activeEl) &&
      activeEl !== this.contentEl &&
      (!this._lightboxEl || !this._lightboxEl.contains(activeEl))
        ? activeEl
        : null;
    this._closeVisualLightbox(false);
    if (!this.contentEl) return;
    this._lightboxPrevFocus = prevFocus;
    const backdrop = this.contentEl.createDiv({
      cls: "pf-pdf-visual-lightbox is-darkroom",
      attr: {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": title,
        "data-pf-testid": "pdf-visual-lightbox",
      },
    });
    backdrop.tabIndex = -1;
    this._lightboxEl = backdrop;
    this._ensureFallbackEscListener();
    this._getLayerStack()?.register(
      `${this._layerPrefix}:lightbox`,
      () => {
        this._closeVisualLightbox(true);
      },
      { priority: LAYER_PRIORITY.lightbox, element: backdrop }
    );
    const card = backdrop.createDiv({
      cls: "pf-pdf-visual-lightbox-card pf-elev-floating",
    });
    const head = card.createDiv({ cls: "pf-pdf-visual-lightbox-head" });
    head.createEl("span", { cls: "pf-pdf-visual-lightbox-title", text: title });

    const controls = head.createDiv({
      cls: "pf-pdf-visual-lightbox-controls",
    });
    if (opts?.onJumpToPage) {
      const jumpLabel = opts.jumpPage
        ? lbl(`跳至第 ${opts.jumpPage} 页`, `Jump to p.${opts.jumpPage}`)
        : lbl("跳至所在页", "Jump to page");
      const jumpBtn = controls.createEl("button", {
        cls: "pf-btn pf-btn-ghost pf-btn-sm pf-pdf-visual-lightbox-jump-btn",
        type: "button",
        text: jumpLabel,
        attr: {
          "data-pf-testid": "pdf-lightbox-jump-page",
          "aria-label": jumpLabel,
          title: jumpLabel,
        },
      });
      jumpBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._closeVisualLightbox(false);
        opts.onJumpToPage?.();
      });
    }

    let zoom = 1;
    const zoomOutBtn = createPfIconBtn(controls, {
      icon: "minus",
      label: lbl("缩小", "Zoom out"),
      cls: "pf-pdf-icon-btn",
      testid: "pdf-lightbox-zoom-out",
    });
    const zoomLabel = controls.createEl("span", {
      cls: "pf-pdf-visual-lightbox-zoom pf-tnum",
      text: "100%",
      attr: { "data-pf-testid": "pdf-lightbox-zoom-label" },
    });
    const zoomInBtn = createPfIconBtn(controls, {
      icon: "plus",
      label: lbl("放大", "Zoom in"),
      cls: "pf-pdf-icon-btn",
      testid: "pdf-lightbox-zoom-in",
    });
    const closeLabel = t("lightbox_close") || lbl("关闭 (Esc)", "Close (Esc)");
    const closeBtn = createPfIconBtn(controls, {
      icon: "x",
      label: closeLabel,
      cls: "pf-pdf-icon-btn",
      testid: "pdf-lightbox-close-btn",
    });
    closeBtn.addEventListener("click", () => this._closeVisualLightbox(true));
    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) this._closeVisualLightbox(true);
    });

    const body = card.createDiv({ cls: "pf-pdf-visual-lightbox-body" });
    renderFn(body);

    const visualEl = body.querySelector<HTMLElement>("img, svg, canvas");
    if (visualEl?.tagName === "IMG") {
      visualEl.classList.add("pf-pdf-visual-lightbox-img");
    }

    const applyZoom = (next: number) => {
      zoom = Math.max(0.5, Math.min(3.0, Math.round(next * 100) / 100));
      const zoomedIn = zoom > 1;
      body.classList.toggle("is-zoomed", zoomedIn);
      if (visualEl) {
        visualEl.classList.toggle("is-zoomed", zoomedIn);
        if (
          zoomedIn &&
          visualEl instanceof HTMLImageElement &&
          visualEl.naturalWidth > 0
        ) {
          const baseW = Math.min(
            visualEl.naturalWidth,
            Math.max(240, (body.clientWidth || 780) - 32)
          );
          visualEl.style.setProperty("width", `${Math.round(baseW * zoom)}px`);
          visualEl.style.removeProperty("transform");
        } else {
          visualEl.style.removeProperty("width");
          if (zoom === 1) {
            visualEl.style.removeProperty("transform");
          } else {
            visualEl.style.setProperty("transform", `scale(${zoom})`);
          }
        }
      }
      zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    };

    zoomOutBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      applyZoom(zoom - 0.25);
    });
    zoomInBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      applyZoom(zoom + 0.25);
    });
    if (visualEl) {
      visualEl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        applyZoom(zoom > 1.05 ? 1 : 2);
      });
    }

    if (visualEl instanceof HTMLImageElement) {
      const alreadyReady = visualEl.complete && visualEl.naturalWidth > 0;
      if (!alreadyReady) {
        backdrop.classList.add("is-preloading");
      }
      let revealed = alreadyReady;
      const reveal = () => {
        if (revealed) return;
        revealed = true;
        if (this._lightboxRevealTimer !== null) {
          clearTimeout(this._lightboxRevealTimer);
          this._lightboxRevealTimer = null;
        }
        if (this._lightboxEl === backdrop) {
          backdrop.classList.remove("is-preloading");
        }
      };
      visualEl.addEventListener(
        "error",
        () => {
          reveal();
          if (visualEl.parentElement === body) {
            visualEl.remove();
            body.createDiv({
              cls: "pf-pdf-visual-lightbox-error",
              text: lbl(
                "图片加载失败，请确认原文资源已生成",
                "Failed to load figure image"
              ),
            });
          }
        },
        { once: true }
      );
      if (!alreadyReady) {
        visualEl.addEventListener("load", reveal, { once: true });
        if (typeof visualEl.decode === "function") {
          void visualEl.decode().then(reveal, reveal);
        }
        this._lightboxRevealTimer = setTimeout(reveal, 60);
      }
    }

    try {
      closeBtn.focus({ preventScroll: true });
    } catch {
      closeBtn.focus?.();
    }
  }

  private _renderAnnotationBadges(
    container: HTMLElement,
    ann: PdfAnnotationDto
  ): void {
    const row = container.createDiv({ cls: "pf-pdf-status-badges" });
    const vStatus =
      ann.style?.verification_status ||
      (ann.kind === "margin" || ann.grounding_tier === "margin_fallback"
        ? "margin_fallback"
        : "exact");
    const isVerified = vStatus !== "margin_fallback" && vStatus !== "unmatched";
    row.createEl("span", {
      cls: `pf-pdf-ground-badge ${isVerified ? "is-verified" : "is-margin"}`,
      text: isVerified
        ? t("pdf_verified_grounding") || lbl("原文定位", "Source verified")
        : t("pdf_margin_grounding") || lbl("页边批注", "Margin note"),
    });
    if (ann.author === "agent") {
      row.createEl("span", {
        cls: "pf-pdf-review-badge",
        text: t("pdf_ai_unreviewed") || "AI · Unreviewed",
      });
    }
  }

  private _renderLinkedAnchorChips(
    container: HTMLElement,
    ann: PdfAnnotationDto
  ): void {
    const linked = ann.style?.linked_anchors;
    if (!Array.isArray(linked) || linked.length === 0) return;
    const bar = container.createDiv({ cls: "pf-pdf-linked-bar" });
    for (const la of linked) {
      if (!la || !la.page) continue;
      const chipLabel =
        (la.label ? `${la.label} · p.${la.page}` : "") ||
        `${t("pdf_linked_evidence") || "Cross-ref"} p.${la.page}`;
      const chip = bar.createEl("button", {
        cls: "pf-pdf-linked-chip",
        type: "button",
        text: `↔ ${chipLabel}`,
        attr: {
          "data-pf-testid": "pdf-linked-anchor-chip",
          title: la.exact_text || chipLabel,
        },
      });
      chip.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._dismissHoverCard(true);
        this.scrollToPage(la.page, undefined, la.rects?.[0]);
      });
    }
  }

  private _showHoverCard(
    pageEl: HTMLElement,
    anchorEl: Element,
    ann: PdfAnnotationDto
  ): void {
    if (this._popoverEl || !ann.comment?.trim()) return;
    if (this._hoverAnnId === ann.ann_id && this._hoverCardEl?.isConnected)
      return;
    this._dismissHoverCard(true);

    const card = pageEl.createDiv({
      cls: `pf-pdf-hover-card pf-elev-floating${ann.author === "agent" ? " is-agent" : ""}`,
      attr: {
        "data-pf-testid": "pdf-hover-card",
        "data-ann-id": ann.ann_id,
      },
    });
    this._hoverCardEl = card;
    this._hoverAnnId = ann.ann_id;

    // Position neatly right below/beside the highlighted rect within page bounds
    const r = ann.rects?.[0] ?? [0.1, 0.15, 0.4, 0.18];
    const leftPct = Math.max(2, Math.min(54, Math.round(r[0] * 100)));
    const topPct = Math.max(2, Math.min(82, Math.round(r[3] * 100) + 1));
    card.style.left = `${leftPct}%`;
    card.style.top = `${topPct}%`;

    card.addEventListener("mouseenter", () => {
      if (this._hoverHideTimer) {
        clearTimeout(this._hoverHideTimer);
        this._hoverHideTimer = null;
      }
    });
    card.addEventListener("mouseleave", () => {
      this._dismissHoverCard(false);
    });
    card.addEventListener("mousedown", (ev) => ev.stopPropagation());
    card.addEventListener("click", (ev) => ev.stopPropagation());

    const head = card.createDiv({ cls: "pf-pdf-hover-head" });
    this._renderAnnotationBadges(head, ann);

    const body = card.createDiv({ cls: "pf-pdf-hover-body" });
    renderRichAnnotationContent({
      app: this.app,
      markdown: ann.comment,
      containerEl: body,
      sourcePath: this._ctx?.note_rel_path || "",
      component: this._mdComponent,
      compact: true,
      onOpenLightbox: (title, fn) => this._openVisualLightbox(title, fn),
    });

    this._renderLinkedAnchorChips(card, ann);

    const actions = card.createDiv({ cls: "pf-pdf-hover-actions" });
    if (ann.author === "agent") {
      const adoptBtn = actions.createEl("button", {
        cls: "pf-btn pf-btn-secondary",
        type: "button",
        text: t("pdf_adopt_btn") || "Adopt",
        attr: { "data-pf-testid": "pdf-hover-adopt-btn" },
      });
      adoptBtn.addEventListener("click", () => {
        adoptBtn.disabled = true;
        const snapshot = this._cloneAnnotationSnapshot(ann);
        void (async () => {
          try {
            const updated = await this.plugin
              .getClient()
              .adoptAnnotation(this._state.paperKey, ann.ann_id);
            const idx = this._annotations.findIndex(
              (a) => a.ann_id === ann.ann_id
            );
            if (idx >= 0) this._annotations[idx] = updated;
            this._pushUndo({ type: "adopt", ann: snapshot });
            this._dismissHoverCard(true);
            this._refreshOverlays(updated.page ?? ann.page);
            this._syncReconstructHighlights();
            this._renderSidebarBody();
            this._emitReaderStateToCompanion();
            pfNotify(
              this.plugin,
              t("pdf_adopted_notice") || "Adopted into your annotations"
            );
          } catch (err) {
            adoptBtn.disabled = false;
            this.showErrorPill(formatHumanError(err));
          }
        })();
      });
    }
    const editBtn = actions.createEl("button", {
      cls: "pf-btn pf-btn-ghost",
      type: "button",
      text: lbl("编辑 / 详情", "Edit"),
      attr: { "data-pf-testid": "pdf-hover-edit-btn" },
    });
    editBtn.addEventListener("click", () => {
      this._dismissHoverCard(true);
      this._openCreatePopover({
        anchorEl: pageEl,
        page: ann.page,
        rects: ann.rects,
        kind: ann.kind,
        exactText: ann.exact_text,
        existingAnn: ann,
      });
    });
    void anchorEl;
  }

  private _renderMarginRail(
    pageEl: HTMLElement,
    pageAnns: PdfAnnotationDto[]
  ): void {
    const pageNumber =
      pageAnns[0]?.page ?? (Number(pageEl.getAttribute?.("data-page")) || 0);
    this._unloadMarginMdComponents(pageNumber);
    const existingRail = pageEl.querySelector(".pf-pdf-margin-rail");
    existingRail?.remove();
    if (!this._showMarginRail) return;
    const withComment = pageAnns.filter((a) => Boolean(a.comment?.trim()));
    if (withComment.length === 0) return;

    const rail = pageEl.createDiv({
      cls: "pf-pdf-margin-rail",
      attr: { "data-pf-testid": "pdf-margin-rail" },
    });
    const pageH = Math.max(600, pageEl.clientHeight || 800);
    const sorted = [...withComment].sort(
      (a, b) => (a.rects?.[0]?.[1] ?? 0) - (b.rects?.[0]?.[1] ?? 0)
    );

    const cardRecords: Array<{
      ann: PdfAnnotationDto;
      card: HTMLElement;
      targetTopPx: number;
      fallbackHeightPx: number;
    }> = [];
    const pageComponents: obsidian.Component[] = [];
    this._marginMdComponents.set(pageNumber, pageComponents);

    for (const ann of sorted) {
      const targetTopPx = Math.max(
        8,
        Math.round((ann.rects?.[0]?.[1] ?? 0.05) * pageH)
      );
      const fallbackHeightPx = hasRichVisualSyntax(ann.comment) ? 148 : 88;
      const isActive = this._activeMarginAnnId === ann.ann_id;
      const authorLabel =
        ann.author === "agent"
          ? lbl("AI 导读批注", "AI Guide note")
          : lbl("我的批注", "My note");
      const card = rail.createDiv({
        cls: `pf-pdf-margin-card${ann.author === "agent" ? " is-agent" : ""}${isActive ? " is-active-pin" : ""}`,
        attr: {
          "data-pf-testid": "pdf-margin-card",
          "data-ann-id": ann.ann_id,
          role: "button",
          tabindex: "0",
          "aria-label": lbl(
            `${authorLabel}（第 ${ann.page} 页）：${(ann.comment || "").slice(0, 48)}`,
            `${authorLabel} (p.${ann.page}): ${(ann.comment || "").slice(0, 48)}`
          ),
        },
      });
      card.style.top = `${targetTopPx}px`;

      const head = card.createDiv({ cls: "pf-pdf-margin-head" });
      this._renderAnnotationBadges(head, ann);
      const body = card.createDiv({ cls: "pf-pdf-margin-body" });
      const cardMdComp = createSafeComponent();
      cardMdComp.load?.();
      pageComponents.push(cardMdComp);
      renderRichAnnotationContent({
        app: this.app,
        markdown: ann.comment,
        containerEl: body,
        sourcePath: this._ctx?.note_rel_path || "",
        component: cardMdComp,
        compact: !hasRichVisualSyntax(ann.comment),
        onOpenLightbox: (title, fn) => this._openVisualLightbox(title, fn),
      });
      this._renderLinkedAnchorChips(card, ann);

      const activateCard = () => {
        this._activeMarginAnnId = ann.ann_id;
        this.scrollToPage(ann.page, ann.ann_id);
        this._applyMarginRailLayout(cardRecords);
      };
      const editCard = () => {
        this._openCreatePopover({
          anchorEl: pageEl,
          page: ann.page,
          rects: ann.rects,
          kind: ann.kind,
          exactText: ann.exact_text,
          existingAnn: ann,
        });
      };

      card.addEventListener("click", (ev) => {
        const tEl = ev.target as HTMLElement | null;
        if (tEl?.closest?.("button, a")) return;
        activateCard();
      });
      card.addEventListener("dblclick", () => {
        editCard();
      });
      card.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        const tEl = ev.target as HTMLElement | null;
        if (
          tEl &&
          tEl !== card &&
          tEl.closest?.("button, a, input, textarea")
        ) {
          return;
        }
        if (ev.key === "Enter" && ev.shiftKey) {
          ev.preventDefault();
          ev.stopPropagation();
          editCard();
        } else if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ev.stopPropagation();
          activateCard();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          this._activeMarginAnnId = null;
          this._applyMarginRailLayout(cardRecords);
          this._focusPdfSurface();
        }
      });

      cardRecords.push({ ann, card, targetTopPx, fallbackHeightPx });
    }

    // Measure-aware pass using real card offsetHeight (falls back cleanly in headless DOMs)
    this._applyMarginRailLayout(cardRecords);
    const raf = this._domWin().requestAnimationFrame;
    if (typeof raf === "function") {
      raf(() => {
        if (rail.isConnected) {
          this._applyMarginRailLayout(cardRecords);
        }
      });
    }
  }

  private _applyMarginRailLayout(
    records: Array<{
      ann: PdfAnnotationDto;
      card: HTMLElement;
      targetTopPx: number;
      fallbackHeightPx: number;
    }>
  ): void {
    const placed = layoutMarginRailCards(
      records.map((r) => ({
        id: r.ann.ann_id,
        targetTopPx: r.targetTopPx,
        measuredHeightPx: r.card.offsetHeight || r.fallbackHeightPx,
        isActive: this._activeMarginAnnId === r.ann.ann_id,
      })),
      { minTopPx: 8, gapPx: 8 }
    );
    const topById = new Map(placed.map((p) => [p.id, p.topPx]));
    for (const r of records) {
      const topPx = topById.get(r.ann.ann_id);
      if (topPx !== undefined) {
        r.card.style.top = `${topPx}px`;
      }
      r.card.classList.toggle(
        "is-active-pin",
        this._activeMarginAnnId === r.ann.ann_id
      );
    }
  }

  private _renderInlineVisualCard(
    layer: HTMLElement,
    pageEl: HTMLElement,
    ann: PdfAnnotationDto
  ): void {
    const doc = this._domDoc();
    const vr = ann.style?.visual_rect ??
      ann.rects?.[0] ?? [0.52, 0.12, 0.96, 0.42];
    const card = doc.createElement("div");
    card.className = `pf-pdf-inline-visual-card pf-elev-floating${ann.author === "agent" ? " is-agent" : ""}`;
    card.setAttribute("data-ann-id", ann.ann_id);
    card.setAttribute("data-pf-testid", "pdf-inline-visual-card");
    card.style.left = `${Math.max(2, Math.min(62, vr[0] * 100))}%`;
    card.style.top = `${Math.max(2, Math.min(82, vr[1] * 100))}%`;
    card.style.width = `${Math.max(26, Math.min(48, (vr[2] - vr[0]) * 100 || 36))}%`;

    const head = doc.createElement("div");
    head.className = "pf-pdf-inline-visual-head";
    const badge = doc.createElement("span");
    badge.className = "pf-pdf-ann-agent-badge";
    badge.textContent = ann.lens
      ? `AI · ${this._formatLensLabel(ann.lens)}`
      : "AI";
    head.appendChild(badge);

    const actionsWrap = doc.createElement("div");
    actionsWrap.className = "pf-pdf-inline-visual-actions";
    const collapseBtn = createPfIconBtn(actionsWrap, {
      icon: "chevron-down",
      label: t("pdf_collapse_visual") || "Collapse",
      cls: "pf-pdf-icon-btn",
      testid: "pdf-inline-visual-collapse",
    });
    const zoomBtn = createPfIconBtn(actionsWrap, {
      icon: "maximize-2",
      label: t("pdf_expand_visual") || "Expand diagram",
      cls: "pf-pdf-icon-btn",
      testid: "pdf-inline-visual-expand",
    });
    head.appendChild(actionsWrap);
    card.appendChild(head);

    const body = doc.createElement("div");
    body.className = "pf-pdf-inline-visual-body";
    renderRichAnnotationContent({
      app: this.app,
      markdown: ann.comment || "",
      containerEl: body,
      sourcePath: this._ctx?.note_rel_path || "",
      component: this._mdComponent,
      compact: false,
      onOpenLightbox: (title, fn) => this._openVisualLightbox(title, fn),
    });
    card.appendChild(body);
    this._renderLinkedAnchorChips(card, ann);

    collapseBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      card.classList.toggle("is-collapsed");
    });
    zoomBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this._openVisualLightbox(
        ann.section_path || lbl("可视化精读批注", "Visual Annotation"),
        (host) =>
          renderRichAnnotationContent({
            app: this.app,
            markdown: ann.comment || "",
            containerEl: host,
            sourcePath: this._ctx?.note_rel_path || "",
            component: this._mdComponent,
            compact: false,
          })
      );
    });
    card.addEventListener("mousedown", (ev) => ev.stopPropagation());
    card.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.("button, a")) return;
      ev.stopPropagation();
      this._openCreatePopover({
        anchorEl: pageEl,
        page: ann.page,
        rects: ann.rects,
        kind: ann.kind,
        exactText: ann.exact_text,
        existingAnn: ann,
      });
    });

    layer.appendChild(card);
  }

  private _bindOverlayAnnotationEvents(
    el: Element,
    layer: HTMLElement,
    pageEl: HTMLElement,
    ann: PdfAnnotationDto
  ): void {
    el.addEventListener("mouseenter", () => {
      queryAllSafe(
        layer,
        `[data-ann-id="${escapeAnnIdForSelector(ann.ann_id)}"]`
      ).forEach((node) => node.classList.add("is-ann-hover"));
      if (ann.comment?.trim() && ann.kind !== "visual") {
        if (this._hoverHideTimer) {
          clearTimeout(this._hoverHideTimer);
          this._hoverHideTimer = null;
        }
        if (this._hoverShowTimer) clearTimeout(this._hoverShowTimer);
        this._hoverShowTimer = setTimeout(() => {
          this._hoverShowTimer = null;
          this._showHoverCard(pageEl, el, ann);
        }, 380);
      }
    });
    el.addEventListener("mouseleave", () => {
      queryAllSafe(
        layer,
        `[data-ann-id="${escapeAnnIdForSelector(ann.ann_id)}"]`
      ).forEach((node) => node.classList.remove("is-ann-hover"));
      if (this._hoverShowTimer) {
        clearTimeout(this._hoverShowTimer);
        this._hoverShowTimer = null;
      }
      if (this._hoverAnnId === ann.ann_id) {
        this._dismissHoverCard(false);
      }
    });
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this._dismissHoverCard(true);
      this._openCreatePopover({
        anchorEl: pageEl,
        page: ann.page,
        rects: ann.rects,
        kind: ann.kind,
        exactText: ann.exact_text,
        existingAnn: ann,
      });
    });
  }

  private _renderPageOverlays(
    pageNumber: number,
    pageEl: HTMLElement,
    preFilteredAnns?: PdfAnnotationDto[]
  ): void {
    const layer = pageEl.querySelector(
      ".pf-pdf-overlay-layer"
    ) as HTMLElement | null;
    if (!layer) return;
    this._pageOverlayVer.set(pageNumber, this._overlayVer);
    layer.empty();
    this._renderSearchHighlightsForPage(pageNumber, pageEl);

    const pageAnns = preFilteredAnns ?? this._getAnnsForPage(pageNumber);
    if (pageAnns.length === 0) {
      pageEl.querySelector(".pf-pdf-margin-rail")?.remove();
      return;
    }

    const needsSvg = pageAnns.some(
      (a) => a.kind === "shape" || a.kind === "ink"
    );
    const doc = this._domDoc();
    let svgEl: SVGSVGElement | null = null;
    if (needsSvg) {
      svgEl = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
      svgEl.setAttribute("class", "pf-pdf-svg-layer");
      svgEl.setAttribute("viewBox", "0 0 1000 1000");
      svgEl.setAttribute("preserveAspectRatio", "none");
      layer.appendChild(svgEl);
    }

    const frag = doc.createDocumentFragment();
    for (const ann of pageAnns) {
      if (ann.kind === "visual") {
        this._renderInlineVisualCard(layer, pageEl, ann);
        continue;
      }

      if (ann.kind === "ink" && svgEl) {
        const pts = ann.style?.points || [];
        if (pts.length >= 2) {
          const pl = doc.createElementNS(
            "http://www.w3.org/2000/svg",
            "polyline"
          );
          pl.setAttribute(
            "points",
            pts.map((p) => `${p[0] * 1000},${p[1] * 1000}`).join(" ")
          );
          pl.setAttribute("fill", "none");
          pl.setAttribute("stroke", ann.style?.stroke_color || "#d64545");
          pl.setAttribute(
            "stroke-width",
            String((ann.style?.stroke_width || 2) * 2)
          );
          pl.setAttribute("stroke-linecap", "round");
          pl.setAttribute("stroke-linejoin", "round");
          pl.setAttribute("data-ann-id", ann.ann_id);
          const strokePointerMode = "stroke";
          pl.style.pointerEvents = strokePointerMode;
          pl.classList.add("pf-cursor-pointer");
          this._bindOverlayAnnotationEvents(pl, layer, pageEl, ann);
          svgEl.appendChild(pl);
        }
        continue;
      }

      if (ann.kind === "shape" && svgEl) {
        const r = ann.rects?.[0] ?? [0.1, 0.1, 0.3, 0.3];
        const shapeEl = this._renderSvgShape(
          svgEl,
          ann.style?.shape_type || "rect",
          {
            rect: [r[0], r[1], r[2], r[3]],
            points: ann.style?.points,
            stroke: ann.style?.stroke_color || "#d64545",
            fill:
              !ann.style?.fill_color || ann.style.fill_color === "transparent"
                ? "none"
                : ann.style.fill_color,
            strokeWidth: ann.style?.stroke_width || 2,
            idSeed: ann.ann_id,
          }
        );
        if (shapeEl) {
          shapeEl.setAttribute("data-ann-id", ann.ann_id);
          const hasFill = Boolean(
            ann.style?.fill_color && ann.style.fill_color !== "transparent"
          );
          shapeEl.style.pointerEvents = hasFill ? "visiblePainted" : "stroke";
          shapeEl.classList.add("pf-cursor-pointer");
          this._bindOverlayAnnotationEvents(shapeEl, layer, pageEl, ann);
        }
        continue;
      }

      const clsStr = buildPdfAnnotationBoxClasses({
        color: ann.color,
        kind: ann.kind as PdfAnnotationBoxKind,
        author: ann.author,
      }).join(" ");

      const viewLang =
        this._liveTrans.getMode() === "translated"
          ? this._resolveTransTargetLang()
          : "original";
      const annLang = ann.style?.anchor_lang || "original";
      const isTextHighlight =
        ann.kind === "highlight" ||
        ann.kind === "underline" ||
        ann.kind === "strikethrough";
      const isCrossLang = isTextHighlight && annLang !== viewLang;

      const lineRects = ann.rects || [];
      if (isCrossLang && lineRects.length > 0) {
        // Cross-language text highlight: avoid slapping shifted line rects over
        // unrelated words in the other language. Render a clean column-margin
        // anchor bar instead, plus Alt-peek support when holding Alt in
        // translated mode to reveal native English highlights.
        let minTop = 1;
        let maxBot = 0;
        let minLeft = 1;
        for (const r of lineRects) {
          minTop = Math.min(minTop, r[1]);
          maxBot = Math.max(maxBot, r[3]);
          minLeft = Math.min(minLeft, r[0]);
        }
        const bar = doc.createElement("div");
        const colorCls =
          PDF_ANNOTATION_COLOR_CLASSES[ann.color as AnnotationColor] ??
          PDF_ANNOTATION_COLOR_CLASSES[PDF_ANNOTATION_DEFAULT_COLOR];
        bar.className = `${PDF_ANNOTATION_BOX_CLASS} pf-pdf-crosslang-anchor ${colorCls}`;
        bar.setAttribute("data-ann-id", ann.ann_id);
        bar.setAttribute("data-pf-testid", "pdf-crosslang-anchor");
        bar.setAttribute("data-anchor-lang", annLang);
        const colX = minLeft > 0.48 ? 0.488 : 0.014;
        bar.style.left = `${colX * 100}%`;
        bar.style.top = `${Math.max(0.01, minTop) * 100}%`;
        bar.style.height = `${Math.max(0.016, maxBot - minTop) * 100}%`;
        const langBadge =
          annLang === "original"
            ? lbl("原文批注", "Original highlight")
            : lbl("译文批注", "Translated highlight");
        bar.title =
          `[${langBadge}] ${ann.exact_text || ""}${ann.comment ? `\n${ann.comment}` : ""}`.trim();
        this._bindOverlayAnnotationEvents(bar, layer, pageEl, ann);
        frag.appendChild(bar);

        if (annLang === "original" && viewLang !== "original") {
          lineRects.forEach((rect, lineIdx) => {
            const peek = doc.createElement("div");
            peek.className = `${clsStr} pf-pdf-crosslang-native-peek`;
            peek.setAttribute("data-ann-id", ann.ann_id);
            peek.setAttribute("data-ann-line-idx", String(lineIdx));
            peek.style.left = `${rect[0] * 100}%`;
            peek.style.top = `${rect[1] * 100}%`;
            peek.style.width = `${Math.max(0.5, (rect[2] - rect[0]) * 100)}%`;
            peek.style.height = `${Math.max(0.5, (rect[3] - rect[1]) * 100)}%`;
            frag.appendChild(peek);
          });
        }
      } else {
        lineRects.forEach((rect, lineIdx) => {
          const box = doc.createElement("div");
          box.className = clsStr;
          box.setAttribute("data-ann-id", ann.ann_id);
          box.setAttribute("data-ann-line-idx", String(lineIdx));
          box.style.left = `${rect[0] * 100}%`;
          box.style.top = `${rect[1] * 100}%`;
          box.style.width = `${Math.max(0.5, (rect[2] - rect[0]) * 100)}%`;
          box.style.height = `${Math.max(0.5, (rect[3] - rect[1]) * 100)}%`;

          if (ann.kind === "textbox") {
            box.textContent = ann.comment || ann.exact_text || "";
            box.style.fontSize = `${ann.style?.font_size || 14}px`;
            box.style.color = ann.style?.stroke_color || "#1c1b19";
          } else if (ann.kind === "note") {
            setPfIcon(box, "sticky-note", 14);
            box.title = ann.comment || lbl("便签批注", "Sticky Note");
          }

          this._bindOverlayAnnotationEvents(box, layer, pageEl, ann);
          frag.appendChild(box);
        });
      }

      if (ann.style?.visual_placement === "inline") {
        this._renderInlineVisualCard(layer, pageEl, ann);
      }
    }
    if (frag.childNodes.length > 0) {
      layer.appendChild(frag);
    }
    this._renderMarginRail(pageEl, pageAnns);
  }

  private _renderSvgShape(
    svg: SVGSVGElement,
    shapeType: ShapeSubtype,
    opts: {
      rect: [number, number, number, number];
      points?: number[][];
      stroke: string;
      fill: string;
      strokeWidth: number;
      idSeed: string;
    }
  ): SVGElement {
    const doc = this._domDoc();
    const [x0, y0, x1, y1] = opts.rect;
    const sw = String(opts.strokeWidth * 2);
    if (shapeType === "rect") {
      const el = doc.createElementNS("http://www.w3.org/2000/svg", "rect");
      el.setAttribute("x", String(x0 * 1000));
      el.setAttribute("y", String(y0 * 1000));
      el.setAttribute("width", String(Math.max(4, (x1 - x0) * 1000)));
      el.setAttribute("height", String(Math.max(4, (y1 - y0) * 1000)));
      el.setAttribute("rx", "4");
      el.setAttribute("stroke", opts.stroke);
      el.setAttribute("fill", opts.fill);
      el.setAttribute("stroke-width", sw);
      svg.appendChild(el);
      return el;
    }
    if (shapeType === "ellipse") {
      const el = doc.createElementNS("http://www.w3.org/2000/svg", "ellipse");
      el.setAttribute("cx", String(((x0 + x1) / 2) * 1000));
      el.setAttribute("cy", String(((y0 + y1) / 2) * 1000));
      el.setAttribute("rx", String(Math.max(4, ((x1 - x0) / 2) * 1000)));
      el.setAttribute("ry", String(Math.max(4, ((y1 - y0) / 2) * 1000)));
      el.setAttribute("stroke", opts.stroke);
      el.setAttribute("fill", opts.fill);
      el.setAttribute("stroke-width", sw);
      svg.appendChild(el);
      return el;
    }

    const p0 = opts.points?.[0] ?? [x0, y0];
    const p1 = opts.points?.[1] ?? [x1, y1];
    const line = doc.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", String(p0[0] * 1000));
    line.setAttribute("y1", String(p0[1] * 1000));
    line.setAttribute("x2", String(p1[0] * 1000));
    line.setAttribute("y2", String(p1[1] * 1000));
    line.setAttribute("stroke", opts.stroke);
    line.setAttribute("stroke-width", sw);
    line.setAttribute("stroke-linecap", "round");
    if (shapeType === "arrow") {
      const markerId = `pf-arr-${opts.idSeed}`;
      const defs = doc.createElementNS("http://www.w3.org/2000/svg", "defs");
      const marker = doc.createElementNS(
        "http://www.w3.org/2000/svg",
        "marker"
      );
      marker.setAttribute("id", markerId);
      marker.setAttribute("markerWidth", "10");
      marker.setAttribute("markerHeight", "10");
      marker.setAttribute("refX", "7");
      marker.setAttribute("refY", "3");
      marker.setAttribute("orient", "auto");
      const arrowPath = doc.createElementNS(
        "http://www.w3.org/2000/svg",
        "path"
      );
      arrowPath.setAttribute("d", "M0,0 L8,3 L0,6 Z");
      arrowPath.setAttribute("fill", opts.stroke);
      marker.appendChild(arrowPath);
      defs.appendChild(marker);
      svg.appendChild(defs);
      line.setAttribute("marker-end", `url(#${markerId})`);
    }
    svg.appendChild(line);
    return line;
  }

  private _renderSidebarBody(): void {
    const container = this._sidebarContentEl;
    if (!container) return;
    container.empty();
    if (this._sidebarTab === "thumbs") {
      this._renderThumbsTab(container);
    } else if (this._sidebarTab === "toc") {
      this._revokeThumbUrls();
      this._renderTocTab(container);
    } else if (this._sidebarTab === "figures") {
      this._revokeThumbUrls();
      this._renderFiguresTab(container);
    } else {
      this._revokeThumbUrls();
      this._renderAnnotationsTab(container);
    }
  }

  private _resolveObjectImageResource(obj: {
    id: string;
    kind: string;
    page: number;
    caption: string;
    imagePath?: string;
    embedWikilink?: string;
  }): { src: string; embed: string } {
    const key = this._state.paperKey || "";
    const candidates: string[] = [];
    if (obj.imagePath) candidates.push(obj.imagePath);
    if (obj.embedWikilink) {
      const m = obj.embedWikilink.match(/!?\[\[([^|\]]+)/);
      if (m?.[1]) candidates.push(m[1].trim());
    }
    const vault = this.app?.vault as unknown as {
      getAbstractFileByPath?: (p: string) => unknown;
      getFiles?: () => Array<{ path: string; name: string }>;
      adapter?: { getResourcePath?: (p: string) => string };
    };
    const objIdLower = obj.id.toLowerCase();
    const keyLower = key.toLowerCase();
    let matchedPath = "";
    for (const c of candidates) {
      const norm = c.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!norm) continue;
      if (vault?.getAbstractFileByPath?.(norm)) {
        matchedPath = norm;
        break;
      }
      matchedPath = norm;
    }
    if (!matchedPath && keyLower && typeof vault?.getFiles === "function") {
      const files = vault.getFiles() || [];
      const found = files.find((f) => {
        const lp = f.path.toLowerCase();
        if (!/\.(png|jpe?g|webp)$/i.test(lp)) return false;
        if (!lp.includes(keyLower)) return false;
        return objIdLower ? lp.includes(objIdLower) : true;
      });
      if (found) matchedPath = found.path;
    }
    const src =
      matchedPath && typeof vault?.adapter?.getResourcePath === "function"
        ? vault.adapter.getResourcePath(matchedPath)
        : "";
    const embed =
      obj.embedWikilink ||
      (matchedPath
        ? `![[${matchedPath}]]`
        : `![[${key}_${obj.id || `${obj.kind}_p${obj.page}`}.jpg]]`);
    return { src, embed };
  }

  private _renderFiguresTab(container: HTMLElement): void {
    const header = container.createDiv({ cls: "pf-pdf-figures-header" });
    header.createEl("span", {
      cls: "pf-pdf-toc-section-label",
      text: `${lbl("图表与表格", "Figures & Tables")} (${this._boardObjects.length})`,
    });

    if (this._boardObjects.length === 0) {
      const empty = container.createDiv({
        cls: "pf-pdf-sidebar-empty",
        attr: { "data-pf-testid": "pdf-figures-empty" },
      });
      empty.createEl("p", {
        text: lbl(
          "当前论文尚无已提取的图表。建立索引后将自动展示所有插图与表格。",
          "No extracted figures or tables yet. Index this paper to inspect figures and tables here."
        ),
      });
      if (this._state.paperKey) {
        const idxBtn = empty.createEl("button", {
          cls: "pf-btn pf-btn-secondary pf-btn-sm",
          type: "button",
          text:
            t("pdf_toc_index_btn") || lbl("为本篇建立索引", "Index this paper"),
        });
        idxBtn.addEventListener("click", () => {
          const host = this.plugin as unknown as {
            requestIndexRun?: (s: { keys: string[] }) => Promise<void>;
          };
          void host.requestIndexRun?.({ keys: [this._state.paperKey] });
        });
      }
      return;
    }

    const list = container.createDiv({
      cls: "pf-pdf-figures-grid",
      attr: { "data-pf-testid": "pdf-figures-list" },
    });
    for (const obj of this._boardObjects) {
      const isTable = obj.kind === "table";
      const kindLabel = isTable ? lbl("表", "Table") : lbl("图", "Fig");
      const label = obj.caption ? obj.caption : obj.id;
      const { src, embed } = this._resolveObjectImageResource(obj);

      const jumpToObject = () => {
        if (this._surfaceMode === "reconstruct") {
          this.scrollReconstructTarget({
            id: obj.id,
            label,
            page: obj.page,
          });
          return;
        }
        this._recordJump(this._currentPage, obj.page);
        if (obj.bbox) {
          this.scrollToPage(obj.page, undefined, obj.bbox, {
            topMargin: 28,
            flashTarget: true,
          });
        } else {
          this.scrollToPage(obj.page);
        }
      };

      const card = list.createDiv({
        cls: "pf-pdf-fig-card",
        attr: {
          "data-pf-testid": "pdf-figure-card",
          "data-obj-id": obj.id,
          "data-page": String(obj.page),
        },
      });

      const thumb = card.createDiv({
        cls: "pf-pdf-fig-thumb",
        attr: { "data-pf-testid": "pdf-figure-thumb" },
      });
      let cropCanvasEl: HTMLCanvasElement | null = null;
      if (src) {
        const img = thumb.createEl("img", {
          cls: "pf-pdf-fig-img",
          attr: { src, alt: label, loading: "lazy" },
        });
        img.addEventListener("error", () => {
          img.remove();
          thumb.classList.add("is-placeholder");
          thumb.createEl("span", {
            cls: "pf-pdf-fig-placeholder-tag",
            text: `${kindLabel} · P${obj.page}`,
          });
        });
      } else {
        // Fallback: crop live preview from rendered page canvas if available, else calm placeholder
        let paintedCrop = false;
        const pageEl = this._pageEls.get(obj.page);
        const pageCanvas = pageEl?.querySelector(
          ".pf-pdf-canvas"
        ) as HTMLCanvasElement | null;
        if (
          pageCanvas &&
          pageCanvas.width > 0 &&
          pageCanvas.height > 0 &&
          obj.bbox &&
          obj.bbox.length >= 4
        ) {
          try {
            const [x0, y0, x1, y1] = obj.bbox;
            const sx = Math.max(0, Math.floor(x0 * pageCanvas.width));
            const sy = Math.max(0, Math.floor(y0 * pageCanvas.height));
            const sw = Math.max(1, Math.floor((x1 - x0) * pageCanvas.width));
            const sh = Math.max(1, Math.floor((y1 - y0) * pageCanvas.height));
            const cropCanvas = thumb.createEl("canvas", {
              cls: "pf-pdf-fig-canvas",
            });
            const targetW = 220;
            const targetH = Math.max(
              60,
              Math.min(180, Math.round((sh / sw) * targetW))
            );
            cropCanvas.width = targetW;
            cropCanvas.height = targetH;
            const c2d = cropCanvas.getContext("2d");
            if (c2d) {
              c2d.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, targetW, targetH);
              paintedCrop = true;
              cropCanvasEl = cropCanvas;
            } else {
              cropCanvas.remove();
            }
          } catch {
            // JSDOM or canvas error fallback
          }
        }
        if (!paintedCrop) {
          thumb.classList.add("is-placeholder");
          thumb.createEl("span", {
            cls: "pf-pdf-fig-placeholder-tag",
            text: `${kindLabel} · P${obj.page}`,
          });
        }
      }

      const openFigureLightbox = () => {
        this._openVisualLightbox(
          label,
          (host) => {
            if (src) {
              host.createEl("img", {
                cls: "pf-pdf-visual-lightbox-img",
                attr: {
                  src,
                  alt: label,
                  "data-pf-testid": "pdf-lightbox-img",
                },
              });
            } else if (cropCanvasEl && cropCanvasEl.width > 0) {
              const cloneCanvas = host.createEl("canvas", {
                cls: "pf-pdf-visual-lightbox-img",
                attr: { "data-pf-testid": "pdf-lightbox-canvas" },
              });
              cloneCanvas.width = cropCanvasEl.width;
              cloneCanvas.height = cropCanvasEl.height;
              try {
                cloneCanvas.getContext("2d")?.drawImage(cropCanvasEl, 0, 0);
              } catch {
                // Non-fatal in minimal test canvas
              }
            } else {
              host.createDiv({
                cls: "pf-pdf-visual-lightbox-error",
                text: `${kindLabel} · P${obj.page} — ${label}`,
              });
            }
          },
          {
            jumpPage: obj.page,
            onJumpToPage: jumpToObject,
          }
        );
      };

      thumb.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openFigureLightbox();
      });

      const meta = card.createDiv({ cls: "pf-pdf-fig-meta" });
      const topRow = meta.createDiv({ cls: "pf-pdf-fig-top" });
      topRow.createEl("span", {
        cls: `pf-pdf-toc-obj-kind is-${isTable ? "table" : "figure"}`,
        text: kindLabel,
      });
      topRow.createEl("span", {
        cls: "pf-pdf-fig-page pf-tnum",
        text: `P${obj.page}`,
      });
      const zoomBtn = createPfIconBtn(topRow, {
        icon: "maximize-2",
        label: lbl("放大查看图表", "Open figure lightbox"),
        size: 12,
        cls: "pf-pdf-fig-zoom-btn",
        testid: "pdf-fig-zoom-btn",
      });
      zoomBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openFigureLightbox();
      });
      const copyBtn = createPfIconBtn(topRow, {
        icon: "copy",
        label: lbl("复制 ![[...]] 图片嵌入", "Copy ![[...]] embed"),
        size: 12,
        cls: "pf-pdf-fig-copy-btn",
        testid: "pdf-fig-copy-embed",
      });
      copyBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void navigator.clipboard?.writeText?.(embed).catch(() => {});
        pfNotify(
          this.plugin,
          lbl(`已复制嵌入引用 ${embed}`, `Copied embed ${embed}`)
        );
      });

      meta.createEl("div", {
        cls: "pf-pdf-fig-caption",
        text: label,
        attr: { title: label },
      });

      card.addEventListener("click", () => {
        jumpToObject();
      });
    }
  }

  private _renderThumbsTab(container: HTMLElement): void {
    this._revokeThumbUrls();
    this._thumbEls.clear();
    if (!this._sidebarOpen) return;
    const total = this._doc?.numPages || this._ctx?.page_count || 1;
    const grid = container.createDiv({ cls: "pf-pdf-thumb-grid" });
    for (let p = 1; p <= total; p++) {
      const card = grid.createDiv({
        cls: `pf-pdf-thumb-item${p === this._currentPage ? " is-active" : ""}`,
        attr: { "data-page": String(p) },
      });
      const preview = card.createDiv({ cls: "pf-pdf-thumb-preview" });
      const pageEl = this._pageEls.get(p);
      const canvas = pageEl?.querySelector(
        ".pf-pdf-canvas"
      ) as HTMLCanvasElement | null;
      preview.createEl("span", {
        cls: "pf-tnum pf-pdf-thumb-ph",
        text: `P${p}`,
      });
      card.createEl("span", { cls: "pf-pdf-thumb-num pf-tnum", text: `${p}` });
      card.addEventListener("click", () => {
        this.scrollToPage(p);
      });
      this._thumbEls.set(p, card);
      if (canvas) {
        this._paintThumbInto(preview, canvas, p);
      }
    }
  }

  private _paintThumbInto(
    previewEl: HTMLElement,
    srcCanvas: HTMLCanvasElement,
    pageNumber: number
  ): void {
    if (!this._sidebarOpen || this._sidebarTab !== "thumbs") return;
    try {
      if (
        srcCanvas.width <= 0 ||
        srcCanvas.height <= 0 ||
        typeof URL === "undefined" ||
        typeof URL.createObjectURL !== "function"
      ) {
        return;
      }
      const thumbW = 144;
      const thumbH = Math.max(
        1,
        Math.round((srcCanvas.height / srcCanvas.width) * thumbW)
      );
      const off = this._domDoc().createElement("canvas");
      off.width = thumbW;
      off.height = thumbH;
      const ctx =
        typeof off.getContext === "function" ? off.getContext("2d") : null;
      if (
        !ctx ||
        typeof ctx.drawImage !== "function" ||
        typeof off.toBlob !== "function"
      ) {
        return;
      }
      ctx.drawImage(srcCanvas, 0, 0, thumbW, thumbH);
      off.toBlob(
        (blob) => {
          if (!blob) return;
          if (
            !this._doc ||
            !this._sidebarOpen ||
            this._sidebarTab !== "thumbs" ||
            !this._thumbEls.has(pageNumber) ||
            !this.contentEl?.contains(previewEl)
          ) {
            return;
          }
          const prevUrl = this._thumbObjectUrls.get(pageNumber);
          if (prevUrl) {
            try {
              URL.revokeObjectURL(prevUrl);
            } catch {
              // Ignore stale blob URL
            }
          }
          const nextUrl = URL.createObjectURL(blob);
          this._thumbObjectUrls.set(pageNumber, nextUrl);
          previewEl.empty();
          const img = previewEl.createEl("img", { cls: "pf-pdf-thumb-img" });
          img.src = nextUrl;
        },
        "image/jpeg",
        0.72
      );
    } catch {
      // Ignore tainted or mock canvases
    }
  }

  private _updateThumbPreview(
    pageNumber: number,
    srcCanvas: HTMLCanvasElement
  ): void {
    if (!this._sidebarOpen || this._sidebarTab !== "thumbs") return;
    const card = this._thumbEls.get(pageNumber);
    const preview = card?.querySelector(
      ".pf-pdf-thumb-preview"
    ) as HTMLElement | null;
    if (preview) {
      this._paintThumbInto(preview, srcCanvas, pageNumber);
    }
  }

  private _highlightActiveThumb(): void {
    this._thumbEls.forEach((el, page) => {
      el.toggleClass("is-active", page === this._currentPage);
    });
  }

  private async _loadTocOutline(): Promise<void> {
    const items: Array<{
      title: string;
      titleZh?: string;
      page: number;
      endPage?: number;
      depth: number;
      bbox?: number[];
    }> = [];
    this._boardObjects = [];
    this._boardHasStructure = false;
    this._boardIndexStatus = "";

    const maxPages = this._doc?.numPages || 0;
    const validStartPage = (raw: unknown): number | null => {
      if (typeof raw !== "number" && typeof raw !== "string") return null;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 1) return null;
      const p = Math.floor(n);
      if (maxPages > 0 && p > maxPages) return null;
      return p;
    };
    const clampEndPage = (
      start: number,
      rawEnd: unknown
    ): number | undefined => {
      if (typeof rawEnd !== "number" && typeof rawEnd !== "string") {
        return undefined;
      }
      const n = Number(rawEnd);
      if (!Number.isFinite(n) || n < start) return undefined;
      let end = Math.floor(n);
      if (maxPages > 0) {
        end = Math.min(end, maxPages);
      }
      return end > start ? end : undefined;
    };

    const client = this.plugin.getClient() as PaperForgeClient & {
      paperBoard?: (key: string) => Promise<{
        paper?: Record<string, unknown>;
        tier1_inventory?: {
          index_status?: string;
          derived_stale?: boolean;
          structure_valid?: boolean;
          ocr_asset_state?: string;
          ocr_upgrade?: {
            available?: boolean;
            lazy_structure_available?: boolean;
            cost?: string;
          };
          structure_tree?: {
            nodes?: Array<{
              title?: string;
              depth?: number;
              page_span?: number[];
              bbox_norm?: number[];
            }>;
          } | null;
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
    };
    if (this._state.paperKey && typeof client.paperBoard === "function") {
      try {
        const board = await client.paperBoard(this._state.paperKey);
        if (board) {
          const inv = board.tier1_inventory;
          if (
            inv?.ocr_upgrade?.lazy_structure_available === true &&
            this._state.paperKey &&
            !this._lazyStructureTriggeredKeys.has(this._state.paperKey)
          ) {
            this._lazyStructureTriggeredKeys.add(this._state.paperKey);
            void this._triggerStructureReparse(this._state.paperKey, true);
          }
          this._boardIndexStatus = String(
            inv?.index_status || board.paper?.index_status || ""
          );
          const assetState = String(inv?.ocr_asset_state || "");
          const structureUsable =
            inv?.structure_valid !== false &&
            !inv?.derived_stale &&
            this._boardIndexStatus !== "needs_repair" &&
            this._boardIndexStatus !== "pdf_only" &&
            this._boardIndexStatus !== "no_pdf" &&
            assetState !== "pdf_replaced" &&
            assetState !== "corrupt" &&
            assetState !== "stale";
          if (structureUsable) {
            const validNormRect = (raw: unknown): number[] | undefined => {
              if (!Array.isArray(raw) || raw.length < 4) return undefined;
              const nums = raw.slice(0, 4).map((v) => Number(v));
              if (nums.some((n) => !Number.isFinite(n))) return undefined;
              const [x0, y0, x1, y1] = nums;
              if (
                x0 < 0 ||
                y0 < 0 ||
                x1 > 1 ||
                y1 > 1 ||
                x1 <= x0 ||
                y1 <= y0
              ) {
                return undefined;
              }
              return [x0, y0, x1, y1];
            };
            const rawObjs = inv?.objects;
            if (Array.isArray(rawObjs)) {
              for (const o of rawObjs) {
                if (!o || (!o.id && !o.caption)) continue;
                const page = validStartPage(o.page);
                if (page === null) continue;
                const extra = o as Record<string, unknown>;
                this._boardObjects.push({
                  id: String(o.id || ""),
                  kind: String(o.kind || "figure"),
                  page,
                  caption: String(o.caption || ""),
                  bbox: validNormRect(o.bbox_norm),
                  imagePath:
                    String(
                      extra.image_path ||
                        extra.asset_path ||
                        extra.crop_path ||
                        ""
                    ).trim() || undefined,
                  embedWikilink:
                    String(extra.embed_wikilink || "").trim() || undefined,
                });
              }
              const extractObjNum = (obj: {
                id: string;
                caption: string;
              }): number => {
                const capM = obj.caption.match(
                  /(?:figure|fig\.?|table|tab\.?)\s*(?:S\.?\s*)?(\d+|[IVXLCDM]+)\b/i
                );
                if (capM) {
                  const tok = capM[1];
                  if (/^\d+$/.test(tok)) return Number(tok);
                  const roman = tok.toUpperCase();
                  const vals: Record<string, number> = {
                    I: 1,
                    V: 5,
                    X: 10,
                    L: 50,
                    C: 100,
                    D: 500,
                    M: 1000,
                  };
                  let total = 0;
                  let prev = 0;
                  for (let i = roman.length - 1; i >= 0; i--) {
                    const v = vals[roman[i]] ?? 0;
                    total = v < prev ? total - v : total + v;
                    prev = v;
                  }
                  if (total > 0) return total;
                }
                const idM = obj.id.match(/(?:_|p\d+:)(\d+)/i);
                return idM ? Number(idM[1]) : Number.POSITIVE_INFINITY;
              };
              this._boardObjects.sort((a, b) => {
                const rankA = a.kind === "table" ? 1 : 0;
                const rankB = b.kind === "table" ? 1 : 0;
                if (rankA !== rankB) return rankA - rankB;
                const numA = extractObjNum(a);
                const numB = extractObjNum(b);
                if (numA !== numB) return numA - numB;
                return a.page - b.page;
              });
            }
            const rawNodes = inv?.structure_tree?.nodes;
            if (Array.isArray(rawNodes) && rawNodes.length > 0) {
              const positiveLevels = rawNodes
                .map((n: { level?: unknown }) => Number(n?.level || 0))
                .filter((lvl: number) => Number.isFinite(lvl) && lvl > 0);
              const minLevel =
                positiveLevels.length > 0 ? Math.min(...positiveLevels) : 0;
              for (const node of rawNodes) {
                const title = String(node?.title || "").trim();
                if (!title) continue;
                const page = Array.isArray(node.page_span)
                  ? validStartPage(node.page_span[0])
                  : null;
                if (page === null) continue;
                const endPage = Array.isArray(node.page_span)
                  ? clampEndPage(page, node.page_span[1])
                  : undefined;
                const treeDepth = Math.max(0, Number(node.depth || 1) - 1);
                const rawLevel = Number(
                  (node as { level?: unknown }).level || 0
                );
                const levelDepth =
                  rawLevel > 0 && minLevel > 0
                    ? Math.max(0, rawLevel - minLevel)
                    : 0;
                const depth = Math.max(treeDepth, levelDepth);
                const titleZh = String(
                  (node as { title_zh?: unknown }).title_zh || ""
                ).trim();
                items.push({
                  title,
                  titleZh: titleZh || undefined,
                  page,
                  endPage,
                  depth,
                  bbox: validNormRect(
                    (node as { bbox_norm?: unknown }).bbox_norm
                  ),
                });
              }
              this._boardHasStructure = items.length > 0;
            }
          }
        }
      } catch {
        // Non-blocking: fall back to PDF outline below
      }
    }

    const doc = this._doc;
    if (items.length === 0 && doc && typeof doc.getOutline === "function") {
      try {
        const outline = await doc.getOutline();
        const walk = async (
          nodes: PdfOutlineItem[] | null | undefined,
          depth: number
        ) => {
          if (!nodes) return;
          for (const node of nodes) {
            let pageNum = 1;
            let pageValid = true;
            try {
              if (
                Array.isArray(node.dest) &&
                node.dest[0] &&
                doc.getPageIndex
              ) {
                const candidate = (await doc.getPageIndex(node.dest[0])) + 1;
                const checked = validStartPage(candidate);
                if (checked === null) pageValid = false;
                else pageNum = checked;
              } else if (
                typeof node.dest === "string" &&
                doc.getDestination &&
                doc.getPageIndex
              ) {
                const resolved = await doc.getDestination(node.dest);
                if (resolved?.[0]) {
                  const candidate = (await doc.getPageIndex(resolved[0])) + 1;
                  const checked = validStartPage(candidate);
                  if (checked === null) pageValid = false;
                  else pageNum = checked;
                }
              }
            } catch {
              pageNum = 1;
            }
            if (node.title && pageValid) {
              items.push({ title: node.title, page: pageNum, depth });
            }
            await walk(node.items, depth + 1);
          }
        };
        await walk(outline, 0);
      } catch {
        // Fallback below
      }
    }
    if (items.length === 0 && this._annotations.length > 0) {
      const seen = new Set<string>();
      for (const ann of this._annotations) {
        const pg = validStartPage(ann.page);
        if (ann.section_path && pg !== null && !seen.has(ann.section_path)) {
          seen.add(ann.section_path);
          items.push({ title: ann.section_path, page: pg, depth: 0 });
        }
      }
    }
    this._tocItems = items;
    if (this._sidebarTab === "toc" || this._sidebarTab === "figures") {
      this._renderSidebarBody();
    }
  }

  private async _triggerStructureReparse(
    key: string,
    silent: boolean
  ): Promise<void> {
    if (this._structureReparsing) return;
    const client = this.plugin.getClient();
    this._structureReparsing = true;
    this._renderSidebarBody();
    try {
      const res = await client.daemonRebuildPaperStructure(key, silent);
      if (!res?.accepted) {
        if (!silent) {
          this.showErrorPill(t("pdf_toc_reparse_failed"));
        }
        return;
      }
      const jobId = res.job_id;
      let jobFailed = false;
      if (jobId) {
        for (let i = 0; i < 240; i++) {
          await new Promise<void>((r) => window.setTimeout(r, 350));
          try {
            const jobs = await client.daemonListJobs(true);
            const stillRunning = Array.isArray(jobs?.active)
              ? jobs.active.some((j) => j.job_id === jobId)
              : false;
            if (!stillRunning) {
              const finished = Array.isArray(jobs?.recent)
                ? jobs.recent.find((j) => j.job_id === jobId)
                : undefined;
              if (
                finished &&
                (finished.status === "failed" ||
                  finished.status === "cancelled")
              ) {
                jobFailed = true;
              }
              break;
            }
          } catch {
            break;
          }
        }
      }
      if (jobFailed) {
        if (!silent) {
          this.showErrorPill(t("pdf_toc_reparse_failed"));
        }
        return;
      }
      await this._loadTocOutline();
      if (!silent) {
        pfNotify(this.plugin, t("pdf_toc_reparse_done"));
      }
    } catch {
      if (!silent) {
        this.showErrorPill(t("pdf_toc_reparse_failed"));
      }
    } finally {
      this._structureReparsing = false;
      this._renderSidebarBody();
    }
  }

  private _renderTocTab(container: HTMLElement): void {
    if (this._tocItems.length > 0) {
      const headerRow = container.createDiv({
        cls: "pf-pdf-toc-section-header",
      });
      headerRow.createDiv({
        cls: "pf-pdf-toc-section-label",
        text: this._boardHasStructure
          ? t("pdf_toc_sections_structured")
          : t("pdf_toc_sections_native"),
      });
      if (this._boardHasStructure && this._state.paperKey) {
        const reparseBtn = headerRow.createEl("button", {
          cls: `pf-pdf-toc-reparse-btn${this._structureReparsing ? " is-loading" : ""}`,
          type: "button",
          attr: { "data-pf-testid": "pdf-toc-reparse-btn" },
        });
        reparseBtn.disabled = this._structureReparsing;
        const iconSpan = reparseBtn.createEl("span", {
          cls: "pf-pdf-toc-reparse-icon",
        });
        setPfIcon(iconSpan, "refresh-cw");
        reparseBtn.createEl("span", {
          text: this._structureReparsing
            ? t("pdf_toc_reparse_running")
            : t("pdf_toc_reparse_btn"),
        });
        reparseBtn.addEventListener("click", () => {
          if (this._state.paperKey) {
            void this._triggerStructureReparse(this._state.paperKey, false);
          }
        });
      }
      const list = container.createDiv({ cls: "pf-pdf-toc-list" });
      this._tocItems.forEach((item, idx) => {
        const depthLevel = Math.min(Math.max(0, item.depth), 3);
        const row = list.createEl("button", {
          cls: `pf-pdf-toc-row is-depth-${depthLevel}${idx === this._activeTocIdx ? " is-active" : ""}`,
          type: "button",
        });
        if (item.depth > 3) {
          row.style.paddingLeft = `${10 + item.depth * 12}px`;
        }
        row.createEl("span", { cls: "pf-pdf-toc-title", text: item.title });
        row.createEl("span", {
          cls: "pf-pdf-toc-page pf-tnum",
          text:
            item.endPage && item.endPage > item.page
              ? `P${item.page}–${item.endPage}`
              : `P${item.page}`,
        });
        row.addEventListener("click", () => {
          this._activeTocIdx = idx;
          list.querySelectorAll(".pf-pdf-toc-row").forEach((el, i) => {
            el.classList.toggle("is-active", i === idx);
          });
          if (this._surfaceMode === "reconstruct") {
            this.scrollReconstructTarget({
              label: item.title,
              page: item.page,
            });
            return;
          }
          this._recordJump(this._currentPage, item.page);
          if (item.bbox) {
            this._jumpWithTranslatedHeading(
              item.page,
              item.bbox,
              item.title,
              item.titleZh
            );
          } else {
            this._jumpToTocHeadingWithoutBbox(
              item.page,
              item.title,
              item.titleZh
            );
          }
        });
      });
    }

    if (this._boardObjects.length > 0) {
      container.createDiv({
        cls: "pf-pdf-toc-section-label",
        text: `${t("pdf_toc_objects_heading")} (${this._boardObjects.length})`,
      });
      const objList = container.createDiv({
        cls: "pf-pdf-toc-list pf-pdf-toc-objects",
      });
      for (const obj of this._boardObjects) {
        const label = obj.caption ? obj.caption : obj.id;
        const row = objList.createEl("button", {
          cls: "pf-pdf-toc-row pf-pdf-toc-obj-row",
          type: "button",
          attr: {
            "data-pf-testid": "pdf-toc-object-row",
            title: label,
          },
        });
        row.createEl("span", {
          cls: `pf-pdf-toc-obj-kind is-${obj.kind === "table" ? "table" : "figure"}`,
          text: obj.kind === "table" ? "Tab" : "Fig",
        });
        row.createEl("span", {
          cls: "pf-pdf-toc-title",
          text: label,
        });
        row.createEl("span", {
          cls: "pf-pdf-toc-page pf-tnum",
          text: `P${obj.page}`,
        });
        row.addEventListener("click", () => {
          if (this._surfaceMode === "reconstruct") {
            this.scrollReconstructTarget({
              id: obj.id,
              label,
              page: obj.page,
            });
            return;
          }
          this._recordJump(this._currentPage, obj.page);
          if (obj.bbox) {
            this._jumpWithTranslatedHeading(obj.page, obj.bbox, label);
          } else {
            this.scrollToPage(obj.page);
          }
        });
      }
    }

    if (this._tocItems.length === 0 && this._boardObjects.length === 0) {
      container.createDiv({
        cls: "pf-pdf-sidebar-empty",
        text: lbl(
          "该 PDF 暂无嵌入大纲目录",
          "No outline sections found in this PDF."
        ),
      });
    }

    if (
      !this._boardHasStructure &&
      this._boardObjects.length === 0 &&
      this._state.paperKey
    ) {
      const hintCard = container.createDiv({
        cls: "pf-pdf-toc-index-hint",
        attr: { "data-pf-testid": "pdf-toc-index-hint" },
      });
      hintCard.createEl("p", {
        cls: "pf-pdf-toc-index-hint-text",
        text: t("pdf_toc_index_hint"),
      });
      const btn = hintCard.createEl("button", {
        cls: "pf-btn pf-btn-secondary pf-btn-sm",
        type: "button",
        text: t("pdf_toc_index_btn"),
        attr: { "data-pf-testid": "pdf-toc-index-btn" },
      });
      btn.addEventListener("click", () => {
        const key = this._state.paperKey;
        if (!key) return;
        const host = this.plugin as unknown as {
          requestIndexRun?: (s: { keys: string[] }) => Promise<void>;
        };
        void host.requestIndexRun?.({ keys: [key] });
      });
    }
  }

  private _formatLensLabel(lens: string): string {
    const lensZh: Record<string, string> = {
      skeleton: "逻辑骨架",
      critique: "审稿存疑",
      methods: "关键方法",
      method: "关键方法",
      custom: "专题追问",
    };
    return lbl(lensZh[lens] || lens, lens);
  }

  private _formatGroundingTierLabel(tier: string): string {
    const norm = String(tier || "")
      .trim()
      .toLowerCase();
    if (
      norm === "exact" ||
      norm === "exact_text" ||
      norm === "exact_object" ||
      norm === "exact_visual" ||
      norm === "pdf_verified_grounding" ||
      norm === "l1_exact" ||
      norm === "table_exact" ||
      norm === "figure_exact"
    ) {
      return lbl("精确定位", "Exact match");
    }
    if (
      norm === "block_match" ||
      norm === "block_fuzzy" ||
      norm === "fuzzy" ||
      norm === "l2_page" ||
      norm === "section_match"
    ) {
      return lbl("段落定位", "Section match");
    }
    if (norm === "manual") {
      return lbl("手动标记", "Manual mark");
    }
    if (
      norm === "margin_fallback" ||
      norm === "margin" ||
      norm === "unmatched" ||
      norm === "fallback"
    ) {
      return t("pdf_margin_grounding") || lbl("页边批注", "Margin note");
    }
    return t("pdf_verified_grounding") || lbl("原文定位", "Source located");
  }

  private _cloneAnnotationSnapshot(ann: PdfAnnotationDto): PdfAnnotationDto {
    return {
      ...ann,
      rects: Array.isArray(ann.rects) ? ann.rects.map((r) => [...r]) : [],
      tags: Array.isArray(ann.tags) ? [...ann.tags] : [],
      style: ann.style
        ? {
            ...ann.style,
            ...(Array.isArray(ann.style.linked_anchors)
              ? {
                  linked_anchors: ann.style.linked_anchors.map((la) => ({
                    ...la,
                    ...(Array.isArray(la.rects)
                      ? { rects: la.rects.map((r) => [...r]) }
                      : {}),
                  })),
                }
              : {}),
            ...(Array.isArray(ann.style.visual_rect)
              ? { visual_rect: [...ann.style.visual_rect] }
              : {}),
          }
        : undefined,
    };
  }

  private _remapUndoAnnId(oldId: string, newId: string): void {
    if (!oldId || !newId || oldId === newId) return;
    for (let i = 0; i < this._undoStack.length; i += 1) {
      const item = this._undoStack[i];
      if (item.type === "create" || item.type === "update") {
        if (item.annId === oldId) {
          this._undoStack[i] = { ...item, annId: newId };
        }
      } else if (item.ann.ann_id === oldId) {
        this._undoStack[i] = {
          ...item,
          ann: { ...item.ann, ann_id: newId },
        };
      }
    }
  }

  private _pushUndo(entry: UndoEntry): void {
    this._undoStack.push(entry);
    if (this._undoStack.length > PaperForgePdfView.MAX_UNDO_STACK) {
      this._undoStack.shift();
    }
  }

  private async _executeUndoEntry(
    entry: UndoEntry,
    restoreOnError = true
  ): Promise<boolean> {
    if (this._undoInFlight) return false;
    const key = this._state.paperKey;
    if (!key) return false;
    this._undoInFlight = true;
    try {
      const client = this.plugin.getClient();
      if (entry.type === "delete") {
        const ann = entry.ann;
        const restored = await client.addAnnotation(key, {
          page: ann.page,
          rects: ann.rects,
          kind: ann.kind,
          color: ann.color,
          intent: ann.intent || "general",
          exact_text: ann.exact_text || "",
          comment: ann.comment || "",
          tags: ann.tags,
          style: ann.style,
        });
        const merged: PdfAnnotationDto = {
          ...this._cloneAnnotationSnapshot(ann),
          ...restored,
          author:
            restored.author && restored.author !== "user"
              ? restored.author
              : ann.author,
          lens: restored.lens || ann.lens,
          grounding_tier:
            restored.grounding_tier && restored.grounding_tier !== "manual"
              ? restored.grounding_tier
              : ann.grounding_tier,
          figure_id: restored.figure_id || ann.figure_id,
          section_path: restored.section_path || ann.section_path,
          block_id: restored.block_id || ann.block_id,
          embed_wikilink: restored.embed_wikilink || ann.embed_wikilink,
          crop_asset_rel: restored.crop_asset_rel || ann.crop_asset_rel,
          style: ann.style
            ? { ...ann.style, ...(restored.style ?? {}) }
            : restored.style,
        };
        this._annotations.push(merged);
        this._remapUndoAnnId(ann.ann_id, merged.ann_id);
        this._refreshOverlays(merged.page ?? ann.page);
        this._syncReconstructHighlights();
        this._renderSidebarBody();
        this._emitReaderStateToCompanion();
        pfNotify(this.plugin, lbl("已恢复批注", "Annotation restored"));
      } else if (entry.type === "update") {
        const reverted = await client.updateAnnotation(key, entry.annId, {
          color: entry.prev.color,
          comment: entry.prev.comment,
          intent: entry.prev.intent,
          tags: entry.prev.tags,
          style: entry.prev.style,
        });
        const idx = this._annotations.findIndex(
          (x) => x.ann_id === entry.annId || x.ann_id === reverted.ann_id
        );
        if (idx >= 0) this._annotations[idx] = reverted;
        this._refreshOverlays(reverted.page ?? entry.page);
        this._syncReconstructHighlights();
        this._renderSidebarBody();
        this._emitReaderStateToCompanion();
        pfNotify(this.plugin, lbl("已撤销批注修改", "Annotation edit undone"));
      } else if (entry.type === "adopt") {
        const prevAnn = this._cloneAnnotationSnapshot(entry.ann);
        const maybeClient = client as {
          unadoptAnnotation?: (
            k: string,
            id: string
          ) => Promise<PdfAnnotationDto>;
        };
        let nextAnn = prevAnn;
        let persistedFull = false;
        if (typeof maybeClient.unadoptAnnotation === "function") {
          const res = await maybeClient.unadoptAnnotation(key, prevAnn.ann_id);
          nextAnn = { ...prevAnn, ...res };
          persistedFull = true;
        }
        const idx = this._annotations.findIndex(
          (x) => x.ann_id === prevAnn.ann_id
        );
        if (idx >= 0) this._annotations[idx] = nextAnn;
        this._refreshOverlays(nextAnn.page ?? prevAnn.page);
        this._syncReconstructHighlights();
        this._renderSidebarBody();
        this._emitReaderStateToCompanion();
        pfNotify(
          this.plugin,
          persistedFull
            ? lbl("已撤销采纳", "Adoption undone")
            : lbl(
                "已在当前视图撤销采纳状态",
                "Adoption reverted in current view"
              )
        );
      } else {
        await client.deleteAnnotation(key, entry.annId);
        this._annotations = this._annotations.filter(
          (x) => x.ann_id !== entry.annId
        );
        this._refreshOverlays(entry.page);
        this._syncReconstructHighlights();
        this._renderSidebarBody();
        this._emitReaderStateToCompanion();
        pfNotify(this.plugin, lbl("已撤销批注", "Annotation undone"));
      }
      return true;
    } catch (err) {
      if (restoreOnError && !this._undoStack.includes(entry)) {
        this._pushUndo(entry);
      }
      this.showErrorPill(formatHumanError(err), {
        onRetry: () => {
          const idx = this._undoStack.indexOf(entry);
          if (idx >= 0) this._undoStack.splice(idx, 1);
          void this._executeUndoEntry(entry, true);
        },
      });
      return false;
    } finally {
      this._undoInFlight = false;
    }
  }

  private async _undoLastAction(): Promise<void> {
    if (this._undoInFlight) return;
    const entry = this._undoStack.pop();
    if (!entry) return;
    await this._executeUndoEntry(entry, true);
  }

  private _showUndoNotice(message: string, entry: UndoEntry): void {
    const runUndo = () => {
      if (this._undoInFlight) return;
      const idx = this._undoStack.indexOf(entry);
      if (idx >= 0) {
        this._undoStack.splice(idx, 1);
        void this._executeUndoEntry(entry, true);
      }
    };
    const entryId =
      entry.type === "delete" || entry.type === "adopt"
        ? entry.ann.ann_id
        : entry.annId;
    pfNotify(this.plugin, {
      id: `pdf-ann-undo-${entry.type}-${entryId}`,
      tone: "info",
      message,
      undoLabel: lbl("撤销", "Undo"),
      persistent: true,
      onUndo: runUndo,
    });
  }

  private async _deleteAnnotationWithUndo(
    ann: PdfAnnotationDto
  ): Promise<void> {
    const key = this._state.paperKey;
    if (!key) return;
    const snapshot = this._cloneAnnotationSnapshot(ann);
    await this.plugin.getClient().deleteAnnotation(key, ann.ann_id);
    this._annotations = this._annotations.filter(
      (x) => x.ann_id !== ann.ann_id
    );
    this._refreshOverlays(ann.page);
    this._syncReconstructHighlights();
    this._renderSidebarBody();
    this._emitReaderStateToCompanion();
    const entry: UndoEntry = { type: "delete", ann: snapshot };
    this._pushUndo(entry);
    this._showUndoNotice(lbl("已删除批注", "Annotation deleted"), entry);
  }

  private _renderAnnotationsTab(container: HTMLElement): void {
    const filterBar = container.createDiv({ cls: "pf-pdf-filter-bar" });
    const authorSeg = filterBar.createDiv({ cls: "pf-segmented" });
    const agentCount = this._annotations.filter(
      (a) => a.author === "agent"
    ).length;
    const authorChips: Array<{ id: AuthorFilter; label: string }> = [
      { id: "all", label: t("pdf_filter_all") || "All" },
      { id: "user", label: t("pdf_filter_mine") || "Mine" },
      {
        id: "agent",
        label: `${t("pdf_filter_ai") || "AI Guide"} (${agentCount})`,
      },
    ];
    for (const ch of authorChips) {
      const btn = authorSeg.createEl("button", {
        cls: `pf-segmented-btn${this._authorFilter === ch.id ? " is-active" : ""}`,
        type: "button",
        text: ch.label,
        attr: { "data-pf-testid": `pdf-author-filter-${ch.id}` },
      });
      btn.addEventListener("click", () => {
        this._authorFilter = ch.id;
        this._renderSidebarBody();
      });
    }

    if (agentCount > 0) {
      const defaultClearLabel = t("pdf_clear_ai_btn") || "Clear AI";
      const clearBtn = filterBar.createEl("button", {
        cls: "pf-btn pf-btn-ghost pf-pdf-clear-ai-btn",
        type: "button",
        text: defaultClearLabel,
        attr: {
          "data-pf-testid": "pdf-clear-ai-btn",
          title: lbl(
            "仅移除未采纳的 AI 辅助标注层，不会删除你的个人标注或研究记忆",
            "Removes unaccepted AI Guide overlays only; keeps your own notes and adopted annotations"
          ),
        },
      });
      this._clearAiBtn = clearBtn;
      clearBtn.addEventListener("click", () => {
        if (clearBtn.getAttribute("data-confirming") !== "true") {
          clearBtn.setAttribute("data-confirming", "true");
          clearBtn.addClass("is-confirming");
          clearBtn.setText(lbl("确认清空?", "Confirm Clear?"));
          if (this._clearAiConfirmTimer) {
            clearTimeout(this._clearAiConfirmTimer);
          }
          this._clearAiConfirmTimer = setTimeout(() => {
            this._clearAiConfirmTimer = null;
            if (this.contentEl?.contains(clearBtn)) {
              clearBtn.removeAttribute("data-confirming");
              clearBtn.removeClass("is-confirming");
              clearBtn.setText(defaultClearLabel);
            }
          }, 3500);
          return;
        }
        if (this._clearAiConfirmTimer) {
          clearTimeout(this._clearAiConfirmTimer);
          this._clearAiConfirmTimer = null;
        }
        clearBtn.disabled = true;
        void (async () => {
          try {
            const res = await this.plugin
              .getClient()
              .clearAgentAnnotations(this._state.paperKey);
            this._annotations = this._annotations.filter(
              (a) => a.author !== "agent"
            );
            this._refreshOverlays();
            this._syncReconstructHighlights();
            this._renderSidebarBody();
            this._emitReaderStateToCompanion();
            pfNotify(
              this.plugin,
              `${t("pdf_cleared_ai_notice") || "Cleared AI annotations"} (${
                res.deleted_count ?? 0
              })`
            );
          } catch (err) {
            clearBtn.disabled = false;
            clearBtn.removeAttribute("data-confirming");
            clearBtn.removeClass("is-confirming");
            clearBtn.setText(defaultClearLabel);
            this.showErrorPill(formatHumanError(err));
          }
        })();
      });
    }

    const listEl = container.createDiv({ cls: "pf-pdf-ann-list" });
    const filtered = this._annotations.filter((ann) => {
      if (this._authorFilter === "agent") return ann.author === "agent";
      if (this._authorFilter === "user") return ann.author !== "agent";
      if (ann.author === "agent" && !this._showAgentLayer) return false;
      return true;
    });

    if (filtered.length === 0) {
      listEl.createDiv({
        cls: "pf-pdf-sidebar-empty",
        text:
          t("pdf_no_annotations") ||
          "No highlights or notes yet. Select text and click Highlight.",
      });
      return;
    }

    for (const ann of filtered) {
      const isAgent = ann.author === "agent";
      const card = listEl.createDiv({
        cls: `pf-pdf-ann-card is-clickable${isAgent ? " is-agent" : ""}`,
        attr: { "data-ann-id": ann.ann_id },
      });
      card.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (target?.closest?.("button, a, input, textarea")) return;
        this.scrollToPage(ann.page, ann.ann_id);
      });

      const head = card.createDiv({ cls: "pf-pdf-ann-card-head" });
      const dot = head.createEl("span", { cls: "pf-pdf-ann-dot" });
      const swHex =
        [...PREVIEW_HIGHLIGHT_SWATCHES, ...MARKUP_STROKE_SWATCHES].find(
          (s) => s.id === ann.color
        )?.hex ??
        ann.style?.stroke_color ??
        "#5b45c9";
      dot.style.background = swHex;

      const kindLabels: Record<string, string> = {
        highlight: lbl("高亮", "highlight"),
        underline: lbl("下划线", "underline"),
        strikethrough: lbl("删除线", "strikethrough"),
        margin: lbl("页边定位", "margin"),
        area: lbl("图表框选", "area"),
        ink: lbl("画笔", "ink"),
        shape: lbl("图形", "shape"),
        textbox: lbl("文本框", "textbox"),
        note: lbl("便签", "note"),
        visual: lbl("可视化导图", "visual"),
      };
      head.createEl("span", {
        cls: "pf-pdf-ann-kind",
        text: kindLabels[ann.kind] || ann.kind,
      });
      if (isAgent) {
        const lensText = ann.lens
          ? ` · ${this._formatLensLabel(ann.lens)}`
          : "";
        head.createEl("span", {
          cls: "pf-pdf-ann-agent-badge",
          text: `AI${lensText}`,
        });
      }
      if (ann.figure_id) {
        head.createEl("span", {
          cls: "pf-pdf-ann-fig-badge pf-tnum",
          text: ann.figure_id,
        });
      }
      head.createEl("span", {
        cls: "pf-pdf-ann-page pf-tnum",
        text: `p.${ann.page}`,
      });

      this._renderAnnotationBadges(card, ann);

      if (ann.section_path) {
        card.createEl("div", {
          cls: "pf-pdf-ann-section",
          text: ann.section_path,
        });
      }

      if (ann.exact_text) {
        const quoteEl = card.createEl("blockquote", {
          cls: "pf-pdf-ann-quote",
          text: ann.exact_text,
        });
        quoteEl.style.borderLeftColor = swHex;
      }
      if (ann.comment) {
        const commentHost = card.createDiv({ cls: "pf-pdf-ann-comment" });
        renderRichAnnotationContent({
          app: this.app,
          markdown: ann.comment,
          containerEl: commentHost,
          sourcePath: this._ctx?.note_rel_path || "",
          component: this._mdComponent,
          compact: true,
          onOpenLightbox: (title, fn) => this._openVisualLightbox(title, fn),
        });
      }

      this._renderLinkedAnchorChips(card, ann);

      if (ann.crop_asset_rel) {
        const img = card.createEl("img", { cls: "pf-pdf-ann-crop-img" });
        img.src = this.app.vault.adapter.getResourcePath(ann.crop_asset_rel);
      }

      const actions = card.createDiv({
        cls: "pf-pdf-ann-card-actions pf-hover-end-slot",
      });

      const jumpBtn = actions.createEl("button", {
        cls: "pf-btn pf-btn-ghost",
        type: "button",
        text: t("pdf_jump") || "Locate",
      });
      jumpBtn.addEventListener("click", () => {
        if (this._surfaceMode === "reconstruct") {
          this.scrollReconstructTarget({ annId: ann.ann_id, page: ann.page });
        } else {
          this.scrollToPage(ann.page, ann.ann_id);
        }
      });

      if (isAgent) {
        const adoptBtn = actions.createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          type: "button",
          text: t("pdf_adopt_btn") || "Adopt",
          attr: { "data-pf-testid": "pdf-adopt-ann-btn" },
        });
        adoptBtn.addEventListener("click", () => {
          adoptBtn.disabled = true;
          const snapshot = this._cloneAnnotationSnapshot(ann);
          void (async () => {
            try {
              const updated = await this.plugin
                .getClient()
                .adoptAnnotation(this._state.paperKey, ann.ann_id);
              const idx = this._annotations.findIndex(
                (a) => a.ann_id === ann.ann_id
              );
              if (idx >= 0) this._annotations[idx] = updated;
              this._pushUndo({ type: "adopt", ann: snapshot });
              this._refreshOverlays(updated.page ?? ann.page);
              this._syncReconstructHighlights();
              this._renderSidebarBody();
              this._emitReaderStateToCompanion();
              pfNotify(
                this.plugin,
                t("pdf_adopted_notice") || "Adopted into your annotations"
              );
            } catch (err) {
              adoptBtn.disabled = false;
              this.showErrorPill(formatHumanError(err));
            }
          })();
        });
      }

      const citeBtn = actions.createEl("button", {
        cls: "pf-btn pf-btn-ghost",
        type: "button",
        text: t("pdf_copy_citation") || "Copy Note Citation",
        attr: { "data-pf-testid": "pdf-copy-citation-btn" },
      });
      citeBtn.addEventListener("click", () => {
        void (async () => {
          const citation = this._buildCitationText(ann);
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(citation).catch(() => {});
          }
          pfNotify(this.plugin, t("pdf_citation_copied") || "Citation copied");
        })();
      });

      if (ann.embed_wikilink || !isAgent) {
        const moreBtn = createPfIconBtn(actions, {
          icon: "more-horizontal",
          label: lbl("更多批注操作", "More annotation actions"),
          cls: "pf-pdf-icon-btn pf-pdf-ann-more-btn",
          testid: "pdf-ann-more-btn",
          size: 13,
        });
        moreBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const MenuClass = resolveMenuClass();
          if (!MenuClass) return;
          const menu = new MenuClass();
          if (ann.embed_wikilink) {
            menu.addItem((item) => {
              item
                .setTitle(t("pdf_copy_embed") || "Copy Image Link")
                .setIcon("image")
                .onClick(() => {
                  void (async () => {
                    if (navigator.clipboard?.writeText) {
                      await navigator.clipboard
                        .writeText(ann.embed_wikilink)
                        .catch(() => {});
                    }
                    pfNotify(
                      this.plugin,
                      t("pdf_crop_copied") || "Embed copied"
                    );
                  })();
                });
            });
          } else if (!isAgent) {
            menu.addItem((item) => {
              item
                .setTitle(t("pdf_promote_log") || "Add to Log")
                .setIcon("bookmark-plus")
                .onClick(() => {
                  void (async () => {
                    try {
                      await this.plugin
                        .getClient()
                        .promoteAnnotation(this._state.paperKey, ann.ann_id, {
                          usage: "evidence",
                        });
                      pfNotify(
                        this.plugin,
                        t("pdf_promoted_notice") || "Added to Reading Log"
                      );
                    } catch (err) {
                      this.showErrorPill(formatHumanError(err));
                    }
                  })();
                });
            });
          }
          menu.addItem((item) => {
            item
              .setTitle(t("pdf_copy_citation") || "Copy Note Citation")
              .setIcon("copy")
              .onClick(() => citeBtn.click());
          });
          menu.showAtMouseEvent(ev);
        });
      }

      const delBtn = createPfIconBtn(actions, {
        icon: "trash-2",
        label: t("pdf_delete") || "Delete",
        cls: "pf-pdf-icon-btn pf-pdf-ann-del-btn",
        testid: "pdf-sidebar-delete-ann-btn",
      });
      delBtn.addEventListener("click", () => {
        delBtn.disabled = true;
        void (async () => {
          try {
            await this._deleteAnnotationWithUndo(ann);
          } catch (err) {
            delBtn.disabled = false;
            this.showErrorPill(formatHumanError(err));
          }
        })();
      });
    }
  }

  private _buildCitationText(ann: PdfAnnotationDto): string {
    const key = ann.paper_id || this._state.paperKey;
    const noteRel = this._ctx?.note_rel_path || "";
    const noteLink = noteRel
      ? `[[${noteRel}|${key} p.${ann.page}]]`
      : `[[${key} p.${ann.page}]]`;
    const quoteText =
      ann.exact_text || ann.comment || ann.section_path || `Page ${ann.page}`;
    if (ann.embed_wikilink) {
      return `${ann.embed_wikilink}\n> ${noteLink}`;
    }
    return formatMarkdownBlockquote(quoteText, noteLink);
  }

  private _syncSearchControls(): void {
    const hasText = Boolean(this._searchQuery || this._searchInputEl?.value);
    const hasMatches = this._searchMatches.length > 0;
    if (this._searchPrevBtn) {
      this._searchPrevBtn.classList.toggle("pf-is-hidden", !hasMatches);
    }
    if (this._searchNextBtn) {
      this._searchNextBtn.classList.toggle("pf-is-hidden", !hasMatches);
    }
    if (this._searchClearBtn) {
      this._searchClearBtn.classList.toggle("pf-is-hidden", !hasText);
    }
  }

  private _setNarrowSearchOpen(open: boolean): void {
    this._narrowSearchOpen = open;
    this._toolbarEl?.classList.toggle("is-search-open", open);
    this._searchWrapEl?.classList.toggle("is-search-open", open);
    if (open) {
      this._getLayerStack()?.register(
        `${this._layerPrefix}:search`,
        () => {
          this._clearSearch(true);
        },
        {
          priority: LAYER_PRIORITY.inline,
          element: this._searchWrapEl ?? undefined,
        }
      );
    } else if (!this._searchQuery) {
      this._getLayerStack()?.unregister(`${this._layerPrefix}:search`);
    }
  }

  private _openAndFocusSearch(): void {
    this._setNarrowSearchOpen(true);
    this._searchInputEl?.focus();
    this._searchInputEl?.select?.();
  }

  private _clearSearch(refocusReader = false): void {
    this._narrowSearchOpen = false;
    this._toolbarEl?.classList.remove("is-search-open");
    this._searchWrapEl?.classList.remove("is-search-open");
    this._getLayerStack()?.unregister(`${this._layerPrefix}:search`);
    if (this._searchDebounceTimer) {
      clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = null;
    }
    this._searchGen += 1;
    this._searchQuery = "";
    this._searchMatches = [];
    this._searchIndex = 0;
    if (this._searchInputEl) {
      this._searchInputEl.value = "";
      if (refocusReader) this._searchInputEl.blur();
    }
    this._searchCountEl?.setText("");
    this._syncSearchControls();
    this._renderAllSearchHighlights();
    if (refocusReader) {
      this.contentEl?.focus?.({ preventScroll: true });
    }
  }

  private _rebuildSearchMatchesByPage(): void {
    const byPage = new Map<number, Array<{ idx: number; rects: number[][] }>>();
    for (let i = 0; i < this._searchMatches.length; i++) {
      const m = this._searchMatches[i];
      if (!m.rects.length) continue;
      let list = byPage.get(m.page);
      if (!list) {
        list = [];
        byPage.set(m.page, list);
      }
      list.push({ idx: i, rects: m.rects });
    }
    this._searchMatchesByPage = byPage;
  }

  private _renderAllSearchHighlights(): void {
    for (const p of this._searchHighlightedPages) {
      const pageEl = this._pageEls.get(p);
      if (pageEl) pageEl.querySelector(".pf-pdf-search-layer")?.remove();
    }
    this._searchHighlightedPages.clear();
    if (!this._searchQuery || this._searchMatches.length === 0) {
      this._searchMatchesByPage.clear();
      return;
    }
    this._rebuildSearchMatchesByPage();
    for (const [
      pageNumber,
      pageMatches,
    ] of this._searchMatchesByPage.entries()) {
      const pageEl = this._pageEls.get(pageNumber);
      if (pageEl && pageMatches.length > 0) {
        this._renderSearchHighlightsForPage(pageNumber, pageEl);
      }
    }
  }

  private _renderSearchHighlightsForPage(
    pageNumber: number,
    pageEl: HTMLElement
  ): void {
    pageEl.querySelector(".pf-pdf-search-layer")?.remove();
    this._searchHighlightedPages.delete(pageNumber);
    if (!this._searchQuery || this._searchMatches.length === 0) return;

    const pageMatches = this._searchMatchesByPage.get(pageNumber);
    if (!pageMatches || pageMatches.length === 0) return;
    this._searchHighlightedPages.add(pageNumber);

    const layer = pageEl.createDiv({
      cls: "pf-pdf-search-layer",
      attr: { "data-pf-testid": "pdf-search-layer" },
    });
    for (const pm of pageMatches) {
      const isCurrent = pm.idx === this._searchIndex;
      for (const r of pm.rects) {
        const box = layer.createDiv({
          cls: `pf-pdf-search-match${isCurrent ? " is-current" : ""}`,
          attr: {
            "data-pf-testid": isCurrent
              ? "pdf-search-match-active"
              : "pdf-search-match",
            "data-match-index": String(pm.idx),
          },
        });
        box.style.left = `${(r[0] * 100).toFixed(3)}%`;
        box.style.top = `${(r[1] * 100).toFixed(3)}%`;
        box.style.width = `${Math.max(0.4, (r[2] - r[0]) * 100).toFixed(3)}%`;
        box.style.height = `${Math.max(0.6, (r[3] - r[1]) * 100).toFixed(3)}%`;
      }
    }
  }

  private async _runSearch(advance: boolean, step = 1): Promise<void> {
    if (!this._searchQuery) {
      this._searchGen += 1;
      this._searchMatches = [];
      this._searchIndex = 0;
      this._searchCountEl?.setText("");
      this._syncSearchControls();
      this._renderAllSearchHighlights();
      return;
    }
    const gen = ++this._searchGen;
    if (!advance || this._searchMatches.length === 0) {
      const q = this._searchQuery.trim().toLowerCase();
      const total = this._doc?.numPages || this._pageTextModels.size || 0;
      const matches: Array<{ page: number; text: string; rects: number[][] }> =
        [];
      if (q) {
        for (let p = 1; p <= total; p++) {
          if (gen !== this._searchGen) return;
          let model = this._pageTextModels.get(p);
          let txtLower = this._pageTextsLower.get(p);
          let txt = this._pageTexts.get(p);
          if (!model && txtLower === undefined && this._doc) {
            try {
              const page = await this._doc.getPage(p);
              const tc = await page.getTextContent();
              const vp =
                typeof page.getViewport === "function"
                  ? page.getViewport({ scale: 1 })
                  : {
                      width: 595,
                      height: 842,
                      transform: [1, 0, 0, -1, 0, 842],
                    };
              model = buildPageTextModel(tc, vp);
              if (model.runs.length > 0) {
                this._pageTextModels.set(p, model);
                txt = model.plainText;
              } else {
                txt = (tc.items || []).map((i) => i.str || "").join(" ");
              }
              txtLower = txt.toLowerCase();
              this._pageTexts.set(p, txt);
              this._pageTextsLower.set(p, txtLower);
            } catch {
              txt = "";
              txtLower = "";
            }
          }
          if (gen !== this._searchGen) return;
          if (model && model.runs.length > 0) {
            let hasHyphen = this._pageHasHyphenCache.get(model);
            if (hasHyphen === undefined) {
              hasHyphen =
                txtLower !== undefined ? txtLower.includes("-") : true;
              this._pageHasHyphenCache.set(model, hasHyphen);
            }
            if (!hasHyphen && txtLower !== undefined && !txtLower.includes(q)) {
              continue;
            }
            const hits = findTextMatchesInModel(model, q);
            for (const hit of hits) {
              matches.push({ page: p, text: hit.text, rects: hit.rects });
            }
          } else if (txtLower !== undefined && txtLower.includes(q)) {
            // Fallback for minimal mocks without transform geometry
            matches.push({
              page: p,
              text: txt || "",
              rects: [[0.08, 0.12, 0.92, 0.16]],
            });
          }
        }
      }
      this._searchMatches = matches;
      this._searchIndex = 0;
    } else {
      this._searchIndex =
        (this._searchIndex + step + this._searchMatches.length) %
        this._searchMatches.length;
    }

    this._syncSearchControls();
    if (this._searchMatches.length === 0) {
      this._searchCountEl?.setText("0 / 0");
      this._renderAllSearchHighlights();
      return;
    }
    const active = this._searchMatches[this._searchIndex];
    this._searchCountEl?.setText(
      `${this._searchIndex + 1} / ${this._searchMatches.length}`
    );
    this._renderAllSearchHighlights();
    this._recordJump(this._currentPage, active.page);
    this.scrollToPage(active.page, undefined, active.rects[0], {
      topMargin: 140,
    });
  }

  private _openSelectionContextMenu(
    ev: MouseEvent,
    pageEl: HTMLElement,
    selData: { pageNumber: number; rects: number[][]; exactText: string }
  ): void {
    const MenuClass = resolveMenuClass();
    if (!MenuClass) return;
    const menu = new MenuClass();
    const key = this._state.paperKey;
    const noteRel = this._ctx?.note_rel_path || "";
    const noteLink = noteRel
      ? `[[${noteRel}|${key} p.${selData.pageNumber}]]`
      : `[[${key} p.${selData.pageNumber}]]`;

    menu.addItem((item) => {
      item
        .setTitle(t("pdf_ctx_highlight") || "Highlight selection")
        .setIcon("highlighter")
        .onClick(() => {
          void this._commitQuickTextMarkup(selData);
        });
    });
    menu.addItem((item) => {
      item
        .setTitle(t("pdf_ctx_add_note") || "Add note on selection")
        .setIcon("sticky-note")
        .onClick(() => {
          this._openCreatePopover({
            anchorEl: pageEl,
            page: selData.pageNumber,
            rects: selData.rects,
            kind: this._highlightKind,
            exactText: selData.exactText,
          });
        });
    });
    menu.addSeparator();
    menu.addItem((item) => {
      item
        .setTitle(t("pdf_ctx_copy_quote") || "Copy citation quote")
        .setIcon("quote")
        .onClick(() => {
          const quote = formatMarkdownBlockquote(selData.exactText, noteLink);
          void navigator.clipboard?.writeText?.(quote);
          pfNotify(this.plugin, t("pdf_citation_copied") || "Citation copied");
        });
    });
    menu.addItem((item) => {
      item
        .setTitle(t("pdf_ctx_copy_text") || "Copy selected text")
        .setIcon("copy")
        .onClick(() => {
          void navigator.clipboard
            ?.writeText?.(normalizeQuoteText(selData.exactText))
            .catch(() => {});
          pfNotify(
            this.plugin,
            t("pdf_text_copied") || "Text copied to clipboard"
          );
        });
    });
    menu.addItem((item) => {
      item
        .setTitle(lbl("向 AI 提问该选段", "Ask AI about selection"))
        .setIcon("sparkles")
        .onClick(() => {
          const prompt = this._buildAskAiSelectionPrompt(selData);
          void navigator.clipboard?.writeText?.(prompt).catch(() => {});
          pfNotify(this.plugin, lbl("已复制 AI 提问指令", "Copied AI prompt"));
        });
    });
    menu.showAtMouseEvent(ev);
  }

  private _clearEvidenceFocus(): void {
    this._evidenceFocusSeq += 1;
    if (this._evidenceFocusTimer) {
      clearTimeout(this._evidenceFocusTimer);
      this._evidenceFocusTimer = null;
    }
    if (this._evidenceFocusFadeTimer) {
      clearTimeout(this._evidenceFocusFadeTimer);
      this._evidenceFocusFadeTimer = null;
    }
    this._evidenceFocus = null;
    this._pageEls.forEach((pageEl, pageNum) => {
      pageEl.querySelector(".pf-pdf-evidence-focus-layer")?.remove();
      this._liveTrans
        .getSideBySidePageEl(pageNum)
        ?.querySelector(".pf-pdf-evidence-focus-layer")
        ?.remove();
    });
  }

  private _renderFocusLayerOn(
    hostEl: HTMLElement,
    rects: number[][],
    label?: string
  ): void {
    hostEl.querySelector(".pf-pdf-evidence-focus-layer")?.remove();
    const layer = hostEl.createDiv({
      cls: "pf-pdf-evidence-focus-layer",
      attr: { "data-pf-testid": "pdf-evidence-focus-layer" },
    });
    let firstBoxRect: number[] | null = null;
    for (const raw of rects) {
      if (!Array.isArray(raw) || raw.length < 4) continue;
      const x0 = Math.max(0, Math.min(1, Number(raw[0])));
      const y0 = Math.max(0, Math.min(1, Number(raw[1])));
      const x1 = Math.max(0, Math.min(1, Number(raw[2])));
      const y1 = Math.max(0, Math.min(1, Number(raw[3])));
      if (!(x1 > x0 && y1 > y0)) continue;
      if (!firstBoxRect) firstBoxRect = [x0, y0, x1, y1];
      const box = layer.createDiv({
        cls: "pf-pdf-evidence-focus-box",
        attr: { "data-pf-testid": "pdf-evidence-focus-box" },
      });
      box.style.left = `${(x0 * 100).toFixed(3)}%`;
      box.style.top = `${(y0 * 100).toFixed(3)}%`;
      box.style.width = `${((x1 - x0) * 100).toFixed(3)}%`;
      box.style.height = `${((y1 - y0) * 100).toFixed(3)}%`;
    }
    if (firstBoxRect && label) {
      const tag = layer.createEl("span", {
        cls: "pf-pdf-evidence-focus-tag",
        text: label,
      });
      tag.style.left = `${(firstBoxRect[0] * 100).toFixed(3)}%`;
      tag.style.top = `${Math.max(0, firstBoxRect[1] * 100 - 2.6).toFixed(3)}%`;
    }
  }

  private _renderEvidenceFocusForPage(pageNumber: number): void {
    const pageEl = this._pageEls.get(pageNumber);
    if (!pageEl) return;
    pageEl.querySelector(".pf-pdf-evidence-focus-layer")?.remove();
    if (!this._evidenceFocus || this._evidenceFocus.page !== pageNumber) {
      return;
    }
    this._renderFocusLayerOn(
      pageEl,
      this._evidenceFocus.rects,
      this._evidenceFocus.label
    );
  }

  private _lookupTocTitleZh(page: number, label?: string): string | undefined {
    const clean = String(label ?? "")
      .trim()
      .toLowerCase();
    if (!clean) return undefined;
    return this._tocItems.find(
      (it) => it.page === page && it.title.trim().toLowerCase() === clean
    )?.titleZh;
  }

  private async _resolveTransHeadingRect(
    page: number,
    origRect: number[],
    title?: string,
    titleZh?: string
  ): Promise<number[]> {
    const model =
      this._transPageTextModels.get(page) ??
      (await this._ensureTransPageTextModel(page));
    if (!model) return origRect;
    return resolveTranslatedHeadingRect(
      model,
      origRect,
      title,
      titleZh ?? this._lookupTocTitleZh(page, title)
    );
  }

  private _jumpToTocHeadingWithoutBbox(
    page: number,
    title: string,
    titleZh?: string
  ): void {
    const model = this._activeTextModel(page) ?? this._pageTextModels.get(page);
    const hit = model ? findHeadingRectByTitle(model, title, titleZh) : null;
    if (hit) {
      this.scrollToPage(page, undefined, hit, {
        topMargin: 28,
        flashTarget: true,
      });
      return;
    }
    this.scrollToPage(page);
    const pageEl = this._pageEls.get(page);
    const fallbackRect = [0.06, 0.05, 0.94, 0.095];
    const resolveAsync = async () => {
      await this._ensurePageRendered(page);
      const m =
        this._activeTextModel(page) ??
        this._pageTextModels.get(page) ??
        (this._liveTrans.getMode() === "translated"
          ? await this._ensureTransPageTextModel(page)
          : null);
      if (this._currentPage !== page) return;
      const found = m ? findHeadingRectByTitle(m, title, titleZh) : null;
      if (found) {
        this.scrollToPage(page, undefined, found, {
          topMargin: 28,
          flashTarget: true,
        });
      } else if (pageEl?.isConnected) {
        this._renderTocJumpFlash(pageEl, fallbackRect);
      }
    };
    if (pageEl?.isConnected) {
      this._renderTocJumpFlash(pageEl, fallbackRect);
    }
    void resolveAsync();
  }

  private _jumpWithTranslatedHeading(
    page: number,
    origRect: number[],
    title?: string,
    titleZh?: string
  ): void {
    const mode = this._liveTrans.getMode();
    if (mode === "translated") {
      const cached = this._transPageTextModels.get(page);
      if (cached) {
        const resolved = resolveTranslatedHeadingRect(
          cached,
          origRect,
          title,
          titleZh ?? this._lookupTocTitleZh(page, title)
        );
        this.scrollToPage(page, undefined, resolved, {
          topMargin: 28,
          flashTarget: true,
        });
        return;
      }
      this.scrollToPage(page, undefined, origRect, {
        topMargin: 28,
        flashTarget: true,
      });
      void this._resolveTransHeadingRect(page, origRect, title, titleZh).then(
        (resolved) => {
          if (
            this._liveTrans.getMode() !== "translated" ||
            this._currentPage !== page
          ) {
            return;
          }
          if (Math.abs(resolved[1] - origRect[1]) > 0.005) {
            this.scrollToPage(page, undefined, resolved, {
              topMargin: 28,
              flashTarget: true,
            });
          }
        }
      );
      return;
    }
    this.scrollToPage(page, undefined, origRect, {
      topMargin: 28,
      flashTarget: true,
    });
    if (mode === "side_by_side") {
      void this._resolveTransHeadingRect(page, origRect, title, titleZh).then(
        (resolved) => {
          const sbsEl = this._liveTrans.getSideBySidePageEl(page);
          if (sbsEl && this._liveTrans.getMode() === "side_by_side") {
            this._renderTocJumpFlashOn(sbsEl, resolved, true);
          }
        }
      );
    }
  }

  private _filterValidGroundRects(rects: unknown): number[][] {
    if (!Array.isArray(rects)) return [];
    const out: number[][] = [];
    for (const raw of rects) {
      if (!Array.isArray(raw) || raw.length < 4) continue;
      const x0 = Number(raw[0]);
      const y0 = Number(raw[1]);
      const x1 = Number(raw[2]);
      const y1 = Number(raw[3]);
      if (
        !Number.isFinite(x0) ||
        !Number.isFinite(y0) ||
        !Number.isFinite(x1) ||
        !Number.isFinite(y1)
      ) {
        continue;
      }
      const cx0 = Math.max(0, Math.min(1, x0));
      const cy0 = Math.max(0, Math.min(1, y0));
      const cx1 = Math.max(0, Math.min(1, x1));
      const cy1 = Math.max(0, Math.min(1, y1));
      if (cx1 > cx0 && cy1 > cy0) {
        out.push([cx0, cy0, cx1, cy1]);
      }
    }
    return out;
  }

  private _inferGroundQueryKind(query: string): "quote" | "figure" | "table" {
    const trimmed = query.trim();
    if (/^(?:fig(?:ure)?\.?\s*\d+|figure_\d+)/i.test(trimmed)) return "figure";
    if (/^(?:tab(?:le)?\.?\s*\d+|table_\d+)/i.test(trimmed)) return "table";
    return "quote";
  }

  private _needsNativeGrounding(ann: PdfAnnotationDto): boolean {
    if (
      ann.kind === "ink" ||
      ann.kind === "shape" ||
      ann.kind === "area" ||
      ann.kind === "textbox" ||
      ann.kind === "note"
    ) {
      return false;
    }
    const hasQuery = Boolean(ann.exact_text?.trim() || ann.figure_id?.trim());
    if (!hasQuery) return false;
    const validRects = this._filterValidGroundRects(ann.rects);
    return (
      validRects.length === 0 ||
      ann.grounding_tier === "margin_fallback" ||
      ann.style?.verification_status === "margin_fallback"
    );
  }

  private async _tryGroundAnnotation(
    paperKey: string,
    ann: PdfAnnotationDto,
    loadVersion: number
  ): Promise<boolean> {
    if (this._groundingAttemptedAnnIds.has(ann.ann_id)) return false;
    const client = this.plugin.getClient();
    if (typeof client?.nativeGroundQuote !== "function") return false;
    const figureId = ann.figure_id?.trim() || "";
    const exactText = ann.exact_text?.trim() || "";
    const query = figureId || exactText;
    if (!query) return false;
    const kind = figureId
      ? this._inferGroundQueryKind(figureId) === "table"
        ? "table"
        : "figure"
      : "quote";
    this._groundingAttemptedAnnIds.add(ann.ann_id);
    try {
      const res = await client.nativeGroundQuote(paperKey, query, {
        kind,
        pageHint:
          typeof ann.page === "number" && ann.page > 0 ? ann.page : undefined,
      });
      if (
        loadVersion !== this._loadVersion ||
        this._state.paperKey !== paperKey
      ) {
        return false;
      }
      if (!res?.result || res.result.status === "not_found") return false;
      const validRects = this._filterValidGroundRects(res.result.rects);
      if (validRects.length === 0) return false;
      ann.rects = validRects;
      if (
        typeof res.result.page === "number" &&
        Number.isFinite(res.result.page) &&
        res.result.page > 0
      ) {
        ann.page = Math.trunc(res.result.page);
      }
      ann.grounding_tier = "pdf_verified_grounding";
      ann.style = {
        ...(ann.style ?? {}),
        verification_status: "exact",
      };
      return true;
    } catch {
      return false;
    }
  }

  private async _upgradeUngroundedAnnotations(
    paperKey: string,
    loadVersion: number
  ): Promise<void> {
    if (!paperKey) return;
    const client = this.plugin.getClient();
    if (typeof client?.nativeGroundQuote !== "function") return;
    const candidates = this._annotations.filter(
      (a) =>
        this._needsNativeGrounding(a) &&
        !this._groundingAttemptedAnnIds.has(a.ann_id)
    );
    if (candidates.length === 0) return;
    const affectedPages = new Set<number>();
    let upgraded = 0;
    for (const ann of candidates) {
      if (
        loadVersion !== this._loadVersion ||
        this._state.paperKey !== paperKey
      ) {
        return;
      }
      const prevPage = ann.page;
      const ok = await this._tryGroundAnnotation(paperKey, ann, loadVersion);
      if (ok) {
        upgraded += 1;
        if (prevPage > 0) affectedPages.add(prevPage);
        if (ann.page > 0) affectedPages.add(ann.page);
      }
    }
    if (
      upgraded === 0 ||
      loadVersion !== this._loadVersion ||
      this._state.paperKey !== paperKey
    ) {
      return;
    }
    if (affectedPages.size === 1) {
      const [onlyPage] = affectedPages;
      this._refreshOverlays(onlyPage);
    } else {
      this._refreshOverlays();
    }
    this._renderSidebarBody();
  }

  private async _upgradeDeepLinkAnnotation(
    ann: PdfAnnotationDto,
    loadVersion: number
  ): Promise<void> {
    const paperKey = this._state.paperKey;
    if (!paperKey) return;
    const prevPage = ann.page;
    const upgraded = await this._tryGroundAnnotation(
      paperKey,
      ann,
      loadVersion
    );
    if (
      !upgraded ||
      loadVersion !== this._loadVersion ||
      this._state.paperKey !== paperKey
    ) {
      return;
    }
    if (prevPage > 0 && prevPage !== ann.page) {
      this._refreshOverlays();
    } else {
      this._refreshOverlays(ann.page);
    }
    this._renderSidebarBody();
    this.focusEvidenceAnchor(
      ann.page,
      ann.rects,
      ann.figure_id?.trim() || undefined
    );
  }

  private async _upgradeDeepLinkLabel(
    paperKey: string,
    label: string,
    pageHint: number | undefined,
    loadVersion: number
  ): Promise<void> {
    const client = this.plugin.getClient();
    if (typeof client?.nativeGroundQuote !== "function") return;
    const trimmed = label.trim();
    if (!trimmed) return;
    try {
      const res = await client.nativeGroundQuote(paperKey, trimmed, {
        kind: this._inferGroundQueryKind(trimmed),
        pageHint:
          typeof pageHint === "number" && pageHint > 0 ? pageHint : undefined,
      });
      if (
        loadVersion !== this._loadVersion ||
        this._state.paperKey !== paperKey
      ) {
        return;
      }
      if (!res?.result || res.result.status === "not_found") return;
      const validRects = this._filterValidGroundRects(res.result.rects);
      if (validRects.length === 0) return;
      const targetPage =
        typeof res.result.page === "number" &&
        Number.isFinite(res.result.page) &&
        res.result.page > 0
          ? Math.trunc(res.result.page)
          : (pageHint ?? 1);
      this.focusEvidenceAnchor(targetPage, validRects, trimmed);
    } catch {
      // Preserve existing page scroll fallback cleanly
    }
  }

  public focusEvidenceAnchor(
    page: number,
    rects?: number[][],
    label?: string
  ): void {
    if (this._surfaceMode === "reconstruct") {
      this.scrollReconstructTarget({ label, page });
      return;
    }
    this._clearEvidenceFocus();
    const validRects = (rects ?? []).filter(
      (r) =>
        Array.isArray(r) &&
        r.length >= 4 &&
        Number.isFinite(r[0]) &&
        Number.isFinite(r[1]) &&
        Number.isFinite(r[2]) &&
        Number.isFinite(r[3]) &&
        r[2] > r[0] &&
        r[3] > r[1]
    );
    const mode = this._liveTrans.getMode();
    let activeRects = validRects;
    if (mode === "translated" && validRects.length === 1) {
      const cached = this._transPageTextModels.get(page);
      if (cached) {
        activeRects = [
          resolveTranslatedHeadingRect(
            cached,
            validRects[0],
            label,
            this._lookupTocTitleZh(page, label)
          ),
        ];
      }
    }
    this.scrollToPage(page, undefined, activeRects[0]);
    if (activeRects.length === 0) return;

    const seq = this._evidenceFocusSeq;
    this._evidenceFocus = {
      page,
      rects: activeRects,
      label: label?.trim() || undefined,
    };
    this._renderEvidenceFocusForPage(page);

    if (
      mode === "translated" &&
      validRects.length === 1 &&
      !this._transPageTextModels.get(page)
    ) {
      void this._resolveTransHeadingRect(page, validRects[0], label).then(
        (resolved) => {
          if (seq !== this._evidenceFocusSeq || !this._evidenceFocus) return;
          if (Math.abs(resolved[1] - activeRects[0][1]) > 0.005) {
            this._evidenceFocus = {
              page,
              rects: [resolved],
              label: label?.trim() || undefined,
            };
            this.scrollToPage(page, undefined, resolved);
            this._renderEvidenceFocusForPage(page);
          }
        }
      );
    } else if (mode === "side_by_side" && validRects.length === 1) {
      void this._resolveTransHeadingRect(page, validRects[0], label).then(
        (resolved) => {
          if (seq !== this._evidenceFocusSeq || !this._evidenceFocus) return;
          const sbsEl = this._liveTrans.getSideBySidePageEl(page);
          if (sbsEl) {
            this._renderFocusLayerOn(
              sbsEl,
              [resolved],
              label?.trim() || undefined
            );
          }
        }
      );
    }

    this._evidenceFocusFadeTimer = setTimeout(() => {
      const pageEl = this._pageEls.get(page);
      pageEl
        ?.querySelector(".pf-pdf-evidence-focus-layer")
        ?.classList.add("is-fading");
      this._liveTrans
        .getSideBySidePageEl(page)
        ?.querySelector(".pf-pdf-evidence-focus-layer")
        ?.classList.add("is-fading");
    }, 2800);
    this._evidenceFocusTimer = setTimeout(() => {
      this._clearEvidenceFocus();
    }, 3300);
  }

  private _clearTocJumpFlash(): void {
    if (this._tocJumpFlashTimer) {
      clearTimeout(this._tocJumpFlashTimer);
      this._tocJumpFlashTimer = null;
    }
    if (this._tocJumpFlashEl) {
      this._tocJumpFlashEl.remove();
      this._tocJumpFlashEl = null;
    }
    if (this._tocJumpFlashSbsEl) {
      this._tocJumpFlashSbsEl.remove();
      this._tocJumpFlashSbsEl = null;
    }
  }

  private _renderTocJumpFlashOn(
    pageEl: HTMLElement,
    rect: number[],
    isSbs = false
  ): void {
    if (!isSbs) {
      this._clearTocJumpFlash();
    } else if (this._tocJumpFlashSbsEl) {
      this._tocJumpFlashSbsEl.remove();
      this._tocJumpFlashSbsEl = null;
    }
    const doc = pageEl.ownerDocument;
    const flash = doc.createElement("div");
    flash.className = "pf-pdf-toc-jump-flash";
    flash.style.left = `${(rect[0] * 100).toFixed(2)}%`;
    flash.style.top = `${(rect[1] * 100).toFixed(2)}%`;
    flash.style.width = `${Math.max(1.5, (rect[2] - rect[0]) * 100).toFixed(2)}%`;
    flash.style.height = `${Math.max(0.8, (rect[3] - rect[1]) * 100).toFixed(2)}%`;
    pageEl.appendChild(flash);
    if (isSbs) {
      this._tocJumpFlashSbsEl = flash;
    } else {
      this._tocJumpFlashEl = flash;
      this._tocJumpFlashTimer = setTimeout(() => {
        this._clearTocJumpFlash();
      }, 950);
    }
  }

  private _renderTocJumpFlash(pageEl: HTMLElement, rect: number[]): void {
    this._renderTocJumpFlashOn(pageEl, rect, false);
  }

  public scrollToPage(
    page: number,
    annId?: string,
    focusRect?: number[],
    opts?: { topMargin?: number; flashTarget?: boolean }
  ): void {
    if (this._surfaceMode === "reconstruct") {
      this.scrollReconstructTarget({ page, annId });
      return;
    }
    const knownTotal = this._doc?.numPages || this._ctx?.page_count || 0;
    const pageElsTotal =
      this._pageEls.size > 0 ? Math.max(...this._pageEls.keys()) : 0;
    const totalPages = knownTotal > 0 ? knownTotal : pageElsTotal || 1;
    const requested = Number(page);
    page = Number.isFinite(requested)
      ? Math.max(1, Math.min(totalPages, Math.trunc(requested)))
      : 1;
    this._currentPage = page;
    this._programmaticScrollUntil = Date.now() + 360;
    this._syncPageInputValue(page, true);
    this._updateReadingProgress();
    this._highlightActiveThumb();
    this._emitReaderStateToCompanion();
    const el = this._pageEls.get(page);
    if (el) {
      void this._ensurePageRendered(page);
    }
    if (this._liveTrans.getMode() !== "original") {
      if (this._liveTrans.hasLoadedDoc()) {
        this._liveTrans.syncPageRender(page, this._scale);
        if (this._liveTrans.getMode() === "translated") {
          void this._ensureTransPageTextModel(page);
        }
      } else {
        void this._loadLiveTransPdf();
      }
    }
    this._evictDistantCanvases(page);

    if (annId && el) {
      if (this._pageOverlayVer.get(page) !== this._overlayVer) {
        this._renderPageOverlays(page, el);
      }
      this._activeMarginAnnId = annId;
      const escAnnId = escapeAnnIdForSelector(annId);
      const overlayBoxes = queryAllSafe(
        el,
        `.pf-pdf-overlay-layer [data-ann-id="${escAnnId}"], .pf-pdf-margin-card[data-ann-id="${escAnnId}"]`
      );
      const firstBox = overlayBoxes[0];
      if (firstBox) {
        firstBox.scrollIntoView?.({ behavior: "smooth", block: "center" });
      } else {
        el.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }
      for (const node of overlayBoxes) {
        node.classList.add("is-flash");
        this._domWin().setTimeout(
          () => node.classList.remove("is-flash"),
          1600
        );
      }
      return;
    }

    if (el) {
      if (focusRect && focusRect.length >= 4 && this._scrollEl) {
        const scRect = this._scrollEl.getBoundingClientRect?.();
        const elRect = el.getBoundingClientRect?.();
        const hasRectGeom =
          scRect && elRect && elRect.height > 0 && scRect.height > 0;
        const pageHeight = hasRectGeom ? elRect.height : el.clientHeight;
        const pageWidth = hasRectGeom ? elRect.width : el.clientWidth;
        if (pageHeight > 0) {
          const pageTopInScroll = hasRectGeom
            ? this._scrollEl.scrollTop + (elRect.top - scRect.top)
            : el.offsetTop;
          const topMargin = opts?.topMargin ?? 120;
          const targetTop = Math.max(
            0,
            Math.round(pageTopInScroll + focusRect[1] * pageHeight - topMargin)
          );
          const hasHOverflow =
            this._scrollEl.scrollWidth > this._scrollEl.clientWidth + 4 &&
            pageWidth > 0;
          const scrollOpts: ScrollToOptions = {
            top: targetTop,
            behavior: "smooth",
          };
          if (hasHOverflow) {
            const pageLeftInScroll = hasRectGeom
              ? this._scrollEl.scrollLeft + (elRect.left - scRect.left)
              : el.offsetLeft;
            const maxScrollLeft = Math.max(
              0,
              this._scrollEl.scrollWidth - this._scrollEl.clientWidth
            );
            scrollOpts.left = Math.max(
              0,
              Math.min(
                maxScrollLeft,
                Math.round(pageLeftInScroll + focusRect[0] * pageWidth - 28)
              )
            );
          }
          if (typeof this._scrollEl.scrollTo === "function") {
            this._scrollEl.scrollTo(scrollOpts);
          } else {
            this._scrollEl.scrollTop = targetTop;
            if (scrollOpts.left !== undefined) {
              this._scrollEl.scrollLeft = scrollOpts.left;
            }
          }
          if (opts?.flashTarget) {
            this._renderTocJumpFlash(el, focusRect);
          }
          return;
        }
      }
      el.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
  }
}
