/**
 * Local, resilient LRU store for per-paper PDF reading progress.
 * Enables true "resume where you left off" across reopens without touching
 * user notes or PDF bytes.
 */

export type ReadingSurfaceMode =
  | "original"
  | "translated"
  | "side_by_side"
  | "reconstruct";

export interface ReadingProgressEntry {
  key: string;
  page: number;
  totalPages: number;
  scrollRatio: number;
  scale?: number;
  surfaceMode?: ReadingSurfaceMode;
  updatedAt: number;
}

const STORAGE_KEY = "paperforge.reading-progress.v1";
const MAX_ENTRIES = 500;

function readRawMap(): Record<string, ReadingProgressEntry> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, ReadingProgressEntry>;
  } catch {
    return {};
  }
}

function writeRawMap(map: Record<string, ReadingProgressEntry>): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or restricted-context failures.
  }
}

export function getAllReadingProgress(): Record<string, ReadingProgressEntry> {
  return readRawMap();
}

export function getReadingProgress(key: string): ReadingProgressEntry | null {
  const norm = String(key || "").trim();
  if (!norm) return null;
  const map = readRawMap();
  const entry = map[norm];
  if (
    !entry ||
    typeof entry.page !== "number" ||
    !Number.isFinite(entry.page)
  ) {
    return null;
  }
  return entry;
}

export function saveReadingProgress(entry: ReadingProgressEntry): void {
  const norm = String(entry.key || "").trim();
  if (!norm) return;
  const page = Math.max(1, Math.floor(Number(entry.page) || 1));
  const totalPages = Math.max(
    page,
    Math.floor(Number(entry.totalPages) || page)
  );
  const ratio = Number.isFinite(entry.scrollRatio)
    ? Math.max(0, Math.min(1, entry.scrollRatio))
    : totalPages > 1
      ? Math.max(0, Math.min(1, (page - 1) / (totalPages - 1)))
      : 0;
  const map = readRawMap();
  map[norm] = {
    key: norm,
    page,
    totalPages,
    scrollRatio: ratio,
    scale:
      typeof entry.scale === "number" && Number.isFinite(entry.scale)
        ? entry.scale
        : undefined,
    surfaceMode: entry.surfaceMode,
    updatedAt:
      typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
        ? entry.updatedAt
        : Date.now(),
  };

  const keys = Object.keys(map);
  if (keys.length > MAX_ENTRIES) {
    keys.sort((a, b) => (map[a]?.updatedAt || 0) - (map[b]?.updatedAt || 0));
    const drop = keys.length - MAX_ENTRIES;
    for (let i = 0; i < drop; i++) {
      delete map[keys[i]];
    }
  }
  writeRawMap(map);
}

export function clearReadingProgress(key?: string): void {
  if (!key) {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // ignore
    }
    return;
  }
  const norm = String(key).trim();
  if (!norm) return;
  const map = readRawMap();
  if (norm in map) {
    delete map[norm];
    writeRawMap(map);
  }
}

export function formatReadingProgressLabel(
  entry: ReadingProgressEntry | null,
  isZh: boolean
): string {
  if (!entry || entry.page < 1) return "";
  const total = Math.max(entry.page, entry.totalPages || entry.page);
  const pct =
    total > 1
      ? Math.round(Math.max(0, Math.min(1, entry.page / total)) * 100)
      : 100;
  if (entry.page === 1 && total <= 1) return "";
  return isZh
    ? `第 ${entry.page}/${total} 页 · ${pct}%`
    : `p. ${entry.page}/${total} · ${pct}%`;
}
