/**
 * Zero-dependency fixed-row-height VirtualList (O(1) DOM nodes regardless of total rows).
 * Supports both preloaded arrays and windowed async page fetching.
 */

export interface VirtualListOptions<T> {
  rowHeight: number;
  overscan?: number;
  maxHeightPx?: number;
  renderRow: (rowEl: HTMLElement, item: T, index: number) => void;
  fetchPage?: (offset: number, limit: number) => Promise<T[]>;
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

    this.root.addEventListener("scroll", () => {
      this._paint();
    });
  }

  setItems(items: T[]): void {
    this.cache.clear();
    this.loadingOffsets.clear();
    this.totalCount = items.length;
    for (let i = 0; i < items.length; i++) {
      this.cache.set(i, items[i]);
    }
    this.spacer.style.height = `${this.totalCount * this.rowHeight}px`;
    this._paint();
  }

  setRemoteSource(
    totalCount: number,
    initialOffset: number,
    initialItems: T[],
    fetchPage: (offset: number, limit: number) => Promise<T[]>
  ): void {
    this.cache.clear();
    this.loadingOffsets.clear();
    this.totalCount = Math.max(0, totalCount);
    this.fetchPage = fetchPage;
    for (let i = 0; i < initialItems.length; i++) {
      this.cache.set(initialOffset + i, initialItems[i]);
    }
    this.spacer.style.height = `${this.totalCount * this.rowHeight}px`;
    this._paint();
  }

  private _paint(): void {
    const doc = this.windowEl.ownerDocument;
    this.windowEl.textContent = "";
    if (this.totalCount === 0) {
      this.windowEl.style.transform = `translateY(${0}px)`;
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

    this.windowEl.style.transform = `translateY(${start * this.rowHeight}px)`;

    let missingStart: number | null = null;
    for (let idx = start; idx < end; idx++) {
      const row = doc.createElement("div");
      row.className = "pf-vlist-row";
      row.style.height = `${this.rowHeight}px`;
      this.windowEl.appendChild(row);
      const item = this.cache.get(idx);
      if (item !== undefined) {
        this.renderRow(row, item, idx);
      } else {
        row.classList.add("is-placeholder");
        row.textContent = "…";
        if (missingStart === null) missingStart = idx;
      }
    }

    if (missingStart !== null && this.fetchPage) {
      const pageSize = 100;
      const pageOffset = Math.floor(missingStart / pageSize) * pageSize;
      if (!this.loadingOffsets.has(pageOffset)) {
        this.loadingOffsets.add(pageOffset);
        void this.fetchPage(pageOffset, pageSize)
          .then((rows) => {
            for (let i = 0; i < rows.length; i++) {
              this.cache.set(pageOffset + i, rows[i]);
            }
            this._paint();
          })
          .catch(() => undefined)
          .finally(() => {
            this.loadingOffsets.delete(pageOffset);
          });
      }
    }
  }
}
