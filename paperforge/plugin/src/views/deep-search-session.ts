import type {
  EvidenceFilterKind,
  NormalizedEvidenceHit,
} from "./evidence-list";

export type SearchWorkflowMode = "papers" | "evidence";
export type WorkspaceInspectorTab = "detail" | "compare" | "related";

export interface DeepSearchSessionState {
  query: string;
  requestInput: string;
  mode: SearchWorkflowMode;
  pinnedDeep: boolean;
  filter: EvidenceFilterKind;
  scopePaperOnly: boolean;
  results: unknown[] | null;
  hasMore: boolean;
  scrollTop: number;
  selectedUnitId: string | null;
  activeTab: WorkspaceInspectorTab;
}

export class DeepSearchSessionStore {
  state: DeepSearchSessionState = {
    query: "",
    requestInput: "",
    mode: "papers",
    pinnedDeep: false,
    filter: "all",
    scopePaperOnly: false,
    results: null,
    hasMore: false,
    scrollTop: 0,
    selectedUnitId: null,
    activeTab: "detail",
  };

  collected: Map<string, NormalizedEvidenceHit> = new Map();
  private _listeners = new Set<() => void>();

  onChange(fn: () => void): () => void {
    this._listeners.add(fn);
    return () => {
      this._listeners.delete(fn);
    };
  }

  notify(): void {
    for (const fn of this._listeners) {
      try {
        fn();
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  toggleCollect(hit: NormalizedEvidenceHit): boolean {
    const key =
      hit.unitId ||
      `${hit.paperKey}:${hit.page ?? 0}:${hit.excerpt.slice(0, 32)}`;
    if (this.collected.has(key)) {
      this.collected.delete(key);
      this.notify();
      return false;
    }
    this.collected.set(key, hit);
    this.notify();
    return true;
  }

  removeCollected(unitId: string): void {
    if (this.collected.delete(unitId)) {
      this.notify();
    }
  }

  clearCollected(): void {
    if (this.collected.size > 0) {
      this.collected.clear();
      this.notify();
    }
  }

  getCollectedList(): NormalizedEvidenceHit[] {
    return Array.from(this.collected.values());
  }

  getCollectedIds(): Set<string> {
    return new Set(this.collected.keys());
  }
}
