/**
 * Single reactive VaultStateStore for PaperForge Obsidian plugin.
 *
 * Receives `vault.delta`, `storage.updated`, `activity.progress`,
 * `activity.settled`, and `storage.op.progress` push events from the Rust
 * daemon and exposes a single subscribed state projection for Storage Explorer,
 * Settings, Status Bar, and Activity Popover.
 *
 * Guarantees:
 * - Zero duplicate terminal Notices: `settledIds` deduplicates by
 *   `(activity_id | job_id)` so a completed op fires at most ONE Notice.
 * - `activeStorageOp` only tracks in-flight (`running` / `cancelling`) ops.
 */

export interface SettledActivitySummary {
  id: string;
  op: string;
  status: string;
  movedCount: number;
  failedCount: number;
  diskFreedBytes: number;
  errors: string[];
}

export type VaultStoreListener = () => void;
export type SettledNoticeHandler = (summary: SettledActivitySummary) => void;

export class VaultStateStore {
  private _snapshot: Record<string, unknown> | null = null;
  private _revision = 0;
  private _activeStorageOp: Record<string, unknown> | null = null;
  private _activeActivities = new Map<string, Record<string, unknown>>();
  private _settledIds = new Set<string>();
  private _listeners = new Set<VaultStoreListener>();
  private _settledHandlers = new Set<SettledNoticeHandler>();

  get snapshot(): Record<string, unknown> | null {
    return this._snapshot;
  }

  get revision(): number {
    return this._revision;
  }

  get activeStorageOp(): Record<string, unknown> | null {
    return this._activeStorageOp;
  }

  get activeActivitiesList(): Record<string, unknown>[] {
    return Array.from(this._activeActivities.values());
  }

  hasActiveKind(...kinds: string[]): boolean {
    if (kinds.length === 0) return this._activeActivities.size > 0;
    const wanted = new Set(kinds);
    for (const act of this._activeActivities.values()) {
      const k = String(act.kind ?? "");
      const st = String(act.status ?? "");
      if (
        wanted.has(k) &&
        (st === "running" || st === "queued" || st === "cancelling")
      ) {
        return true;
      }
    }
    return false;
  }

  getActiveByKind(kind: string): Record<string, unknown> | null {
    for (const act of this._activeActivities.values()) {
      const k = String(act.kind ?? "");
      const st = String(act.status ?? "");
      if (
        k === kind &&
        (st === "running" || st === "queued" || st === "cancelling")
      ) {
        return act;
      }
    }
    return null;
  }

  subscribe(fn: VaultStoreListener): () => void {
    this._listeners.add(fn);
    return () => {
      this._listeners.delete(fn);
    };
  }

  onSettled(fn: SettledNoticeHandler): () => void {
    this._settledHandlers.add(fn);
    return () => {
      this._settledHandlers.delete(fn);
    };
  }

  private _emit(): void {
    for (const fn of this._listeners) {
      try {
        fn();
      } catch {
        // isolate subscriber errors
      }
    }
  }

  applySnapshot(rep: Record<string, unknown>): void {
    const rev = Number(rep.revision ?? 0);
    if (rev > 0 && this._revision > 0 && rev < this._revision) {
      return;
    }
    this._snapshot = rep;
    if (rev > 0) this._revision = rev;

    const op = rep.active_op;
    if (op && typeof op === "object") {
      const rec = op as Record<string, unknown>;
      const st = String(rec.status ?? "");
      if (st === "running" || st === "cancelling") {
        this._activeStorageOp = rec;
        const id = String(rec.activity_id ?? rec.job_id ?? "");
        if (id) this._activeActivities.set(id, rec);
      } else {
        this._activeStorageOp = null;
      }
    } else {
      this._activeStorageOp = null;
    }
    this._emit();
  }

  applyProgress(prog: Record<string, unknown>): void {
    const st = String(prog.status ?? "");
    const id = String(prog.activity_id ?? prog.job_id ?? "");
    if (st === "running" || st === "cancelling") {
      if (id) {
        this._activeActivities.set(id, prog);
      }
      if (String(prog.kind ?? "storage") === "storage") {
        this._activeStorageOp = prog;
      }
      this._emit();
      return;
    }
    if (st === "succeeded" || st === "failed" || st === "cancelled") {
      this.applySettled(prog);
    }
  }

  /** Mirror daemon `task.updated` (Python worker jobs) without firing storage settled notices. */
  applyTaskUpdated(job: Record<string, unknown>): void {
    const id = String(job.job_id ?? job.activity_id ?? "");
    if (!id) return;
    const st = String(job.status ?? "").toLowerCase();
    if (st === "running" || st === "queued" || st === "cancelling") {
      this._activeActivities.set(id, job);
      this._emit();
      return;
    }
    if (st === "succeeded" || st === "failed" || st === "cancelled") {
      this._activeActivities.delete(id);
      this._emit();
    }
  }

  applySettled(prog: Record<string, unknown>): void {
    const st = String(prog.status ?? "");
    const rawId = String(prog.activity_id ?? prog.job_id ?? "");
    const opName = String(prog.op ?? "");
    const seq = Number(prog.seq ?? 0);
    const dedupKey = rawId || `${opName}:${seq}`;
    if (!dedupKey) return;

    if (rawId) {
      this._activeActivities.delete(rawId);
    }
    if (
      this._activeStorageOp &&
      (!rawId ||
        String(
          this._activeStorageOp.activity_id ??
            this._activeStorageOp.job_id ??
            ""
        ) === rawId)
    ) {
      this._activeStorageOp = null;
    }

    if (this._settledIds.has(dedupKey)) {
      this._emit();
      return;
    }
    this._settledIds.add(dedupKey);
    if (this._settledIds.size > 200) {
      const first = this._settledIds.values().next().value;
      if (first) this._settledIds.delete(first);
    }

    const summary: SettledActivitySummary = {
      id: dedupKey,
      op: opName,
      status: st,
      movedCount: Number(prog.moved_count ?? 0),
      failedCount: Number(prog.failed_count ?? 0),
      diskFreedBytes: Number(prog.disk_freed_bytes ?? 0),
      errors: Array.isArray(prog.errors) ? (prog.errors as string[]) : [],
    };
    for (const h of this._settledHandlers) {
      try {
        h(summary);
      } catch {
        // isolate subscriber errors
      }
    }
    this._emit();
  }

  reset(): void {
    this._snapshot = null;
    this._revision = 0;
    this._activeStorageOp = null;
    this._activeActivities.clear();
    this._settledIds.clear();
    this._listeners.clear();
    this._settledHandlers.clear();
  }
}
