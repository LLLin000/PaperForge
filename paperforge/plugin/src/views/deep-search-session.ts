import {
  buildMatchedExcerptWindow,
  type EvidenceFilterKind,
  type NormalizedEvidenceHit,
} from "./evidence-list";

export type SearchWorkflowMode = "papers" | "evidence";

/**
 * In-memory plugin-runtime search session state shared across Companion
 * remounts while Obsidian is running (not persisted across app restarts).
 */
export interface DeepSearchSessionState {
  query: string;
  requestInput: string;
  mode: SearchWorkflowMode;
  pinnedDeep: boolean;
  filter: EvidenceFilterKind;
  scopePaperOnly: boolean;
  scopePaperKey: string | null;
  results: unknown[] | null;
  hasMore: boolean;
  scrollTop: number;
  compareExpanded: boolean;
}

export class DeepSearchSessionStore {
  state: DeepSearchSessionState = {
    query: "",
    requestInput: "",
    mode: "papers",
    pinnedDeep: false,
    filter: "all",
    scopePaperOnly: false,
    scopePaperKey: null,
    results: null,
    hasMore: false,
    scrollTop: 0,
    compareExpanded: false,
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

  toggleCollect(hit: NormalizedEvidenceHit, query = ""): boolean {
    const key =
      hit.unitId ||
      `${hit.paperKey}:${hit.page ?? 0}:${hit.excerpt.slice(0, 32)}`;
    if (this.collected.has(key)) {
      this.collected.delete(key);
      if (this.collected.size === 0) this.state.compareExpanded = false;
      this.notify();
      return false;
    }
    const cleanQuery = query.trim();
    const matchedSnippet = cleanQuery
      ? buildMatchedExcerptWindow(hit.excerpt, cleanQuery, 240).snippet
      : hit.matchedSnippet;
    this.collected.set(key, {
      ...hit,
      ...(matchedSnippet ? { matchedSnippet } : {}),
      ...(cleanQuery ? { matchedQuery: cleanQuery } : {}),
    });
    this.notify();
    return true;
  }

  removeCollected(unitId: string): void {
    if (this.collected.delete(unitId)) {
      if (this.collected.size === 0) this.state.compareExpanded = false;
      this.notify();
    }
  }

  clearCollected(): void {
    if (this.collected.size > 0 || this.state.compareExpanded) {
      this.collected.clear();
      this.state.compareExpanded = false;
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
