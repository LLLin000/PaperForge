/**
 * Unified Reflowable HTML Reader controller (`paperforge-reconstruct`).
 * Hosts reconstructed article HTML in a sandboxed srcdoc iframe so reader CSS
 * never leaks into Obsidian, bridging layout/language/theme/scroll/highlights
 * and text-selection annotation creation over postMessage.
 */

import { Platform } from "obsidian";
import type {
  AnnotationColor,
  NativeReconstructRenderDto,
  PaperForgeClient,
  PdfAnnotationDto,
  ReconstructLangMode,
  ReconstructLayoutMode,
  ReconstructThemeMode,
} from "../client/paperforge-client";

export interface ReconstructHighlightItem {
  id: string;
  block_id?: string;
  quote?: string;
  color?: string;
  page?: number;
  anchor_lang?: string;
}

export interface ReconstructSelectionPayload {
  anchor_kind: "block_text";
  block_id: string;
  page: number;
  quote: string;
  anchor_lang: string;
  color: AnnotationColor;
  comment?: string;
}

export interface ReconstructMountOptions {
  client: Pick<PaperForgeClient, "reconstructRender">;
  layout?: ReconstructLayoutMode;
  langMode?: ReconstructLangMode;
  targetLang?: string;
  theme?: ReconstructThemeMode;
  force?: boolean;
  embed?: boolean;
  isZh?: boolean;
  initialHighlights?: ReconstructHighlightItem[];
  onCreateAnnotation?: (
    payload: ReconstructSelectionPayload
  ) =>
    | Promise<ReconstructHighlightItem[] | void>
    | ReconstructHighlightItem[]
    | void;
  onRenderMeta?: (res: NativeReconstructRenderDto) => void;
}

const HIGHLIGHT_SWATCHES: ReadonlyArray<{
  id: AnnotationColor;
  labelZh: string;
  labelEn: string;
}> = [
  { id: "yellow", labelZh: "黄", labelEn: "Yellow" },
  { id: "green", labelZh: "绿", labelEn: "Green" },
  { id: "blue", labelZh: "蓝", labelEn: "Blue" },
  { id: "pink", labelZh: "粉", labelEn: "Pink" },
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
      const s = rawSrc.trim();
      if (!s || /^(?:https?:|data:|blob:|app:|file:|\/)/i.test(s)) return full;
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
    });
  }
  return out;
}

export class ReconstructReaderController {
  private _hostEl: HTMLElement | null = null;
  private _iframeEl: HTMLIFrameElement | null = null;
  private _popoverEl: HTMLElement | null = null;
  private _mounted = false;
  private _paperKey = "";
  private _layout: ReconstructLayoutMode = "zen";
  private _langMode: ReconstructLangMode = "zh";
  private _theme: ReconstructThemeMode = "system";
  private _hasTranslation = false;
  private _renderMeta: NativeReconstructRenderDto | null = null;
  private _highlights: ReconstructHighlightItem[] = [];
  private _onCreateAnnotation: ReconstructMountOptions["onCreateAnnotation"];
  private _isZh = true;
  private _doc: Document | null = null;
  private _win: Window | null = null;
  private _onMessage: ((ev: MessageEvent) => void) | null = null;
  private _onDocPointerDown: ((ev: Event) => void) | null = null;
  private _onDocKeyDown: ((ev: KeyboardEvent) => void) | null = null;
  private _themeObserver: MutationObserver | null = null;
  private _pendingScrollId: string | null = null;
  private _mountSeq = 0;

  async mount(
    container: HTMLElement,
    paperKey: string,
    opts: ReconstructMountOptions
  ): Promise<NativeReconstructRenderDto | null> {
    this.unmount();
    const seq = ++this._mountSeq;
    const doc = container.ownerDocument || document;
    const win = doc.defaultView || window;
    this._doc = doc;
    this._win = win;
    this._paperKey = String(paperKey ?? "").trim();
    this._layout = opts.layout ?? "zen";
    this._langMode = opts.langMode ?? "zh";
    this._theme = opts.theme ?? "system";
    this._isZh = opts.isZh ?? true;
    this._onCreateAnnotation = opts.onCreateAnnotation;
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

    const res = await opts.client.reconstructRender(this._paperKey, {
      layout: this._layout,
      target_lang: opts.targetLang ?? "zh",
      force: opts.force,
      embed: opts.embed ?? true,
    });

    if (seq !== this._mountSeq || this._hostEl !== host) return null;

    if (!res?.html) {
      status.textContent = this._isZh
        ? "当前文献暂无可重构的 XML / HTML / OCR 数据"
        : "No reconstructible XML, HTML, or OCR bundle available for this paper.";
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
    const preparedHtml = rewriteRelativeAssetsHtml(
      opts.embed === false ? res.html : ensureObsidianEmbedHtml(res.html),
      res.assets_base_dir
    );
    iframe.srcdoc = preparedHtml;
    iframe.addEventListener("load", () => {
      if (seq === this._mountSeq && this._mounted) {
        this._syncIframeState();
      }
    });
    host.appendChild(iframe);
    this._iframeEl = iframe;
    this._mounted = true;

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
      if (ev.key === "Escape" && this._popoverEl) {
        this._dismissPopover();
      }
    };
    doc.addEventListener("keydown", this._onDocKeyDown);

    if (typeof MutationObserver === "function" && doc.body) {
      this._themeObserver = new MutationObserver(() => {
        if (this._mounted && this._theme === "system") {
          this._postTheme();
        }
      });
      this._themeObserver.observe(doc.body, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }

    this._syncIframeState();
    opts.onRenderMeta?.(res);
    return res;
  }

  unmount(): void {
    this._mountSeq += 1;
    this._dismissPopover();
    if (this._onMessage && this._win) {
      this._win.removeEventListener("message", this._onMessage);
    }
    if (this._onDocPointerDown && this._doc) {
      this._doc.removeEventListener("pointerdown", this._onDocPointerDown);
    }
    if (this._onDocKeyDown && this._doc) {
      this._doc.removeEventListener("keydown", this._onDocKeyDown);
    }
    this._themeObserver?.disconnect();
    this._themeObserver = null;
    this._onMessage = null;
    this._onDocPointerDown = null;
    this._onDocKeyDown = null;
    this._hostEl?.remove();
    this._hostEl = null;
    this._iframeEl = null;
    this._renderMeta = null;
    this._pendingScrollId = null;
    this._mounted = false;
  }

  isMounted(): boolean {
    return this._mounted;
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
    this._post({ type: "pf:apply-highlights", highlights: this._highlights });
  }

  private _resolvedTheme(): "light" | "dark" {
    if (this._theme === "light" || this._theme === "dark") return this._theme;
    return this._doc ? detectObsidianTheme(this._doc) : "light";
  }

  private _postTheme(): void {
    this._post({ type: "pf:set-theme", theme: this._resolvedTheme() });
  }

  private _syncIframeState(): void {
    this._post({ type: "pf:set-layout", layout: this._layout });
    this._post({ type: "pf:set-mode", mode: this._langMode });
    this._postTheme();
    if (this._highlights.length > 0) {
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
    if (!this._mounted || !this._iframeEl) return;
    if (ev.source && ev.source !== this._iframeEl.contentWindow) return;
    const d = ev.data as Record<string, unknown> | null;
    if (!d || typeof d !== "object" || d.type !== "pf:selection") return;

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

    const bar = this._doc.createElement("div");
    bar.className = "pf-reconstruct-bar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("data-pf-testid", "reconstruct-selection-bar");
    bar.setAttribute(
      "aria-label",
      this._isZh ? "添加高亮批注" : "Create highlight"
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
    const clampedLeft = Math.max(92, Math.min(hostW - 92, Math.round(rawLeft)));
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

    for (const sw of HIGHLIGHT_SWATCHES) {
      const btn = this._doc.createElement("button");
      btn.type = "button";
      btn.className = `pf-reconstruct-swatch is-${sw.id}`;
      btn.setAttribute("data-pf-testid", `reconstruct-hl-${sw.id}`);
      btn.setAttribute(
        "aria-label",
        this._isZh ? `高亮（${sw.labelZh}）` : `Highlight (${sw.labelEn})`
      );
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        void this._commitSelection({
          anchor_kind: "block_text",
          block_id: sel.block_id,
          page: sel.page,
          quote: sel.quote,
          anchor_lang: sel.anchor_lang,
          color: sw.id,
        });
      });
      bar.appendChild(btn);
    }

    this._hostEl.appendChild(bar);
    this._popoverEl = bar;
  }

  private async _commitSelection(
    payload: ReconstructSelectionPayload
  ): Promise<void> {
    this._dismissPopover();
    const res = await this._onCreateAnnotation?.(payload);
    if (!this._mounted) return;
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
        },
      ]);
    }
  }

  private _dismissPopover(): void {
    this._popoverEl?.remove();
    this._popoverEl = null;
  }
}
