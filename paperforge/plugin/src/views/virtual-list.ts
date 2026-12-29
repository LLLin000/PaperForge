/**
 * Zero-dependency fixed-row-height VirtualList (O(1) DOM nodes regardless of total rows).
 * Uses rAF-throttled passive scroll listening, `[start, end]` range diffing,
 * keyed DOM row recycling, and async page-fetch generation guards for 60fps scrolling.
 */

import { getActiveLang } from "../i18n";

export interface VirtualListOptions<T> {
  rowHeight: number;
  overscan?: number;
  maxHeightPx?: number;
  ariaLabel?: string;
  renderRow: (rowEl: HTMLElement, item: T, index: number) => void;
  fetchPage?: (offset: number, limit: number) => Promise<T[]>;
}

interface MountedRow<T> {
  el: HTMLElement;
  item: T | undefined;
  isPlaceholder: boolean;
  isError: boolean;
  isErrorLeader: boolean;
}

interface FailedPageState {
  error: unknown;
  attempts: number;
  failedAt: number;
}

export class VirtualList<T> {
  readonly root: HTMLElement;
  private spacer: HTMLElement;
  private windowEl: HTMLElement;
  private rowHeight: number;
  private overscan: number;
  private renderRow: (rowEl: HTMLElement, item: T, index: number) => void;
  private fetchPage?: (offset: number, limit: number) => Promise<T[]>;
  private totalCount = 0;
  private cache = new Map<number, T>();
  private loadingOffsets = new Set<number>();
  private failedPages = new Map<number, FailedPageState>();
  private maxHeightPx: number;
  private readonly _pageSize = 100;

  private _activeRows = new Map<number, MountedRow<T>>();
  private _pool: HTMLElement[] = [];
  private _lastStart = -1;
  private _lastEnd = -1;
  private _rafId: number | null = null;
  private _sourceGen = 0;
  private _destroyed = false;
  private _resizeObserver: ResizeObserver | null = null;
  private _focusedIndex: number | null = null;
  private readonly _onScroll: () => void;

  constructor(parent: HTMLElement, opts: VirtualListOptions<T>) {
    this.rowHeight = Math.max(24, opts.rowHeight);
    this.overscan = opts.overscan ?? 5;
    this.maxHeightPx = opts.maxHeightPx ?? 360;
    this.renderRow = opts.renderRow;
    this.fetchPage = opts.fetchPage;

    const doc = parent.ownerDocument;
    this.root = doc.createElement("div");
    this.root.className = "pf-vlist-viewport";
    this.root.style.maxHeight = `${this.maxHeightPx}px`;
    this.root.setAttribute("role", "list");
    this.root.tabIndex = -1;
    if (opts.ariaLabel) {
      this.root.setAttribute("aria-label", opts.ariaLabel);
    }
    this.spacer = doc.createElement("div");
    this.spacer.className = "pf-vlist-spacer";
    this.spacer.setAttribute("role", "presentation");
    this.windowEl = doc.createElement("div");
    this.windowEl.className = "pf-vlist-window";
    this.windowEl.setAttribute("role", "presentation");
    this.spacer.appendChild(this.windowEl);
    this.root.appendChild(this.spacer);
    parent.appendChild(this.root);

    this._onScroll = () => {
      this._schedulePaint(false);
    };
    this.root.addEventListener("scroll", this._onScroll, { passive: true });

    if (typeof ResizeObserver === "function") {
      try {
        this._resizeObserver = new ResizeObserver(() => {
          this._schedulePaint(false);
        });
        this._resizeObserver.observe(this.root);
      } catch {
        this._resizeObserver = null;
      }
    }
  }

  setItems(items: T[]): void {
    this._sourceGen += 1;
    this.cache.clear();
    this.loadingOffsets.clear();
    this.failedPages.clear();
    this._focusedIndex = null;
    this.totalCount = items.length;
    for (let i = 0; i < items.length; i++) {
      this.cache.set(i, items[i]);
    }
    this.spacer.style.height = `${this.totalCount * this.rowHeight}px`;
    this._paint(true);
  }

  setRemoteSource(
    totalCount: number,
    initialOffset: number,
    initialItems: T[],
    fetchPage: (offset: number, limit: number) => Promise<T[]>
  ): void {
    this._sourceGen += 1;
    this.cache.clear();
    this.loadingOffsets.clear();
    this.failedPages.clear();
    this._focusedIndex = null;
    this.totalCount = Math.max(0, totalCount);
    this.fetchPage = fetchPage;
    for (let i = 0; i < initialItems.length; i++) {
      this.cache.set(initialOffset + i, initialItems[i]);
    }
    this.spacer.style.height = `${this.totalCount * this.rowHeight}px`;
    this._paint(true);
  }

  /** Manually clear a failed page's stop-loss state and trigger a fresh fetch. */
  retryPage(pageOffset: number): void {
    if (this._destroyed) return;
    this.failedPages.delete(pageOffset);
    this._paint(true);
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._sourceGen += 1;
    if (this._rafId !== null) {
      const win = this.root.ownerDocument.defaultView;
      if (win && typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(this._rafId);
      } else if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this._rafId);
      }
      this._rafId = null;
    }
    this.root.removeEventListener("scroll", this._onScroll);
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    this._activeRows.clear();
    this._pool.length = 0;
    this.cache.clear();
    this.loadingOffsets.clear();
    this.failedPages.clear();
    this._focusedIndex = null;
    this.windowEl.textContent = "";
  }

  private _schedulePaint(force: boolean): void {
    if (this._destroyed) return;
    if (force) {
      if (this._rafId !== null) {
        const win = this.root.ownerDocument.defaultView;
        if (win && typeof win.cancelAnimationFrame === "function") {
          win.cancelAnimationFrame(this._rafId);
        } else if (typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(this._rafId);
        }
        this._rafId = null;
      }
      this._paint(true);
      return;
    }
    if (this._rafId !== null) return;
    const win = this.root.ownerDocument.defaultView;
    const raf =
      win && typeof win.requestAnimationFrame === "function"
        ? win.requestAnimationFrame.bind(win)
        : typeof requestAnimationFrame === "function"
          ? requestAnimationFrame
          : null;
    if (!raf) {
      this._paint(false);
      return;
    }
    let fired = false;
    const id = raf(() => {
      fired = true;
      this._rafId = null;
      if (!this._destroyed) {
        this._paint(false);
      }
    });
    if (!fired) {
      this._rafId = id;
    }
  }

  private _acquireRow(doc: Document): HTMLElement {
    const recycled = this._pool.pop();
    if (recycled) {
      recycled.className = "pf-vlist-row";
      recycled.style.height = `${this.rowHeight}px`;
      recycled.setAttribute("role", "listitem");
      recycled.removeAttribute("aria-busy");
      recycled.textContent = "";
      return recycled;
    }
    const row = doc.createElement("div");
    row.className = "pf-vlist-row";
    row.setAttribute("role", "listitem");
    row.style.height = `${this.rowHeight}px`;
    return row;
  }

  private _pageOffsetForIndex(idx: number): number {
    return Math.floor(idx / this._pageSize) * this._pageSize;
  }

  private _populateRow(
    row: HTMLElement,
    item: T | undefined,
    idx: number,
    isError: boolean,
    isErrorLeader: boolean
  ): void {
    row.className = "pf-vlist-row";
    row.setAttribute("role", "listitem");
    row.setAttribute("aria-posinset", String(idx + 1));
    row.setAttribute("aria-setsize", String(this.totalCount));
    row.style.height = `${this.rowHeight}px`;
    row.dataset.vlistIndex = String(idx);
    row.textContent = "";
    if (item !== undefined) {
      row.removeAttribute("aria-busy");
      this.renderRow(row, item, idx);
    } else if (isError) {
      row.removeAttribute("aria-busy");
      row.classList.add("is-error");
      const pageOffset = this._pageOffsetForIndex(idx);
      row.dataset.vlistErrorPage = String(pageOffset);
      if (isErrorLeader) {
        const doc = row.ownerDocument || document;
        const isZh = getActiveLang() === "zh";
        const msg = doc.createElement("span");
        msg.className = "pf-vlist-error-msg";
        msg.textContent = isZh
          ? "列表分页加载失败，请重试"
          : "Failed to load list items";
        const retryBtn = doc.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "pf-vlist-retry-btn";
        retryBtn.setAttribute("data-pf-testid", "vlist-retry-btn");
        retryBtn.textContent = isZh ? "重试" : "Retry";
        retryBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.retryPage(pageOffset);
        });
        row.appendChild(msg);
        row.appendChild(retryBtn);
      } else {
        row.classList.add("is-error-continuation");
      }
    } else {
      row.classList.add("is-placeholder");
      row.setAttribute("aria-busy", "true");
      row.textContent = "…";
    }
  }

  private _restoreFocusInRow(rowEl: HTMLElement): void {
    const focusable = rowEl.querySelector<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    const target = focusable ?? (rowEl.tabIndex >= 0 ? rowEl : null);
    if (target && typeof target.focus === "function") {
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
    }
  }

  private _paint(force: boolean): void {
    if (this._destroyed) return;
    const doc = this.windowEl.ownerDocument;
    if (this.totalCount === 0) {
      if (
        this._activeRows.size > 0 ||
        this._lastStart !== 0 ||
        this._lastEnd !== 0
      ) {
        const activeEl = doc.activeElement as HTMLElement | null;
        if (activeEl && this.windowEl.contains(activeEl)) {
          try {
            this.root.focus({ preventScroll: true });
          } catch {
            // ignore
          }
        }
        for (const mounted of this._activeRows.values()) {
          mounted.el.remove();
          this._pool.push(mounted.el);
        }
        this._activeRows.clear();
        this._lastStart = 0;
        this._lastEnd = 0;
        this.windowEl.style.transform = `translateY(${0}px)`;
      }
      return;
    }

    const viewH = this.root.clientHeight || this.maxHeightPx;
    const scrollTop = this.root.scrollTop || 0;
    const firstVisible = Math.floor(scrollTop / this.rowHeight);
    const visibleRows = Math.max(1, Math.ceil(viewH / this.rowHeight));
    const start = Math.max(0, firstVisible - this.overscan);
    const end = Math.min(
      this.totalCount,
      firstVisible + visibleRows + this.overscan
    );

    if (!force && start === this._lastStart && end === this._lastEnd) {
      return;
    }
    this._lastStart = start;
    this._lastEnd = end;
    this.windowEl.style.transform = `translateY(${start * this.rowHeight}px)`;

    // Snapshot keyboard focus before recycling/repopulating DOM nodes
    const activeEl = doc.activeElement as HTMLElement | null;
    const activeInWindow = Boolean(
      activeEl && this.windowEl.contains(activeEl)
    );
    const focusedRowEl = activeInWindow
      ? (activeEl!.closest?.(".pf-vlist-row") as HTMLElement | null)
      : null;
    const activeRowIdx =
      focusedRowEl && focusedRowEl.dataset.vlistIndex !== undefined
        ? Number(focusedRowEl.dataset.vlistIndex)
        : null;
    if (activeRowIdx !== null && Number.isFinite(activeRowIdx)) {
      this._focusedIndex = activeRowIdx;
    }

    // 1. Recycle rows outside the new visible window into the DOM pool (protecting focus)
    for (const [idx, mounted] of [...this._activeRows.entries()]) {
      if (idx < start || idx >= end) {
        if (activeEl && mounted.el.contains(activeEl)) {
          // Shift focus to viewport container rather than dropping to body or hijacking a recycled item
          try {
            this.root.focus({ preventScroll: true });
          } catch {
            // ignore
          }
        }
        mounted.el.remove();
        this._pool.push(mounted.el);
        this._activeRows.delete(idx);
      }
    }

    // Determine first failed index per errored page within [start, end)
    const errorLeaderByPage = new Map<number, number>();
    for (let idx = start; idx < end; idx++) {
      if (this.cache.get(idx) !== undefined) continue;
      const pageOffset = this._pageOffsetForIndex(idx);
      if (
        this.failedPages.has(pageOffset) &&
        !errorLeaderByPage.has(pageOffset)
      ) {
        errorLeaderByPage.set(pageOffset, idx);
      }
    }

    // 2. Reconcile visible range: keep unchanged mounted rows, recycle pooled nodes for entering rows
    let missingStart: number | null = null;
    const orderedEls: HTMLElement[] = [];
    let focusRestoreRow: HTMLElement | null = null;
    for (let idx = start; idx < end; idx++) {
      const item = this.cache.get(idx);
      const isPlaceholder = item === undefined;
      const pageOffset = this._pageOffsetForIndex(idx);
      const isError = isPlaceholder && this.failedPages.has(pageOffset);
      const isErrorLeader =
        isError && errorLeaderByPage.get(pageOffset) === idx;
      if (isPlaceholder && !isError && missingStart === null) {
        missingStart = idx;
      }
      const existing = this._activeRows.get(idx);
      if (existing) {
        const hadFocus = Boolean(
          activeInWindow &&
          activeRowIdx === idx &&
          existing.el.contains(activeEl)
        );
        if (
          force ||
          existing.item !== item ||
          existing.isPlaceholder !== isPlaceholder ||
          existing.isError !== isError ||
          existing.isErrorLeader !== isErrorLeader
        ) {
          this._populateRow(existing.el, item, idx, isError, isErrorLeader);
          existing.item = item;
          existing.isPlaceholder = isPlaceholder;
          existing.isError = isError;
          existing.isErrorLeader = isErrorLeader;
          if (hadFocus) {
            focusRestoreRow = existing.el;
          }
        }
        orderedEls.push(existing.el);
      } else {
        const row = this._acquireRow(doc);
        this._populateRow(row, item, idx, isError, isErrorLeader);
        this._activeRows.set(idx, {
          el: row,
          item,
          isPlaceholder,
          isError,
          isErrorLeader,
        });
        if (this._focusedIndex === idx && doc.activeElement === this.root) {
          focusRestoreRow = row;
        }
        orderedEls.push(row);
      }
    }

    // 3. Synchronize child order in windowEl with minimal DOM mutations
    if (this.windowEl.childElementCount === 0 && orderedEls.length > 0) {
      const frag = doc.createDocumentFragment();
      for (const el of orderedEls) {
        frag.appendChild(el);
      }
      this.windowEl.appendChild(frag);
    } else {
      let cursor = this.windowEl.firstElementChild;
      for (const el of orderedEls) {
        if (el === cursor) {
          cursor = cursor.nextElementSibling;
        } else {
          this.windowEl.insertBefore(el, cursor);
        }
      }
    }

    if (focusRestoreRow && focusRestoreRow.isConnected) {
      this._restoreFocusInRow(focusRestoreRow);
    }

    if (missingStart !== null && this.fetchPage) {
      const pageOffset = this._pageOffsetForIndex(missingStart);
      if (
        !this.loadingOffsets.has(pageOffset) &&
        !this.failedPages.has(pageOffset)
      ) {
        this.loadingOffsets.add(pageOffset);
        const gen = this._sourceGen;
        void this.fetchPage(pageOffset, this._pageSize)
          .then((rows) => {
            if (this._destroyed || gen !== this._sourceGen) return;
            this.failedPages.delete(pageOffset);
            for (let i = 0; i < rows.length; i++) {
              this.cache.set(pageOffset + i, rows[i]);
            }
            this._paint(true);
          })
          .catch((err) => {
            if (this._destroyed || gen !== this._sourceGen) return;
            const prev = this.failedPages.get(pageOffset);
            this.failedPages.set(pageOffset, {
              error: err,
              attempts: (prev?.attempts ?? 0) + 1,
              failedAt: Date.now(),
            });
            this._paint(true);
          })
          .finally(() => {
            if (gen === this._sourceGen) {
              this.loadingOffsets.delete(pageOffset);
            }
          });
      }
    }
  }
}
