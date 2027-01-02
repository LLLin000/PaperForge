/**
 * Unified Reflowable HTML Reader controller (`paperforge-reconstruct`).
 * Hosts reconstructed article HTML in a sandboxed srcdoc iframe so reader CSS
 * never leaks into Obsidian, bridging layout/language/theme/scroll/highlights
 * and text-selection annotation creation over postMessage.
 */

import { Platform } from "obsidian";
import type {
  AnnotationColor,
  AnnotationKind,
  NativeReconstructRenderDto,
  PaperForgeClient,
  PdfAnnotationDto,
  ReconstructLangMode,
  ReconstructLayoutMode,
  ReconstructThemeMode,
} from "../client/paperforge-client";
import { getActiveLang, t } from "../i18n";
import { LAYER_PRIORITY, type LayerStack } from "../uikit/layer-stack";
import { setPfIcon } from "./icons";
import { resolvePdfKeyAction } from "./pdf-keymap";

export interface ReconstructHighlightItem {
  id: string;
  block_id?: string;
  quote?: string;
  color?: string;
  page?: number;
  anchor_lang?: string;
  kind?: "highlight" | "underline";
}

export interface ReconstructSelectionPayload {
  anchor_kind: "block_text";
  block_id: string;
  page: number;
  quote: string;
  anchor_lang: string;
  color: AnnotationColor;
  kind?: AnnotationKind;
  comment?: string;
}

export type ReconstructHostShortcutAction =
  | "cycle_theme"
  | "undo"
  | "toggle_sidebar";

export interface ReconstructMountOptions {
  client: Pick<PaperForgeClient, "reconstructRender">;
  layerStack?: LayerStack;
  layout?: ReconstructLayoutMode;
  langMode?: ReconstructLangMode;
  targetLang?: string;
  theme?: ReconstructThemeMode;
  fontScale?: number;
  force?: boolean;
  embed?: boolean;
  isZh?: boolean | (() => boolean);
  defaultHighlightColor?: AnnotationColor;
  initialHighlights?: ReconstructHighlightItem[];
  onCreateAnnotation?: (
    payload: ReconstructSelectionPayload
  ) =>
    | Promise<ReconstructHighlightItem[] | void>
    | ReconstructHighlightItem[]
    | void;
  onCopyCitation?: (sel: {
    page: number;
    quote: string;
    block_id: string;
  }) => void | Promise<void>;
  onAskAi?: (sel: {
    page: number;
    quote: string;
    block_id: string;
  }) => void | Promise<void>;
  onRenderMeta?: (res: NativeReconstructRenderDto) => void;
  onHostShortcut?: (action: ReconstructHostShortcutAction) => void;
  onBackToPdf?: () => void;
}

export const RECONSTRUCT_HIGHLIGHT_SWATCHES: ReadonlyArray<{
  id: AnnotationColor;
  labelZh: string;
  labelEn: string;
}> = [
  { id: "yellow", labelZh: "黄", labelEn: "Yellow" },
  { id: "green", labelZh: "绿", labelEn: "Green" },
  { id: "blue", labelZh: "蓝", labelEn: "Blue" },
  { id: "pink", labelZh: "粉", labelEn: "Pink" },
  { id: "purple", labelZh: "紫", labelEn: "Purple" },
];

export function ensureObsidianEmbedHtml(html: string): string {
  if (/data-embed\s*=\s*["']obsidian["']/i.test(html)) return html;
  return html.replace(/<html(\b[^>]*)>/i, '<html$1 data-embed="obsidian">');
}

export function rewriteRelativeAssetsHtml(
  html: string,
  assetsBaseDir?: string,
  prefix = Platform?.resourcePathPrefix || "app://local/"
): string {
  const base = String(assetsBaseDir ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (!base) return html;
  return html.replace(
    /(<img\b[^>]*\bsrc=)(["'])([^"']+)\2/gi,
    (full, pre: string, q: string, rawSrc: string) => {
      const s = rawSrc.trim().replace(/\\/g, "/");
      if (!s) return full;
      let compactScheme = "";
      for (let i = 0; i < s.length; i += 1) {
        if (s.charCodeAt(i) > 0x20) compactScheme += s[i];
      }
      compactScheme = compactScheme.toLowerCase();
      if (
        compactScheme.startsWith("javascript:") ||
        compactScheme.startsWith("vbscript:") ||
        compactScheme.startsWith("data:text/html")
      ) {
        return `${pre}${q}${q}`;
      }
      if (/^(?:https?:|data:|blob:|app:|file:|\/)/i.test(s)) return full;
      const joined = `${base}/${s.replace(/^\.\//, "")}`.replace(/^\/+/, "");
      const enc = joined
        .split("/")
        .map((seg, i) =>
          i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)
        )
        .join("/");
      return `${pre}${q}${prefix}${enc}${q}`;
    }
  );
}

export function injectInitialReconstructStateHtml(
  html: string,
  state: {
    layout?: ReconstructLayoutMode;
    langMode?: ReconstructLangMode;
    theme?: "light" | "dark";
    fontScale?: number;
    highlights?: ReadonlyArray<ReconstructHighlightItem>;
    scrollToId?: string | null;
  }
): string {
  const msgs: Array<Record<string, unknown>> = [];
  if (state.layout) {
    msgs.push({ type: "pf:set-layout", layout: state.layout });
  }
  if (state.langMode) {
    msgs.push({ type: "pf:set-mode", mode: state.langMode });
  }
  if (state.theme) {
    msgs.push({ type: "pf:set-theme", theme: state.theme });
  }
  if (state.highlights && state.highlights.length > 0) {
    msgs.push({ type: "pf:apply-highlights", highlights: state.highlights });
  }
  if (state.scrollToId) {
    msgs.push({ type: "pf:scroll-to", id: state.scrollToId });
  }
  const fontPct =
    typeof state.fontScale === "number" &&
    Number.isFinite(state.fontScale) &&
    Math.abs(state.fontScale - 1) > 0.001
      ? Math.round(state.fontScale * 100)
      : null;
  if (msgs.length === 0 && fontPct === null) return html;
  const payloadJson = JSON.stringify(msgs)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const fontSnippet =
    fontPct !== null
      ? `document.documentElement.style.fontSize="${fontPct}%";`
      : "";
  const script = `<script data-pf-initial-state="1">(function(){try{${fontSnippet}var ms=${payloadJson};for(var i=0;i<ms.length;i++){window.dispatchEvent(new MessageEvent("message",{data:ms[i]}));}}catch(_){}})();</script>`;
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${script}</body>`);
  }
  return `${html}${script}`;
}

export function detectObsidianTheme(doc: Document): "light" | "dark" {
  return doc.body?.classList.contains("theme-dark") ? "dark" : "light";
}

export function annotationsToReconstructHighlights(
  anns: ReadonlyArray<PdfAnnotationDto>
): ReconstructHighlightItem[] {
  const out: ReconstructHighlightItem[] = [];
  for (const a of anns) {
    const blockId = String(a.block_id || a.style?.block_id || "").trim();
    const quote = String(a.exact_text || "").trim();
    if (!blockId && !quote) continue;
    out.push({
      id: a.ann_id,
      block_id: blockId || undefined,
      quote: quote || undefined,
      color: a.color || "yellow",
      page: a.page,
      anchor_lang: a.style?.anchor_lang,
      ...(a.kind === "underline" ? { kind: "underline" as const } : {}),
    });
  }
  return out;
}

let reconstructCtrlSeq = 0;

export class ReconstructReaderController {
  private _hostEl: HTMLElement | null = null;
  private _iframeEl: HTMLIFrameElement | null = null;
  private _popoverEl: HTMLElement | null = null;
  private _lightboxEl: HTMLElement | null = null;
  private _lightboxSrc = "";
  private _lightboxPrevFocus: HTMLElement | null = null;
  private _lightboxRevealTimer: ReturnType<typeof setTimeout> | null = null;
  private _layerStack: LayerStack | null = null;
  private _layerPrefix = `pf-reconstruct-${++reconstructCtrlSeq}`;
  private _mounted = false;
  private _suspended = false;
  private _paperKey = "";
  private _targetLang = "zh";
  private _embed = true;
  private _bakedHighlightsJson = "";
  private _layout: ReconstructLayoutMode = "zen";
  private _langMode: ReconstructLangMode = "zh";
  private _theme: ReconstructThemeMode = "system";
  private _fontScale = 1.0;
  private _highlightColor: AnnotationColor = "yellow";
  private _hasTranslation = false;
  private _renderMeta: NativeReconstructRenderDto | null = null;
  private _highlights: ReconstructHighlightItem[] = [];
  private _onCreateAnnotation: ReconstructMountOptions["onCreateAnnotation"];
  private _onCopyCitation: ReconstructMountOptions["onCopyCitation"];
  private _onAskAi: ReconstructMountOptions["onAskAi"];
  private _onHostShortcut: ReconstructMountOptions["onHostShortcut"];
  private _onBackToPdf: ReconstructMountOptions["onBackToPdf"];
  private _isZhOpt: boolean | (() => boolean) | undefined = undefined;
  private _doc: Document | null = null;
  private _win: Window | null = null;
  private _onMessage: ((ev: MessageEvent) => void) | null = null;
  private _onDocPointerDown: ((ev: Event) => void) | null = null;
  private _onDocKeyDown: ((ev: KeyboardEvent) => void) | null = null;
  private _iframeDoc: Document | null = null;
  private _onIframeKeyDown: ((ev: KeyboardEvent) => void) | null = null;
  private _themeObserver: MutationObserver | null = null;
  private _pendingScrollId: string | null = null;
  private _mountSeq = 0;

  private get _isZh(): boolean {
    if (typeof this._isZhOpt === "function") return Boolean(this._isZhOpt());
    if (typeof this._isZhOpt === "boolean") return this._isZhOpt;
    try {
      return getActiveLang() === "zh";
    } catch {
      return true;
    }
  }

  private _hasVisibleModalContainer(): boolean {
    const doc = this._doc;
    if (!doc) return false;
    const modals = Array.from(
      doc.querySelectorAll<HTMLElement>(".modal-container")
    );
    return modals.some(
      (el) =>
        el.isConnected &&
        !el.hidden &&
        el.style.display !== "none" &&
        el.style.visibility !== "hidden"
    );
  }

  private _renderStatusError(
    statusEl: HTMLElement,
    message: string,
    container: HTMLElement,
    paperKey: string,
    opts: ReconstructMountOptions
  ): void {
    const doc = statusEl.ownerDocument || document;
    const isZh = this._isZh;
    statusEl.textContent = "";
    statusEl.className = "pf-reconstruct-status is-error";
    statusEl.setAttribute("role", "alert");
    statusEl.setAttribute("data-pf-testid", "reconstruct-error-state");

    const msgEl = doc.createElement("div");
    msgEl.className = "pf-reconstruct-error-msg";
    msgEl.textContent = message;
    statusEl.appendChild(msgEl);

    const actions = doc.createElement("div");
    actions.className = "pf-reconstruct-error-actions";

    const retryBtn = doc.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "pf-btn pf-btn-primary";
    retryBtn.setAttribute("data-pf-testid", "reconstruct-retry-btn");
    retryBtn.textContent = t("reconstruct_retry") || (isZh ? "重试" : "Retry");
    retryBtn.addEventListener("click", () => {
      void this.mount(container, paperKey, { ...opts, force: true });
    });
    actions.appendChild(retryBtn);

    if (this._onBackToPdf) {
      const backBtn = doc.createElement("button");
      backBtn.type = "button";
      backBtn.className = "pf-btn pf-btn-secondary";
      backBtn.setAttribute("data-pf-testid", "reconstruct-back-to-pdf-btn");
      backBtn.textContent =
        t("reconstruct_back_to_pdf") || (isZh ? "返回 PDF" : "Back to PDF");
      backBtn.addEventListener("click", () => {
        this._onBackToPdf?.();
      });
      actions.appendChild(backBtn);
    }

    statusEl.appendChild(actions);
  }

  async mount(
    container: HTMLElement,
    paperKey: string,
    opts: ReconstructMountOptions
  ): Promise<NativeReconstructRenderDto | null> {
    const nextKey = String(paperKey ?? "").trim();
    const nextTargetLang = (opts.targetLang ?? "zh").trim() || "zh";
    const nextEmbed = opts.embed ?? true;

    // Warm iframe reuse: switching 重构 -> 原文 -> 重构 for the same paper/lang
    // resumes the live DOM iframe synchronously (0ms, zero loading flash, zero RPC).
    if (
      !opts.force &&
      this._mounted &&
      this._iframeEl &&
      this._hostEl &&
      this._hostEl.parentElement === container &&
      this._renderMeta &&
      this._paperKey === nextKey &&
      this._targetLang === nextTargetLang &&
      this._embed === nextEmbed
    ) {
      this._suspended = false;
      this._layerStack = opts.layerStack ?? this._layerStack;
      this._layout = opts.layout ?? this._layout;
      this._langMode = this._hasTranslation
        ? (opts.langMode ?? this._langMode)
        : "en";
      this._theme = opts.theme ?? this._theme;
      if (opts.defaultHighlightColor) {
        this._highlightColor = opts.defaultHighlightColor;
      }
      if (
        typeof opts.fontScale === "number" &&
        Number.isFinite(opts.fontScale)
      ) {
        this._fontScale = Math.max(0.8, Math.min(1.5, opts.fontScale));
      }
      if (opts.isZh !== undefined) {
        this._isZhOpt = opts.isZh;
      }
      this._onCreateAnnotation = opts.onCreateAnnotation;
      this._onCopyCitation = opts.onCopyCitation;
      this._onAskAi = opts.onAskAi;
      this._onHostShortcut = opts.onHostShortcut ?? this._onHostShortcut;
      this._onBackToPdf = opts.onBackToPdf ?? this._onBackToPdf;
      const nextHighlights = opts.initialHighlights
        ? [...opts.initialHighlights]
        : [];
      const prevJson = JSON.stringify(this._highlights);
      const nextJson = JSON.stringify(nextHighlights);
      this._highlights = nextHighlights;
      this._applyFontScaleToIframe();
      this._syncIframeState(prevJson === nextJson);
      opts.onRenderMeta?.(this._renderMeta);
      return this._renderMeta;
    }

    this.unmount();
    const seq = ++this._mountSeq;
    const doc = container.ownerDocument || document;
    const win = doc.defaultView || window;
    this._doc = doc;
    this._win = win;
    this._layerStack = opts.layerStack ?? null;
    this._paperKey = nextKey;
    this._targetLang = nextTargetLang;
    this._embed = nextEmbed;
    this._layout = opts.layout ?? "zen";
    this._langMode = opts.langMode ?? "zh";
    this._theme = opts.theme ?? "system";
    if (opts.defaultHighlightColor) {
      this._highlightColor = opts.defaultHighlightColor;
    }
    this._fontScale =
      typeof opts.fontScale === "number" && Number.isFinite(opts.fontScale)
        ? Math.max(0.8, Math.min(1.5, opts.fontScale))
        : 1.0;
    this._isZhOpt = opts.isZh;
    this._onCreateAnnotation = opts.onCreateAnnotation;
    this._onCopyCitation = opts.onCopyCitation;
    this._onAskAi = opts.onAskAi;
    this._onHostShortcut = opts.onHostShortcut;
    this._onBackToPdf = opts.onBackToPdf;
    this._highlights = opts.initialHighlights
      ? [...opts.initialHighlights]
      : [];

    const host = doc.createElement("div");
    host.className = "pf-reconstruct-host";
    host.setAttribute("data-pf-testid", "reconstruct-reader-host");
    const status = doc.createElement("div");
    status.className = "pf-reconstruct-status";
    status.textContent = this._isZh
      ? "正在加载重构阅读视图…"
      : "Loading reflowable reader…";
    host.appendChild(status);
    container.appendChild(host);
    this._hostEl = host;

    let res: NativeReconstructRenderDto | null = null;
    try {
      res = await opts.client.reconstructRender(this._paperKey, {
        layout: this._layout,
        target_lang: nextTargetLang,
        force: opts.force,
        embed: nextEmbed,
      });
    } catch (err) {
      if (seq !== this._mountSeq || this._hostEl !== host) return null;
      const detail =
        err instanceof Error ? err.message.trim() : String(err || "").trim();
      const baseMsg =
        t("reconstruct_load_failed") ||
        (this._isZh
          ? "重构阅读视图加载失败"
          : "Failed to load reflowable reader");
      this._renderStatusError(
        status,
        detail ? `${baseMsg}: ${detail}` : baseMsg,
        container,
        paperKey,
        opts
      );
      return null;
    }

    if (seq !== this._mountSeq || this._hostEl !== host) return null;

    if (!res?.html) {
      const emptyMsg = this._isZh
        ? "当前文献暂无可重构的正文内容，请先解析全文后再试"
        : "No reflowable article content available yet. Parse full text and try again.";
      this._renderStatusError(status, emptyMsg, container, paperKey, opts);
      return null;
    }

    this._renderMeta = res;
    this._hasTranslation = Boolean(res.has_translation);
    if (!this._hasTranslation) {
      this._langMode = "en";
    }

    host.textContent = "";
    const iframe = doc.createElement("iframe");
    iframe.className = "pf-reconstruct-iframe";
    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
    iframe.setAttribute("data-pf-testid", "reconstruct-reader-iframe");
    iframe.setAttribute(
      "title",
      this._isZh ? "PaperForge 重构阅读器" : "PaperForge Reflowable Reader"
    );
    const rewrittenHtml = rewriteRelativeAssetsHtml(
      opts.embed === false ? res.html : ensureObsidianEmbedHtml(res.html),
      res.assets_base_dir
    );
    this._bakedHighlightsJson = JSON.stringify(this._highlights);
    const preparedHtml = injectInitialReconstructStateHtml(rewrittenHtml, {
      layout: this._layout,
      langMode: this._langMode,
      theme: this._resolvedTheme(),
      fontScale: this._fontScale,
      highlights: this._highlights,
      scrollToId: this._pendingScrollId,
    });
    iframe.srcdoc = preparedHtml;
    iframe.addEventListener("load", () => {
      if (seq === this._mountSeq && this._mounted) {
        const highlightsUnchanged =
          JSON.stringify(this._highlights) === this._bakedHighlightsJson;
        this._syncIframeState(highlightsUnchanged);
        this._bindIframeInteractions(iframe);
      }
    });
    host.appendChild(iframe);
    this._iframeEl = iframe;
    this._mounted = true;
    this._suspended = false;

    this._onMessage = (ev: MessageEvent) => this._handleMessage(ev);
    win.addEventListener("message", this._onMessage);

    this._onDocPointerDown = (ev: Event) => {
      if (
        this._popoverEl &&
        ev.target instanceof Node &&
        !this._popoverEl.contains(ev.target)
      ) {
        this._dismissPopover();
      }
    };
    doc.addEventListener("pointerdown", this._onDocPointerDown);

    this._onDocKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (this._layerStack) return;
      if (ev.key === "Escape") {
        if (this._hasVisibleModalContainer()) return;
        if (this._lightboxEl) {
          ev.preventDefault();
          ev.stopPropagation();
          this.closeLightbox();
          return;
        }
        if (this._popoverEl) {
          ev.preventDefault();
          ev.stopPropagation();
          this._dismissPopover();
        }
      }
    };
    doc.addEventListener("keydown", this._onDocKeyDown);

    if (typeof MutationObserver === "function" && doc.body) {
      this._themeObserver = new MutationObserver(() => {
        if (this._mounted && !this._suspended && this._theme === "system") {
          this._postTheme();
        }
      });
      this._themeObserver.observe(doc.body, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }

    this._syncIframeState(true);
    opts.onRenderMeta?.(res);
    return res;
  }

  /**
   * Keeps the live iframe warm in memory while hidden (e.g. switching 重构 -> 原文)
   * so switching back to 重构 is 0ms with zero loading screen and zero RPC.
   */
  suspend(): void {
    this._dismissPopover();
    this.closeLightbox(false);
    if (this._mounted) {
      this._suspended = true;
    }
  }

  unmount(): void {
    this._mountSeq += 1;
    this._dismissPopover();
    this.closeLightbox(false);
    if (this._onMessage && this._win) {
      this._win.removeEventListener("message", this._onMessage);
    }
    if (this._onDocPointerDown && this._doc) {
      this._doc.removeEventListener("pointerdown", this._onDocPointerDown);
    }
    if (this._onDocKeyDown && this._doc) {
      this._doc.removeEventListener("keydown", this._onDocKeyDown);
    }
    if (this._onIframeKeyDown && this._iframeDoc) {
      try {
        this._iframeDoc.removeEventListener("keydown", this._onIframeKeyDown);
      } catch {
        // Ignore detached/cross-origin iframe teardown errors
      }
    }
    this._themeObserver?.disconnect();
    this._themeObserver = null;
    this._onMessage = null;
    this._onDocPointerDown = null;
    this._onDocKeyDown = null;
    this._iframeDoc = null;
    this._onIframeKeyDown = null;
    this._onHostShortcut = undefined;
    this._onBackToPdf = undefined;
    this._hostEl?.remove();
    this._hostEl = null;
    this._iframeEl = null;
    this._renderMeta = null;
    this._pendingScrollId = null;
    this._layerStack = null;
    this._lightboxPrevFocus = null;
    this._mounted = false;
    this._suspended = false;
    this._bakedHighlightsJson = "";
  }

  isMounted(): boolean {
    return this._mounted && !this._suspended;
  }

  getLayout(): ReconstructLayoutMode {
    return this._layout;
  }

  getLangMode(): ReconstructLangMode {
    return this._langMode;
  }

  getTheme(): ReconstructThemeMode {
    return this._theme;
  }

  getHighlightColor(): AnnotationColor {
    return this._highlightColor;
  }

  setHighlightColor(color: AnnotationColor): void {
    this._highlightColor = color;
  }

  getFontScale(): number {
    return this._fontScale;
  }

  setFontScale(scale: number): number {
    const clamped = Math.max(0.8, Math.min(1.5, Math.round(scale * 100) / 100));
    this._fontScale = clamped;
    this._applyFontScaleToIframe();
    this._post({ type: "pf:set-font-scale", scale: clamped });
    return clamped;
  }

  adjustFontScale(delta: number): number {
    return this.setFontScale(this._fontScale + delta);
  }

  private _applyFontScaleToIframe(): void {
    try {
      const idoc = this._iframeEl?.contentDocument;
      if (idoc?.documentElement) {
        idoc.documentElement.style.fontSize = `${Math.round(this._fontScale * 100)}%`;
      }
    } catch {
      // Cross-origin or detached iframe fallback uses postMessage
    }
  }

  private _bindIframeInteractions(iframe: HTMLIFrameElement): void {
    try {
      const idoc = iframe.contentDocument;
      if (!idoc) return;
      this._applyFontScaleToIframe();
      if (this._onIframeKeyDown && this._iframeDoc) {
        try {
          this._iframeDoc.removeEventListener("keydown", this._onIframeKeyDown);
        } catch {
          // Ignore detached iframe cleanup errors
        }
      }
      this._iframeDoc = idoc;
      this._onIframeKeyDown = (ev: KeyboardEvent) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === "Escape") {
          if (this._hasVisibleModalContainer()) return;
          if (this._layerStack?.hasOpen()) {
            if (this._layerStack.handleKeyDown(ev)) return;
          }
          if (this._lightboxEl) {
            ev.preventDefault();
            ev.stopPropagation();
            this.closeLightbox();
            return;
          }
          if (this._popoverEl) {
            ev.preventDefault();
            ev.stopPropagation();
            this._dismissPopover();
          }
          return;
        }
        const target = ev.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        const inInput =
          tag === "input" ||
          tag === "textarea" ||
          Boolean(target?.isContentEditable);
        const resolved = resolvePdfKeyAction(ev, {
          inInput,
          inSearchInput: false,
          hasSearchValue: false,
          hasSelection: false,
          currentPage: 1,
          totalPages: 1,
          surfaceMode: "reconstruct",
        });
        if (
          resolved &&
          (resolved.action === "cycle_theme" ||
            resolved.action === "undo" ||
            resolved.action === "toggle_sidebar")
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          this._onHostShortcut?.(resolved.action);
        }
      };
      idoc.addEventListener("keydown", this._onIframeKeyDown);
      idoc.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement | null;
        const img =
          target?.tagName === "IMG"
            ? (target as HTMLImageElement)
            : (target?.closest?.("img") as HTMLImageElement | null);
        if (!img || !img.src) return;
        if (
          img.naturalWidth > 0 &&
          img.naturalWidth < 48 &&
          img.naturalHeight < 48
        ) {
          return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        const figure = img.closest?.("figure");
        const cap =
          figure?.querySelector?.("figcaption")?.textContent?.trim() ||
          img.alt ||
          "";
        this.openLightbox(img.src, cap);
      });
    } catch {
      // Non-fatal if sandbox blocks contentDocument access
    }
  }

  openLightbox(src: string, caption = ""): void {
    const cleanSrc = String(src ?? "").trim();
    if (!cleanSrc || !this._hostEl || !this._doc) return;
    // Duplicate re-entry guard: prevent sync iframe click + async pf:figure-zoom
    // from tearing down and flashing a second lightbox for the exact same image.
    if (this._lightboxEl && this._lightboxSrc === cleanSrc) {
      try {
        this._lightboxEl.focus({ preventScroll: true });
      } catch {
        this._lightboxEl.focus?.();
      }
      return;
    }
    this._clearIframeSelection();
    const doc = this._doc;
    const prevActive = doc.activeElement;
    const capturedPrevFocus =
      prevActive instanceof HTMLElement &&
      prevActive !== doc.body &&
      prevActive !== doc.documentElement &&
      (!this._lightboxEl || !this._lightboxEl.contains(prevActive))
        ? prevActive
        : (this._iframeEl ?? this._hostEl);
    this.closeLightbox(false);
    this._lightboxPrevFocus = capturedPrevFocus;
    let zoom = 1;

    const backdrop = doc.createElement("div");
    backdrop.className = "pf-reconstruct-lightbox";
    backdrop.tabIndex = -1;
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("data-pf-testid", "reconstruct-lightbox");
    backdrop.setAttribute(
      "aria-label",
      caption || (this._isZh ? "图表暗房预览" : "Figure Darkroom Lightbox")
    );

    const bar = doc.createElement("div");
    bar.className = "pf-reconstruct-lightbox-bar";
    const capEl = doc.createElement("span");
    capEl.className = "pf-reconstruct-lightbox-caption";
    capEl.textContent =
      caption || (this._isZh ? "图表暗房查看" : "Figure Preview");
    bar.appendChild(capEl);

    const ctrls = doc.createElement("div");
    ctrls.className = "pf-reconstruct-lightbox-controls";
    const zoomLabel = doc.createElement("span");
    zoomLabel.className = "pf-reconstruct-lightbox-zoom pf-tnum";
    zoomLabel.textContent = "100%";

    const imgWrap = doc.createElement("div");
    imgWrap.className = "pf-reconstruct-lightbox-stage";
    const img = doc.createElement("img");
    img.className = "pf-reconstruct-lightbox-img";
    img.src = cleanSrc;
    img.alt = caption || (this._isZh ? "图表" : "Figure");
    img.setAttribute("data-pf-testid", "reconstruct-lightbox-img");

    const applyZoom = (next: number) => {
      zoom = Math.max(0.5, Math.min(3.0, Math.round(next * 100) / 100));
      const zoomedIn = zoom > 1;
      imgWrap.classList.toggle("is-zoomed", zoomedIn);
      img.classList.toggle("is-zoomed", zoomedIn);
      if (zoomedIn) {
        if (img.naturalWidth > 0) {
          const baseW = Math.min(
            img.naturalWidth,
            Math.max(240, (imgWrap.clientWidth || 800) - 40)
          );
          img.style.setProperty("width", `${Math.round(baseW * zoom)}px`);
          img.style.removeProperty("transform");
        } else {
          img.style.removeProperty("width");
          img.style.setProperty("transform", `scale(${zoom})`);
        }
      } else {
        img.style.removeProperty("width");
        if (zoom === 1) {
          img.style.removeProperty("transform");
        } else {
          img.style.setProperty("transform", `scale(${zoom})`);
        }
      }
      zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    };

    const mkBtn = (
      icon: "minus" | "plus" | "x",
      label: string,
      testid: string,
      onClick: () => void
    ) => {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = "pf-reconstruct-lightbox-btn pf-pdf-hit-target";
      b.setAttribute("aria-label", label);
      b.title = label;
      b.setAttribute("data-pf-testid", testid);
      setPfIcon(b, icon, 14);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick();
      });
      return b;
    };

    ctrls.appendChild(
      mkBtn(
        "minus",
        this._isZh ? "缩小" : "Zoom out",
        "reconstruct-lightbox-zoom-out",
        () => applyZoom(zoom - 0.25)
      )
    );
    ctrls.appendChild(zoomLabel);
    ctrls.appendChild(
      mkBtn(
        "plus",
        this._isZh ? "放大" : "Zoom in",
        "reconstruct-lightbox-zoom-in",
        () => applyZoom(zoom + 0.25)
      )
    );
    ctrls.appendChild(
      mkBtn(
        "x",
        t("lightbox_close") || (this._isZh ? "关闭 (Esc)" : "Close (Esc)"),
        "reconstruct-lightbox-close",
        () => this.closeLightbox()
      )
    );
    const escHint = doc.createElement("span");
    escHint.className = "pf-reconstruct-lightbox-hint";
    const escKbd = doc.createElement("kbd");
    escKbd.className = "pf-kbd";
    escKbd.textContent = "Esc";
    escHint.appendChild(escKbd);
    ctrls.appendChild(escHint);
    bar.appendChild(ctrls);

    img.addEventListener("click", (e) => {
      e.stopPropagation();
      applyZoom(zoom > 1.05 ? 1 : 2);
    });
    imgWrap.appendChild(img);

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop || e.target === imgWrap) {
        this.closeLightbox();
      }
    });

    backdrop.appendChild(bar);
    backdrop.appendChild(imgWrap);

    // Synchronized reveal: keep backdrop opacity at 0 until the image decodes
    // (capped at 60ms) so there is zero 18ms solid-black empty backdrop flash.
    const alreadyReady = img.complete && img.naturalWidth > 0;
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
    const showBrokenPlaceholder = () => {
      if (imgWrap.querySelector(".pf-reconstruct-lightbox-error")) return;
      img.classList.add("pf-is-hidden");
      const errEl = doc.createElement("div");
      errEl.className = "pf-reconstruct-lightbox-error";
      errEl.setAttribute("role", "status");
      errEl.setAttribute("data-pf-testid", "reconstruct-lightbox-img-error");
      errEl.textContent = this._isZh
        ? "图片加载失败或资源文件不存在"
        : "Failed to load image";
      imgWrap.appendChild(errEl);
      reveal();
    };
    img.addEventListener("error", showBrokenPlaceholder, { once: true });
    if (!alreadyReady) {
      img.addEventListener("load", reveal, { once: true });
      if (typeof img.decode === "function") {
        void img.decode().then(reveal, reveal);
      }
      this._lightboxRevealTimer = setTimeout(reveal, 60);
    }

    this._hostEl.appendChild(backdrop);
    this._lightboxEl = backdrop;
    this._lightboxSrc = cleanSrc;
    this._layerStack?.register(
      `${this._layerPrefix}:lightbox`,
      () => {
        this.closeLightbox();
      },
      { priority: LAYER_PRIORITY.lightbox, element: backdrop }
    );

    try {
      backdrop.focus({ preventScroll: true });
    } catch {
      backdrop.focus?.();
    }
  }

  closeLightbox(restoreFocus = true): void {
    const wasOpen = this._lightboxEl !== null;
    if (this._lightboxRevealTimer !== null) {
      clearTimeout(this._lightboxRevealTimer);
      this._lightboxRevealTimer = null;
    }
    this._lightboxSrc = "";
    this._layerStack?.unregister(`${this._layerPrefix}:lightbox`);
    this._lightboxEl?.remove();
    this._lightboxEl = null;
    const target = this._lightboxPrevFocus;
    this._lightboxPrevFocus = null;
    if (wasOpen && restoreFocus) {
      const fallback =
        target && target.isConnected
          ? target
          : this._iframeEl?.isConnected
            ? this._iframeEl
            : this._hostEl?.isConnected
              ? this._hostEl
              : null;
      if (fallback) {
        if (fallback === this._hostEl && fallback.tabIndex < 0) {
          fallback.tabIndex = -1;
        }
        try {
          fallback.focus({ preventScroll: true });
        } catch {
          fallback.focus?.();
        }
      }
    }
  }

  isLightboxOpen(): boolean {
    return this._lightboxEl !== null;
  }

  hasTranslation(): boolean {
    return this._hasTranslation;
  }

  getRenderMeta(): NativeReconstructRenderDto | null {
    return this._renderMeta;
  }

  getIframe(): HTMLIFrameElement | null {
    return this._iframeEl;
  }

  setLayout(layout: ReconstructLayoutMode): void {
    this._layout = layout;
    this._post({ type: "pf:set-layout", layout });
  }

  setLangMode(mode: ReconstructLangMode): void {
    this._langMode = mode;
    this._post({ type: "pf:set-mode", mode });
  }

  setTheme(theme: ReconstructThemeMode): void {
    this._theme = theme;
    this._postTheme();
  }

  scrollToId(id: string): void {
    const clean = String(id ?? "").trim();
    if (!clean) return;
    this._pendingScrollId = clean;
    this._post({ type: "pf:scroll-to", id: clean });
  }

  applyHighlights(highlights: ReconstructHighlightItem[]): void {
    this._highlights = [...highlights];
    this._bakedHighlightsJson = JSON.stringify(this._highlights);
    this._post({ type: "pf:apply-highlights", highlights: this._highlights });
  }

  private _resolvedTheme(): "light" | "dark" {
    if (this._theme === "light" || this._theme === "dark") return this._theme;
    return this._doc ? detectObsidianTheme(this._doc) : "light";
  }

  private _postTheme(): void {
    this._post({ type: "pf:set-theme", theme: this._resolvedTheme() });
  }

  private _syncIframeState(skipHighlights = false): void {
    this._post({ type: "pf:set-layout", layout: this._layout });
    this._post({ type: "pf:set-mode", mode: this._langMode });
    this._postTheme();
    if (!skipHighlights) {
      this._post({ type: "pf:apply-highlights", highlights: this._highlights });
    }
    if (this._pendingScrollId) {
      this._post({ type: "pf:scroll-to", id: this._pendingScrollId });
      this._pendingScrollId = null;
    }
  }

  private _post(msg: Record<string, unknown>): void {
    try {
      this._iframeEl?.contentWindow?.postMessage(msg, "*");
    } catch {
      // Non-fatal in detached or torn-down iframe states
    }
  }

  private _handleMessage(ev: MessageEvent): void {
    if (!this._mounted || this._suspended || !this._iframeEl) return;
    if (ev.source && ev.source !== this._iframeEl.contentWindow) return;
    const d = ev.data as Record<string, unknown> | null;
    if (!d || typeof d !== "object") return;

    if (d.type === "pf:figure-zoom") {
      const src = String(d.src ?? "").trim();
      const caption = String(d.caption ?? d.alt ?? "").trim();
      if (src) this.openLightbox(src, caption);
      return;
    }

    if (d.type !== "pf:selection") return;
    if (this._lightboxEl) return;

    const quote = String(d.quote ?? "").trim();
    if (!quote) {
      this._dismissPopover();
      return;
    }
    const block_id = String(d.block_id ?? "").trim();
    const rawPage = Number(d.page);
    const page =
      Number.isFinite(rawPage) && rawPage >= 1 ? Math.trunc(rawPage) : 1;
    const anchor_lang =
      String(d.anchor_lang ?? "").trim() ||
      (this._langMode === "en" ? "en" : "zh");
    const rect =
      d.rect && typeof d.rect === "object"
        ? (d.rect as {
            left?: number;
            top?: number;
            x?: number;
            y?: number;
            width?: number;
            height?: number;
          })
        : undefined;

    this._showSelectionPopover({ block_id, page, quote, anchor_lang }, rect);
  }

  private _showSelectionPopover(
    sel: {
      block_id: string;
      page: number;
      quote: string;
      anchor_lang: string;
    },
    rect?: {
      left?: number;
      top?: number;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    }
  ): void {
    this._dismissPopover();
    if (!this._hostEl || !this._doc) return;
    const doc = this._doc;

    const bar = doc.createElement("div");
    bar.className = "pf-reconstruct-bar pf-elev-floating";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("data-pf-testid", "reconstruct-selection-bar");
    bar.setAttribute(
      "aria-label",
      this._isZh ? "选段工具栏" : "Selection toolbar"
    );

    const hostW = this._hostEl.clientWidth || 640;
    const hostH = this._hostEl.clientHeight || 640;
    const rectLeft =
      typeof rect?.left === "number"
        ? rect.left
        : typeof rect?.x === "number"
          ? rect.x
          : undefined;
    const rectTop =
      typeof rect?.top === "number"
        ? rect.top
        : typeof rect?.y === "number"
          ? rect.y
          : undefined;
    const rawLeft =
      rectLeft !== undefined ? rectLeft + (rect?.width ?? 0) / 2 : hostW / 2;
    const clampedLeft = Math.max(
      148,
      Math.min(Math.max(148, hostW - 148), Math.round(rawLeft))
    );
    const preferredTop =
      rectTop !== undefined
        ? rectTop < 56
          ? rectTop + (rect?.height ?? 20) + 10
          : rectTop - 44
        : 12;
    const clampedTop = Math.max(
      12,
      Math.min(Math.max(12, hostH - 52), Math.round(preferredTop))
    );
    bar.style.left = `${clampedLeft}px`;
    bar.style.top = `${clampedTop}px`;

    const row = doc.createElement("div");
    row.className = "pf-reconstruct-bar-row";
    bar.appendChild(row);

    // 5 highlight color swatches (yellow, green, blue, pink, purple)
    for (const sw of RECONSTRUCT_HIGHLIGHT_SWATCHES) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = `pf-reconstruct-swatch is-${sw.id}${
        this._highlightColor === sw.id ? " is-selected" : ""
      }`;
      btn.setAttribute("data-pf-testid", `reconstruct-hl-${sw.id}`);
      const tip = this._isZh
        ? `高亮（${sw.labelZh}）`
        : `Highlight (${sw.labelEn})`;
      btn.setAttribute("aria-label", tip);
      btn.title = tip;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this._highlightColor = sw.id;
        void this._commitSelection({
          anchor_kind: "block_text",
          block_id: sel.block_id,
          page: sel.page,
          quote: sel.quote,
          anchor_lang: sel.anchor_lang,
          color: sw.id,
        });
      });
      row.appendChild(btn);
    }

    const sep = doc.createElement("span");
    sep.className = "pf-reconstruct-bar-sep";
    row.appendChild(sep);

    const addAction = (
      icon: "underline" | "sticky-note" | "quote" | "sparkles",
      labelZh: string,
      labelEn: string,
      testid: string,
      onClick: (e: MouseEvent) => void
    ) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "pf-reconstruct-tool-btn";
      btn.setAttribute("data-pf-testid", testid);
      const label = this._isZh ? labelZh : labelEn;
      btn.setAttribute("aria-label", label);
      btn.title = label;
      setPfIcon(btn, icon, 14);
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick(e);
      });
      row.appendChild(btn);
      return btn;
    };

    // Tool 6: Underline (respects active highlight color)
    addAction(
      "underline",
      "下划线",
      "Underline",
      "reconstruct-sel-underline",
      () => {
        void this._commitSelection({
          anchor_kind: "block_text",
          block_id: sel.block_id,
          page: sel.page,
          quote: sel.quote,
          anchor_lang: sel.anchor_lang,
          color: this._highlightColor,
          kind: "underline",
        });
      }
    );

    // Tool 7: Add Note (inline note drawer inside selection bar)
    let noteRowEl: HTMLElement | null = null;
    addAction(
      "sticky-note",
      "添加批注笔记",
      "Add Note",
      "reconstruct-sel-note",
      () => {
        if (noteRowEl) {
          noteRowEl.querySelector<HTMLInputElement>("input")?.focus();
          return;
        }
        noteRowEl = doc.createElement("div");
        noteRowEl.className = "pf-reconstruct-note-row";
        noteRowEl.setAttribute("data-pf-testid", "reconstruct-note-editor");
        const input = doc.createElement("input");
        input.type = "text";
        input.className = "pf-reconstruct-note-input";
        input.placeholder = this._isZh
          ? "输入批注内容，回车保存…"
          : "Add a note, Enter to save…";
        input.setAttribute("data-pf-testid", "reconstruct-note-input");
        const saveBtn = doc.createElement("button");
        saveBtn.type = "button";
        saveBtn.className = "pf-reconstruct-note-save";
        saveBtn.textContent = this._isZh ? "保存" : "Save";
        saveBtn.setAttribute("data-pf-testid", "reconstruct-note-save");
        const submitNote = () => {
          const comment = input.value.trim();
          void this._commitSelection({
            anchor_kind: "block_text",
            block_id: sel.block_id,
            page: sel.page,
            quote: sel.quote,
            anchor_lang: sel.anchor_lang,
            color: this._highlightColor,
            kind: "highlight",
            comment,
          });
        };
        saveBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          submitNote();
        });
        input.addEventListener("keydown", (ev) => {
          if (ev.isComposing || ev.keyCode === 229) return;
          if (ev.key === "Enter") {
            ev.preventDefault();
            ev.stopPropagation();
            submitNote();
          }
        });
        noteRowEl.appendChild(input);
        noteRowEl.appendChild(saveBtn);
        bar.appendChild(noteRowEl);
        input.focus();
      }
    );

    // Tool 8: Copy Quote / Citation
    addAction(
      "quote",
      "复制引用",
      "Copy Quote / Citation",
      "reconstruct-sel-cite",
      () => {
        if (this._onCopyCitation) {
          void this._onCopyCitation({
            page: sel.page,
            quote: sel.quote,
            block_id: sel.block_id,
          });
        } else {
          const cite = `> "${sel.quote}"\n— [[${this._paperKey} p.${sel.page}]]`;
          void navigator.clipboard?.writeText?.(cite).catch(() => {});
        }
        this._dismissPopover();
      }
    );

    // Tool 9: Ask AI
    addAction(
      "sparkles",
      "向 AI 提问该选段",
      "Ask AI about selection",
      "reconstruct-sel-ask-ai",
      () => {
        if (this._onAskAi) {
          void this._onAskAi({
            page: sel.page,
            quote: sel.quote,
            block_id: sel.block_id,
          });
        } else {
          const prompt = `Analyze this passage from paper ${this._paperKey || "CURRENT_PAPER"} (p.${sel.page}):\n> "${sel.quote}"`;
          void navigator.clipboard?.writeText?.(prompt).catch(() => {});
        }
        this._dismissPopover();
      }
    );

    this._hostEl.appendChild(bar);
    this._popoverEl = bar;
    this._layerStack?.register(
      `${this._layerPrefix}:selection-bar`,
      () => {
        this._dismissPopover();
      },
      { priority: LAYER_PRIORITY.popover, element: bar }
    );
  }

  private async _commitSelection(
    payload: ReconstructSelectionPayload
  ): Promise<void> {
    const seq = this._mountSeq;
    const key = this._paperKey;
    this._dismissPopover();
    this._clearIframeSelection();
    const res = await this._onCreateAnnotation?.(payload);
    if (!this._mounted || seq !== this._mountSeq || key !== this._paperKey) {
      return;
    }
    if (Array.isArray(res)) {
      this.applyHighlights(res);
    } else {
      this.applyHighlights([
        ...this._highlights,
        {
          id: `hl-${Date.now()}`,
          block_id: payload.block_id || undefined,
          quote: payload.quote,
          color: payload.color,
          page: payload.page,
          anchor_lang: payload.anchor_lang,
          ...(payload.kind === "underline"
            ? { kind: "underline" as const }
            : {}),
        },
      ]);
    }
  }

  private _clearIframeSelection(): void {
    try {
      this._iframeEl?.contentWindow?.getSelection?.()?.removeAllRanges?.();
    } catch {
      // Cross-origin or detached iframe: safe to ignore.
    }
  }

  private _dismissPopover(): void {
    this._layerStack?.unregister(`${this._layerPrefix}:selection-bar`);
    this._popoverEl?.remove();
    this._popoverEl = null;
  }
}
