/**
 * Lightweight localStorage-backed UI continuity store for Literature Base Hub.
 * Preserves scroll position, expanded folder trees, and last view/sort across
 * tab switches and Obsidian restarts without touching vault files.
 */

export interface BaseViewState {
  scrollTop: number;
  expandedProjectIds: string[];
  expandedZoteroPaths: string[];
  activeView?: string;
  sortField?: string;
  sortDir?: "asc" | "desc";
  updatedAt: number;
}

const STORAGE_KEY = "paperforge.base-view-state.v1";
const MAX_VAULTS = 12;

function readAll(): Record<string, BaseViewState> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, BaseViewState>;
  } catch {
    return {};
  }
}

function writeAll(map: Record<string, BaseViewState>): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or restricted-context failures.
  }
}

export function loadBaseViewState(vaultId: string): BaseViewState | null {
  const key = String(vaultId || "").trim() || "default";
  const all = readAll();
  const entry = all[key];
  if (!entry || typeof entry !== "object") return null;
  return {
    scrollTop:
      typeof entry.scrollTop === "number" && Number.isFinite(entry.scrollTop)
        ? Math.max(0, entry.scrollTop)
        : 0,
    expandedProjectIds: Array.isArray(entry.expandedProjectIds)
      ? entry.expandedProjectIds.filter((s) => typeof s === "string")
      : [],
    expandedZoteroPaths: Array.isArray(entry.expandedZoteroPaths)
      ? entry.expandedZoteroPaths.filter((s) => typeof s === "string")
      : [],
    activeView:
      typeof entry.activeView === "string" ? entry.activeView : undefined,
    sortField:
      typeof entry.sortField === "string" ? entry.sortField : undefined,
    sortDir:
      entry.sortDir === "asc" || entry.sortDir === "desc"
        ? entry.sortDir
        : undefined,
    updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
  };
}

export function saveBaseViewState(
  vaultId: string,
  patch: Partial<BaseViewState>
): void {
  const key = String(vaultId || "").trim() || "default";
  const all = readAll();
  const prev = all[key] ?? {
    scrollTop: 0,
    expandedProjectIds: [],
    expandedZoteroPaths: [],
    updatedAt: 0,
  };
  all[key] = {
    scrollTop:
      typeof patch.scrollTop === "number" && Number.isFinite(patch.scrollTop)
        ? Math.max(0, patch.scrollTop)
        : prev.scrollTop,
    expandedProjectIds: Array.isArray(patch.expandedProjectIds)
      ? patch.expandedProjectIds
      : prev.expandedProjectIds,
    expandedZoteroPaths: Array.isArray(patch.expandedZoteroPaths)
      ? patch.expandedZoteroPaths
      : prev.expandedZoteroPaths,
    activeView:
      patch.activeView !== undefined ? patch.activeView : prev.activeView,
    sortField: patch.sortField !== undefined ? patch.sortField : prev.sortField,
    sortDir: patch.sortDir !== undefined ? patch.sortDir : prev.sortDir,
    updatedAt: Date.now(),
  };

  const keys = Object.keys(all);
  if (keys.length > MAX_VAULTS) {
    keys.sort((a, b) => (all[a]?.updatedAt || 0) - (all[b]?.updatedAt || 0));
    const drop = keys.length - MAX_VAULTS;
    for (let i = 0; i < drop; i++) {
      delete all[keys[i]];
    }
  }
  writeAll(all);
}

export function clearBaseViewState(vaultId?: string): void {
  if (!vaultId) {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // ignore
    }
    return;
  }
  const key = String(vaultId).trim() || "default";
  const all = readAll();
  if (key in all) {
    delete all[key];
    writeAll(all);
  }
}
