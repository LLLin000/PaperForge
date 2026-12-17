/**
 * Zero-dependency fixed-row-height VirtualList (O(1) DOM nodes regardless of total rows).
 * Uses rAF-throttled passive scroll listening, `[start, end]` range diffing,
 * keyed DOM row recycling, and async page-fetch generation guards for 60fps scrolling.
 */

export interface VirtualListOptions<T> {
  rowHeight: number;
  overscan?: number;
  maxHeightPx?: number;
  renderRow: (rowEl: HTMLElement, item: T, index: number) => void;
  fetchPage?: (offset: number, limit: number) => Promise<T[]>;
}

interface MountedRow<T> {
  el: HTMLElement;
  item: T | undefined;
  isPlaceholder: boolean;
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
  private maxHeightPx: number;

  private _activeRows = new Map<number, MountedRow<T>>();
  private _pool: HTMLElement[] = [];
  private _lastStart = -1;
  private _lastEnd = -1;
  private _rafId: number | null = null;
  private _sourceGen = 0;
  private _destroyed = false;
  private _resizeObserver: ResizeObserver | null = null;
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
    this.spacer = doc.createElement("div");
    this.spacer.className = "pf-vlist-spacer";
    this.windowEl = doc.createElement("div");
    this.windowEl.className = "pf-vlist-window";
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
    this.totalCount = Math.max(0, totalCount);
    this.fetchPage = fetchPage;
    for (let i = 0; i < initialItems.length; i++) {
      this.cache.set(initialOffset + i, initialItems[i]);
    }
    this.spacer.style.height = `${this.totalCount * this.rowHeight}px`;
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
      recycled.textContent = "";
      return recycled;
    }
    const row = doc.createElement("div");
    row.className = "pf-vlist-row";
    row.style.height = `${this.rowHeight}px`;
    return row;
  }

  private _populateRow(
    row: HTMLElement,
    item: T | undefined,
    idx: number
  ): void {
    row.className = "pf-vlist-row";
    row.style.height = `${this.rowHeight}px`;
    row.dataset.vlistIndex = String(idx);
    row.textContent = "";
    if (item !== undefined) {
      this.renderRow(row, item, idx);
    } else {
      row.classList.add("is-placeholder");
      row.textContent = "…";
    }
  }

  private _paint(force: boolean): void {
    if (this._destroyed) return;
    const doc = this.windowEl.ownerDocument;
    if (this.totalCount === 0) {
      if (this._activeRows.size > 0 || this._lastStart !== 0 || this._lastEnd !== 0) {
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

    // 1. Recycle rows outside the new visible window into the DOM pool
    for (const [idx, mounted] of [...this._activeRows.entries()]) {
      if (idx < start || idx >= end) {
        mounted.el.remove();
        this._pool.push(mounted.el);
        this._activeRows.delete(idx);
      }
    }

    // 2. Reconcile visible range: keep unchanged mounted rows, recycle pooled nodes for entering rows
    let missingStart: number | null = null;
    const orderedEls: HTMLElement[] = [];
    for (let idx = start; idx < end; idx++) {
      const item = this.cache.get(idx);
      const isPlaceholder = item === undefined;
      if (isPlaceholder && missingStart === null) {
        missingStart = idx;
      }
      const existing = this._activeRows.get(idx);
      if (existing) {
        if (
          force ||
          existing.item !== item ||
          existing.isPlaceholder !== isPlaceholder
        ) {
          this._populateRow(existing.el, item, idx);
          existing.item = item;
          existing.isPlaceholder = isPlaceholder;
        }
        orderedEls.push(existing.el);
      } else {
        const row = this._acquireRow(doc);
        this._populateRow(row, item, idx);
        this._activeRows.set(idx, { el: row, item, isPlaceholder });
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

    if (missingStart !== null && this.fetchPage) {
      const pageSize = 100;
      const pageOffset = Math.floor(missingStart / pageSize) * pageSize;
      if (!this.loadingOffsets.has(pageOffset)) {
        this.loadingOffsets.add(pageOffset);
        const gen = this._sourceGen;
        void this.fetchPage(pageOffset, pageSize)
          .then((rows) => {
            if (this._destroyed || gen !== this._sourceGen) return;
            for (let i = 0; i < rows.length; i++) {
              this.cache.set(pageOffset + i, rows[i]);
            }
            this._paint(true);
          })
          .catch(() => undefined)
          .finally(() => {
            if (gen === this._sourceGen) {
              this.loadingOffsets.delete(pageOffset);
            }
          });
      }
    }
  }
}
