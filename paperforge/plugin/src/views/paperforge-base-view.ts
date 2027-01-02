import * as obsidian from "obsidian";
import { VIEW_TYPE_PF_BASE_TABLE, isPaperMissingPdf } from "../constants";
import { getActiveLang, t } from "../i18n";
import type { ActionScope } from "../client/action-contract";
import type {
  BasePaperRowDto,
  BaseTableSnapshotDto,
  OrgFolderDto,
  OrgTreeDto,
  PaperForgeClient,
  PaperMemoryCardDto,
} from "../client/paperforge-client";
import {
  FilterBarState,
  renderFilterBar,
  type FilterField,
} from "../uikit/filter-bar";
import { LAYER_PRIORITY, type LayerStack } from "../uikit/layer-stack";
import { trapModalFocus } from "../uikit/focus-trap";
import { renderInlineBanner } from "../uikit/primitives";
import { SidePeekController } from "../uikit/side-peek";
import type { ToastQueue } from "../uikit/toast";
import { formatHumanError } from "../services/feedback";
import { pfNotify } from "../services/notify";
import {
  formatReadingProgressLabel,
  getReadingProgress,
} from "../services/reading-progress";
import {
  loadBaseViewState,
  saveBaseViewState,
  type BaseViewState,
} from "../services/base-view-state";
import {
  appendPfIcon,
  createPfIconBtn,
  setPfIcon,
  type PfIconName,
} from "./icons";
import {
  bindObsidianHoverPreview,
  formatCanonicalIndexStatusLabel,
  isCanonicalFetchLoginWall,
  isCanonicalFetchSuccess,
  openUnifiedPaperContextMenu,
  openVaultFileSafely,
  type CanonicalIndexStatus,
} from "./paper-interactions";

function normalizeToCanonicalStatus(status: string): CanonicalIndexStatus {
  switch (status) {
    case "indexed":
    case "done":
      return "indexed";
    case "indexed_text_only":
    case "ocr_only":
      return "indexed_text_only";
    case "indexing":
    case "processing":
    case "queued":
      return "indexing";
    case "needs_repair":
    case "failed":
    case "error":
    case "done_incomplete":
      return "needs_repair";
    case "no_pdf":
    case "nopdf":
      return "no_pdf";
    case "pdf_only":
    case "pending":
    default:
      return "pdf_only";
  }
}

function formatBaseCanonicalStatusLabel(
  status: string,
  lang: "zh" | "en"
): string {
  return formatCanonicalIndexStatusLabel(
    normalizeToCanonicalStatus(status),
    lang
  );
}

function checkCanonicalFetchSuccess(res: unknown): boolean {
  return isCanonicalFetchSuccess(
    res as Record<string, unknown> | null | undefined
  );
}

function checkCanonicalFetchLoginWall(res: unknown): boolean {
  return isCanonicalFetchLoginWall(
    res as Record<string, unknown> | null | undefined
  );
}

function sameStringArray(a?: string[], b?: string[]): boolean {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export interface BaseFilterState {
  query?: string;
  domain?: string;
  collection?: string;
  status?: string;
  minIf?: number;
  year?: string;
  quartile?: string;
  casZone?: string;
  hasPdfOnly?: boolean;
  hasAnnotations?: boolean;
  orgFolderId?: string;
  smartView?: "all" | "inbox" | "uncategorized" | "missing_pdf";
}

export interface PaperForgeBasesHost {
  app: obsidian.App;
  layerStack?: LayerStack;
  toastQueue?: ToastQueue;
  lastBaseSnapshotError?: string | null;
  getClient(): PaperForgeClient;
  getBaseSnapshotCache(): BaseTableSnapshotDto | null;
  getBaseFilters?(viewKey: string): BaseFilterState;
  setBaseFilters?(viewKey: string, next: BaseFilterState): void;
  refreshBaseSnapshot(
    changedKeys?: string[]
  ): Promise<BaseTableSnapshotDto | null>;
  isOcrRunningForKey(key: string): boolean;
  openPaperPdf(
    paperKey: string,
    opts?: { page?: number; annId?: string; pdfPath?: string }
  ): Promise<void>;
  openPaperSplitReading?: (
    paperKey: string,
    notePath?: string
  ) => Promise<void>;
  requestOcrRun(
    scopeOrSkipConfirm?: (ActionScope & { force?: boolean }) | boolean
  ): Promise<void>;
  requestIndexRun?(scope?: ActionScope & { force?: boolean }): Promise<void>;
  triggerManualSync(): void;
  openOcrDiagnostic(paperKey?: string): void;
  updateNoteProperty?: (
    file: obsidian.TFile,
    propName: string,
    value: string
  ) => Promise<void>;
  setActiveOrgFolderId?: (folderId: string | null) => void;
  addZoteroCollectionToSyncScope?: (colName: string) => Promise<void> | void;
  setLocalFetchTask?: (
    task: {
      current: number;
      total: number;
      phase?: string;
      key?: string;
    } | null
  ) => void;
  beginFetchBatch?: (
    items: Array<{
      id: string;
      query: string;
      title: string;
      doi?: string;
      targetZoteroKey?: string;
    }>,
    opts?: { openDetails?: boolean; label?: string }
  ) => void;
  updateFetchBatchItem?: (
    id: string,
    patch: {
      stage?:
        | "searching"
        | "downloading"
        | "unlocking"
        | "done"
        | "needs_login"
        | "failed";
      source?: string;
      statusText?: string;
      stepLabel?: string;
      nextActionHint?: string;
      error?: string;
      manualUrl?: string;
      localPdfPath?: string;
      resolvedKey?: string;
    }
  ) => void;
  finishFetchBatch?: (summary: {
    total: number;
    ok: number;
    needsLogin: number;
    failed: number;
    onUnlockChrome?: () => void;
    onRetryFailed?: () => void;
  }) => void;
  _ocrProgress?: { current: number; total: number; key: string };
}

class FallbackBaseComponent {
  load(): void {}
  unload(): void {}
}

// Runtime-safe base class: Obsidian 1.10+ provides BasesView; Vitest mocks may omit it.
function resolveRuntimeBasesView(): new (
  ...args: unknown[]
) => obsidian.Component {
  const mod = obsidian as Record<string, unknown>;
  try {
    if (typeof mod.BasesView === "function") {
      return mod.BasesView as new (...args: unknown[]) => obsidian.Component;
    }
  } catch {
    // Minimal Vitest mock
  }
  try {
    if (typeof mod.Component === "function") {
      return mod.Component as new (...args: unknown[]) => obsidian.Component;
    }
  } catch {
    // Minimal Vitest mock
  }
  return FallbackBaseComponent as unknown as new (
    ...args: unknown[]
  ) => obsidian.Component;
}

const RuntimeBasesView = resolveRuntimeBasesView();

/** AsterLab 8-color accessible scientific categorical palette for domain / group indicators. */
const CATEGORICAL_COLORS = [
  "#3b6fd8",
  "#2f7a4f",
  "#c47f17",
  "#7a49c4",
  "#c94a5a",
  "#1b8a88",
  "#5d6bb8",
  "#9e6235",
];

function categoricalColor(label: string): string {
  if (!label) return CATEGORICAL_COLORS[0];
  let idx = 0;
  for (let i = 0; i < label.length; i += 1) {
    idx = (idx * 31 + label.charCodeAt(i)) % CATEGORICAL_COLORS.length;
  }
  return CATEGORICAL_COLORS[Math.abs(idx)];
}

function mkEl<K extends keyof HTMLElementTagNameMap>(
  parent: Node,
  tag: K,
  opts?: { cls?: string; text?: string; attr?: Record<string, string> }
): HTMLElementTagNameMap[K] {
  const doc = parent.ownerDocument || document;
  const el = doc.createElement(tag);
  if (opts?.cls) {
    for (const c of opts.cls.split(/\s+/).filter(Boolean)) {
      el.classList.add(c);
    }
  }
  if (opts?.text !== undefined) {
    el.textContent = opts.text;
  }
  if (opts?.attr) {
    for (const [k, v] of Object.entries(opts.attr)) {
      el.setAttribute(k, v);
    }
  }
  parent.appendChild(el);
  return el;
}

function readValueString(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object" && "data" in (val as Record<string, unknown>)) {
    const d = (val as { data?: unknown }).data;
    if (d === null || d === undefined) return "";
    if (Array.isArray(d)) return d.map(String).join(", ");
    return String(d).trim();
  }
  const s = String(val).trim();
  return s === "null" || s === "undefined" || s === "[object Object]" ? "" : s;
}

const SEARCH_HAY_CACHE = new WeakMap<BasePaperRowDto, string>();

function getSearchHaystack(row: BasePaperRowDto): string {
  let hay = SEARCH_HAY_CACHE.get(row);
  if (hay === undefined) {
    hay =
      `${row.title} ${row.first_author} ${row.journal} ${row.domain} ${row.zotero_key}`.toLowerCase();
    SEARCH_HAY_CACHE.set(row, hay);
  }
  return hay;
}

function resolveModEvent(
  evt?: MouseEvent | KeyboardEvent
): obsidian.PaneType | boolean {
  if (!evt) return false;
  try {
    const km = (obsidian as Record<string, unknown>).Keymap as
      | {
          isModEvent?: (
            e: MouseEvent | KeyboardEvent
          ) => obsidian.PaneType | boolean;
        }
      | undefined;
    if (typeof km?.isModEvent === "function") {
      return km.isModEvent(evt);
    }
  } catch {
    // Minimal Vitest mock proxy may throw when Keymap is omitted
  }
  if (evt.ctrlKey || evt.metaKey) return "tab";
  return false;
}

/** O(1) main_note_path index cached per snapshot object (eliminates O(N²) render scan). */
const PATH_INDEX_CACHE = new WeakMap<
  BaseTableSnapshotDto,
  Map<string, BasePaperRowDto>
>();

function getPathIndex(
  snapshot: BaseTableSnapshotDto | null
): Map<string, BasePaperRowDto> {
  if (!snapshot || !snapshot.rows) return new Map();
  let idx = PATH_INDEX_CACHE.get(snapshot);
  if (idx) return idx;
  idx = new Map();
  for (const row of Object.values(snapshot.rows)) {
    if (row.main_note_path) {
      idx.set(row.main_note_path.replace(/\\/g, "/"), row);
    }
  }
  PATH_INDEX_CACHE.set(snapshot, idx);
  return idx;
}

function resolveRowForEntry(
  entry: obsidian.BasesEntry,
  rowsByKey: Record<string, BasePaperRowDto>,
  pathIndex: Map<string, BasePaperRowDto>
): BasePaperRowDto | null {
  const entryPath = (entry.file?.path || "").replace(/\\/g, "/");
  let liveDomain = "";
  try {
    liveDomain = readValueString(
      entry.getValue?.("note.domain" as obsidian.BasesPropertyId)
    ).trim();
  } catch {
    // Ignore malformed domain values on individual notes
  }
  const withLivePath = (row: BasePaperRowDto): BasePaperRowDto => {
    const needsPath =
      Boolean(entryPath) &&
      (row.main_note_path || "").replace(/\\/g, "/") !== entryPath;
    const rowDomain = (row.domain || "").trim();
    const needsDomain =
      Boolean(liveDomain) &&
      (!rowDomain ||
        (rowDomain.toLowerCase() === "literature" &&
          liveDomain.toLowerCase() !== "literature"));
    if (!needsPath && !needsDomain) return row;
    return {
      ...row,
      ...(needsPath ? { main_note_path: entryPath } : {}),
      ...(needsDomain ? { domain: liveDomain } : {}),
    };
  };
  try {
    const val = entry.getValue?.("note.zotero_key" as obsidian.BasesPropertyId);
    const cleaned = readValueString(val).replace(/^["']|["']$/g, "");
    if (cleaned && rowsByKey[cleaned]) {
      return withLivePath(rowsByKey[cleaned]);
    }
  } catch {
    // Ignore malformed formula/property values on individual notes
  }
  if (entryPath) {
    const byPath = pathIndex.get(entryPath);
    if (byPath) return withLivePath(byPath);
  }
  const baseName = entry.file?.basename || "";
  if (baseName) {
    if (rowsByKey[baseName]) return withLivePath(rowsByKey[baseName]);
    const prefix = baseName.split(/\s+-\s+/)[0]?.trim();
    if (prefix && rowsByKey[prefix]) return withLivePath(rowsByKey[prefix]);
  }
  return null;
}

const SIDECAR_NOTE_BASENAMES = new Set([
  "annotations",
  "reading-log",
  "reading_log",
  "ocr",
  "manifest",
  "memory",
  "index",
]);

function getEntryExt(entry: obsidian.BasesEntry): string {
  const f = entry.file as unknown as {
    extension?: string;
    path?: string;
    name?: string;
  };
  if (typeof f?.extension === "string" && f.extension.trim()) {
    return f.extension.trim().toLowerCase();
  }
  const ref = String(f?.path || f?.name || "");
  const dot = ref.lastIndexOf(".");
  if (dot <= ref.lastIndexOf("/")) return "";
  return ref
    .slice(dot + 1)
    .trim()
    .toLowerCase();
}

function isAllowedBaseEntry(
  entry: obsidian.BasesEntry,
  matchedFromSnapshot: boolean
): boolean {
  const ext = getEntryExt(entry);
  if (ext && ext !== "md") return false;
  if (matchedFromSnapshot) return true;
  if (ext !== "md") return false;
  const readKey = (prop: string): string => {
    try {
      return readValueString(entry.getValue?.(prop as obsidian.BasesPropertyId))
        .replace(/^["']|["']$/g, "")
        .trim();
    } catch {
      return "";
    }
  };
  const hasPaperKey = Boolean(
    readKey("note.zotero_key") ||
    readKey("note.paperforge_key") ||
    readKey("note.citekey")
  );
  if (hasPaperKey) return true;
  const baseName = String(entry.file?.basename || "")
    .trim()
    .toLowerCase();
  if (SIDECAR_NOTE_BASENAMES.has(baseName)) return false;
  return false;
}

/**
 * Pure YAML patcher: updates `columnSize:` inside the matching view entry
 * under `views:` of a `.base` file while preserving comments, filters, and
 * all other views. Returns the original text unchanged if already equal.
 */
export function patchBaseColumnSizeYaml(
  yamlText: string,
  viewName: string,
  columnSizes: Record<string, number>
): string {
  const eol = yamlText.includes("\r\n") ? "\r\n" : "\n";
  const lines = yamlText.split(/\r?\n/);
  const viewsIdx = lines.findIndex((l) => /^views\s*:/.test(l));
  if (viewsIdx < 0) return yamlText;

  // Locate view entries (`  - ...`) under `views:`
  const entries: Array<{ start: number; end: number; name: string }> = [];
  let curStart = -1;
  let itemIndent = -1;
  for (let i = viewsIdx + 1; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln.trim() || ln.trim().startsWith("#")) continue;
    const indent = ln.search(/\S/);
    if (indent === 0) {
      if (curStart >= 0) entries.push({ start: curStart, end: i, name: "" });
      curStart = -1;
      break;
    }
    if (/^\s*-\s+/.test(ln) && (itemIndent < 0 || indent <= itemIndent)) {
      if (curStart >= 0) entries.push({ start: curStart, end: i, name: "" });
      curStart = i;
      itemIndent = indent;
    }
  }
  if (curStart >= 0)
    entries.push({ start: curStart, end: lines.length, name: "" });
  if (entries.length === 0) return yamlText;

  const targetName = viewName.trim().replace(/^["']|["']$/g, "");
  for (const ent of entries) {
    for (let i = ent.start; i < ent.end; i++) {
      const m = lines[i].match(/^\s*(?:-\s+)?name\s*:\s*(.+?)\s*$/);
      if (m) {
        ent.name = m[1].replace(/^["']|["']$/g, "").trim();
        break;
      }
    }
  }
  const target =
    (targetName ? entries.find((e) => e.name === targetName) : undefined) ??
    entries[0];

  const propIndent = " ".repeat((itemIndent >= 0 ? itemIndent : 2) + 2);
  const childIndent = propIndent + "  ";
  const sortedEntries = Object.entries(columnSizes)
    .filter(([, v]) => Number.isFinite(v) && v >= 40)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, Math.round(v)] as const);
  const blockLines =
    sortedEntries.length > 0
      ? [
          `${propIndent}columnSize:`,
          ...sortedEntries.map(([k, v]) => `${childIndent}${k}: ${v}`),
        ]
      : [];

  let colStart = -1;
  let colEnd = -1;
  for (let i = target.start; i < target.end; i++) {
    if (lines[i].match(new RegExp(`^${propIndent}columnSize\\s*:`))) {
      colStart = i;
      colEnd = i + 1;
      while (colEnd < target.end) {
        const nextLn = lines[colEnd];
        if (!nextLn.trim()) {
          colEnd++;
          continue;
        }
        const nInd = nextLn.search(/\S/);
        if (nInd <= propIndent.length) break;
        colEnd++;
      }
      break;
    }
  }

  if (colStart >= 0) {
    const existing = lines
      .slice(colStart, colEnd)
      .filter((l) => l.trim().length > 0);
    if (
      existing.length === blockLines.length &&
      existing.every((l, idx) => l === blockLines[idx])
    ) {
      return yamlText;
    }
    lines.splice(colStart, colEnd - colStart, ...blockLines);
  } else {
    if (blockLines.length === 0) return yamlText;
    let insertAt = target.end;
    while (insertAt > target.start && !lines[insertAt - 1].trim()) insertAt--;
    lines.splice(insertAt, 0, ...blockLines);
  }
  return lines.join(eol);
}

function stubRowForEntry(
  entry: obsidian.BasesEntry,
  snapshot: BaseTableSnapshotDto | null
): BasePaperRowDto | null {
  const baseName = entry.file?.basename || "";
  const guessedKey = baseName.split(/\s+-\s+/)[0]?.trim() || baseName;
  if (!guessedKey) return null;
  const rawHasPdf = readValueString(
    entry.getValue?.("note.has_pdf" as obsidian.BasesPropertyId)
  )
    .trim()
    .toLowerCase();
  return {
    zotero_key: guessedKey,
    title:
      readValueString(
        entry.getValue?.("note.title" as obsidian.BasesPropertyId)
      ) ||
      baseName ||
      entry.file?.path ||
      guessedKey,
    first_author: readValueString(
      entry.getValue?.("note.first_author" as obsidian.BasesPropertyId)
    ),
    year: readValueString(
      entry.getValue?.("note.year" as obsidian.BasesPropertyId)
    ),
    journal: readValueString(
      entry.getValue?.("note.journal" as obsidian.BasesPropertyId)
    ),
    impact_factor: readValueString(
      entry.getValue?.("note.impact_factor" as obsidian.BasesPropertyId)
    ),
    domain: readValueString(
      entry.getValue?.("note.domain" as obsidian.BasesPropertyId)
    ),
    has_pdf: rawHasPdf === "true" || rawHasPdf === "1",
    do_ocr: false,
    analyze: false,
    ocr_status: snapshot ? "unknown" : "pending",
    deep_reading_status: "pending",
    main_note_path: entry.file?.path || "",
    user_ann_count: 0,
    agent_ann_count: 0,
    memory_facet_count: 0,
    memory_updated_at: "",
    needs_diagnostic: false,
  };
}

interface RenderItem {
  row: BasePaperRowDto;
  entry?: obsidian.BasesEntry;
}

interface StateChangedPayload {
  changedKeys?: string[];
  assetsChanged?: boolean;
  progressOnly?: boolean;
  snapshot?: BaseTableSnapshotDto | null;
  seq?: number;
}

interface RenderGroup {
  groupLabel: string | null;
  items: RenderItem[];
}

type RenderSlot =
  | { kind: "group"; label: string; count: number }
  | { kind: "row"; item: RenderItem; flatIndex: number };

interface ColumnSpec {
  id: obsidian.BasesPropertyId;
  key: string;
  label: string;
  numeric: boolean;
}

const DEFAULT_COLUMN_LABEL_KEYS: Record<string, string> = {
  title: "base_col_title",
  name: "base_col_title",
  "file.name": "base_col_title",
  first_author: "base_col_first_author",
  year: "base_col_year",
  journal: "base_col_journal",
  domain: "base_col_domain",
  annotations: "base_col_annotations",
  ocr_status: "base_col_status",
  has_pdf: "base_col_has_pdf",
  deep_reading_status: "base_col_deep_reading",
};

function defaultColumnLabel(key: string, isZh = true): string | undefined {
  if (key === "impact_factor") return isZh ? "IF / 分区" : "IF / Q";
  if (key === "projects") return isZh ? "项目归属" : "Projects";
  if (key === "annotations") return isZh ? "批注" : "Notes";
  const i18nKey = DEFAULT_COLUMN_LABEL_KEYS[key];
  return i18nKey ? t(i18nKey) : undefined;
}

/** Parse combined JCR + CAS partition strings without clipping or fragmentation. */
export function parsePartitionParts(raw?: string): {
  jcr: string;
  cas: string;
  isTop: boolean;
  display: string;
} {
  const s = String(raw ?? "")
    .trim()
    .replace(/[。.;；,，]+$/g, "")
    .trim();
  if (!s) return { jcr: "", cas: "", isTop: false, display: "" };
  const jcrMatch = s.match(/\bQ([1-4])\b/i);
  const casMatch = s.match(/([1-4])\s*区/);
  const jcr = jcrMatch ? `Q${jcrMatch[1]}` : "";
  const cas = casMatch ? `${casMatch[1]}区` : "";
  const isTop = jcr === "Q1" || cas === "1区" || /\btop\b/i.test(s);
  const parts = [jcr, cas].filter(Boolean);
  const display =
    parts.length > 0
      ? parts.join(" · ")
      : s
          .split(/\s*[/·]\s*/)
          .map((p) => p.replace(/[。.;；,，]+$/g, "").trim())
          .filter(Boolean)
          .join(" · ");
  return { jcr, cas, isTop, display };
}

/** Format raw multi-author metadata strings cleanly for compact display. */
export function formatDisplayAuthor(raw: string): string {
  const cleaned = String(raw ?? "").trim();
  if (!cleaned) return "";
  const parts = cleaned
    .split(/[;|]/)
    .map((p) => p.replace(/[\s,;:|]+$/g, "").trim())
    .filter(Boolean);
  if (parts.length === 0) return "";
  const first = parts[0].replace(/[\s,;:|]+$/g, "").trim();
  if (parts.length === 1) return first;
  return /\bet\s+al\.?$/i.test(first) ? first : `${first} et al.`;
}

/**
 * Detect corrupted PDF ToUnicode / Caesar-shifted titles (e.g.
 * "0DJQHWLF UHVRQDQFH DSSHDUDQFH ..."). Designed for zero false positives on
 * normal English, medical abbreviations, and CJK titles.
 */
export function isSuspiciousGarbledTitle(title: string): boolean {
  const text = String(title ?? "").trim();
  if (!text) return false;
  const cjkCount = (
    text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []
  ).length;
  const asciiLetters = text.match(/[A-Za-z]/g) || [];
  if (asciiLetters.length < 18) return false;
  if (cjkCount > asciiLetters.length) return false;

  const tokens = text
    .split(/\s+/)
    .map((tok) => tok.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
    .filter(Boolean);
  if (tokens.length === 0) return false;

  // Signal A: digit immediately prepended to 5+ uppercase ASCII letters (e.g. "0DJQHWLF")
  if (tokens.some((tok) => /^\d[A-Z]{5,}$/.test(tok))) return true;

  // Signal B: abnormal consonant clusters / zero-vowel long words characteristic of shifted CMap text
  const upperCount = asciiLetters.filter((ch) => ch >= "A" && ch <= "Z").length;
  const upperRatio = upperCount / asciiLetters.length;
  const alphaTokens = tokens
    .flatMap((tok) => tok.split(/[^A-Za-z]+/))
    .filter((tok) => tok.length >= 5);
  if (alphaTokens.length === 0) return false;

  const CONSONANT_RUN_RE = /[bcdfghjklmnpqrstvwxz]{5,}/i;
  let garbledCount = 0;
  for (const tok of alphaTokens) {
    if (!/[aeiouy]/i.test(tok) || CONSONANT_RUN_RE.test(tok)) {
      garbledCount += 1;
    }
  }
  if (upperRatio >= 0.85 && garbledCount >= 2) return true;
  if (garbledCount >= 3 && garbledCount / alphaTokens.length >= 0.25) {
    return true;
  }
  return false;
}

export function resolvePaperCitekey(row: BasePaperRowDto): string {
  const raw = String(row.citation_key || "").trim();
  if (raw) return raw.replace(/^@+/, "");
  const author = String(row.first_author || "")
    .split(/[\s,]+/)[0]
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, "");
  const yr = String(row.year || "").replace(/[^0-9]/g, "");
  return author ? `${author}${yr || ""}` : row.zotero_key;
}

function escapeMdCell(s: string): string {
  return String(s || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

/** Build a clean Markdown Review Evidence Matrix from selected papers + cached memory facets. */
export function buildReviewEvidenceMatrixMarkdown(
  rows: BasePaperRowDto[],
  memoryByKey?: Record<string, PaperMemoryCardDto | null | undefined>
): string {
  const isZh = getActiveLang() === "zh";
  const header = isZh
    ? "| Citation | Year | Journal (IF / 分区) | Key Methods / Notes | Links |\n" +
      "| --- | --- | --- | --- | --- |"
    : "| Citation | Year | Journal (IF / Partition) | Key Methods / Notes | Links |\n" +
      "| --- | --- | --- | --- | --- |";
  const body = rows.map((row) => {
    const ck = resolvePaperCitekey(row);
    const citation = `${row.first_author ? `${escapeMdCell(row.first_author)} ` : ""}[@${ck}]`;
    const year = escapeMdCell(row.year || "—");
    const part = parsePartitionParts(row.journal_partition).display;
    const metricBits = [
      row.impact_factor ? `IF ${row.impact_factor}` : "",
      part,
    ].filter(Boolean);
    const journalCell = escapeMdCell(
      row.journal
        ? metricBits.length > 0
          ? `${row.journal} (${metricBits.join(" · ")})`
          : row.journal
        : metricBits.join(" · ") || "—"
    );
    const card = memoryByKey?.[row.zotero_key];
    const facetNotes = Array.isArray(card?.facets)
      ? card!.facets
          .slice(0, 2)
          .map((f) => `${f.label || f.facet}: ${f.content.slice(0, 110)}`)
          .join("; ")
      : "";
    const notesText = escapeMdCell(
      facetNotes ||
        (row.abstract ? row.abstract.slice(0, 160) : "") ||
        row.title ||
        "—"
    );
    const linkBits: string[] = [];
    if (row.main_note_path) {
      const noteBase = row.main_note_path.replace(/\.md$/i, "");
      linkBits.push(`[[${noteBase}|Note]]`);
    }
    if (row.doi) {
      const cleanDoi = row.doi.replace(/^https?:\/\/doi\.org\//i, "").trim();
      if (cleanDoi) linkBits.push(`[DOI](https://doi.org/${cleanDoi})`);
    }
    const links = linkBits.join(" · ") || "—";
    return `| ${citation} | ${year} | ${journalCell} | ${notesText} | ${links} |`;
  });
  return [header, ...body].join("\n");
}

function csvEscape(v: unknown): string {
  const s = String(v ?? "");
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Build RFC-4180 CSV with UTF-8 BOM for Excel compatibility. */
export function buildPapersCsv(
  rows: BasePaperRowDto[],
  foldersByKey?: Record<string, string[]>
): string {
  const cols = [
    "Citekey",
    "Key",
    "Title",
    "First Author",
    "Year",
    "Journal",
    "IF",
    "Partition",
    "DOI",
    "Projects",
    "Status",
    "Has PDF",
    "Note Path",
  ];
  const lines = [cols.map(csvEscape).join(",")];
  for (const r of rows) {
    const projs =
      foldersByKey?.[r.zotero_key] ??
      (Array.isArray(r.projects) ? r.projects : []);
    lines.push(
      [
        resolvePaperCitekey(r),
        r.zotero_key,
        r.title,
        r.first_author,
        r.year,
        r.journal,
        r.impact_factor,
        parsePartitionParts(r.journal_partition).display,
        r.doi || "",
        projs.join("; "),
        r.index_status || r.ocr_status || "",
        r.has_pdf ? "Yes" : "No",
        r.main_note_path || "",
      ]
        .map(csvEscape)
        .join(",")
    );
  }
  return `\uFEFF${lines.join("\r\n")}`;
}

export function buildPapersBibtex(rows: BasePaperRowDto[]): string {
  return rows
    .map((r) => {
      const ck = resolvePaperCitekey(r);
      const fields = [
        `  title = {${r.title || r.zotero_key}}`,
        r.first_author ? `  author = {${r.first_author}}` : "",
        r.journal ? `  journal = {${r.journal}}` : "",
        r.year ? `  year = {${r.year}}` : "",
        r.doi
          ? `  doi = {${r.doi.replace(/^https?:\/\/doi\.org\//i, "")}}`
          : "",
      ].filter(Boolean);
      return `@article{${ck},\n${fields.join(",\n")}\n}`;
    })
    .join("\n\n");
}

export function buildPapersCitekeys(rows: BasePaperRowDto[]): string {
  if (rows.length === 0) return "";
  return `[${rows.map((r) => `@${resolvePaperCitekey(r)}`).join("; ")}]`;
}

const NUMERIC_COLUMNS = new Set(["year", "impact_factor", "annotations"]);

/** Fixed pixel widths for metadata/badge columns so table-layout: fixed never crushes IF/分区 or overflows >100%. */
const FIXED_COL_WIDTHS: Record<string, string> = {
  first_author: "92px",
  year: "52px",
  journal: "116px",
  impact_factor: "132px",
  projects: "114px",
  domain: "82px",
  annotations: "72px",
  ocr_status: "102px",
  has_pdf: "52px",
  deep_reading_status: "78px",
};

/** Guaranteed minimum pixel widths so auto-inserting columns never crushes title or metadata cells. */
const MIN_COL_WIDTHS: Record<string, number> = {
  title: 220,
  "file.name": 220,
  journal: 108,
  first_author: 88,
  domain: 76,
  projects: 104,
  year: 48,
  impact_factor: 128,
  annotations: 68,
  ocr_status: 98,
  has_pdf: 52,
  deep_reading_status: 78,
};

/**
 * Under `table-layout: fixed`, NEVER mix fixed `px` columns with `%` columns
 * that sum to 100% — Chromium resolves `100% + 600px` by crushing fixed columns
 * (such as IF/分区) and overflowing horizontally. Give metadata columns crisp
 * `px` widths and leave fluid columns (Title / unknown custom properties) as
 * `auto` so they cleanly absorb 100% of remaining table width.
 */
function computeColumnWidths(columns: ColumnSpec[]): string[] {
  return columns.map((c) => FIXED_COL_WIDTHS[c.key] ?? "auto");
}

function computeTableMinWidthPx(
  columns: ColumnSpec[],
  savedSizes: Record<string, number>,
  showCheckboxes: boolean
): number {
  let totalPx = showCheckboxes ? 34 : 0;

  for (const col of columns) {
    const savedW = savedSizes[String(col.id)] ?? savedSizes[col.key];
    if (savedW && Number.isFinite(savedW) && savedW >= 40) {
      totalPx += Math.max(Math.round(savedW), MIN_COL_WIDTHS[col.key] ?? 40);
      continue;
    }
    const fixedStr = FIXED_COL_WIDTHS[col.key];
    if (fixedStr && fixedStr.endsWith("px")) {
      const px = Math.round(parseFloat(fixedStr) || 0);
      const minW = MIN_COL_WIDTHS[col.key] ?? 84;
      totalPx += Math.max(px, minW);
      continue;
    }
    totalPx += MIN_COL_WIDTHS[col.key] ?? 120;
  }

  return Math.max(680, Math.round(totalPx));
}

const INITIAL_CHUNK_SIZE = 80;
const LOAD_MORE_CHUNK_SIZE = 80;

export class PaperForgeBasesView extends RuntimeBasesView {
  type = VIEW_TYPE_PF_BASE_TABLE;
  declare app: obsidian.App;
  declare data: obsidian.BasesQueryResult | undefined;
  declare config: obsidian.BasesViewConfig | undefined;

  containerEl: HTMLElement;
  plugin: PaperForgeBasesHost;
  private _loadingSnapshot = false;
  private _stateRef: obsidian.EventRef | null = null;
  private _focusFilterRef: obsidian.EventRef | null = null;
  private _selectedKeys = new Set<string>();
  private _lastSelectedIdx: number | null = null;
  private _focusedRowIdx = -1;
  private _pendingShiftKey = false;
  private _localFilters: BaseFilterState | null = null;
  private _missingPdfHintDismissed = false;

  // Performance & surgical update state
  private _searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private _renderCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private _lastHandledDataSig = "";
  private _lastHandledDataRef: unknown = null;
  private _renderedSnapshotKeyCount = 0;
  private _loadMoreObserver: IntersectionObserver | null = null;
  private _shellMounted = false;
  private _workbenchEl: HTMLElement | null = null;
  private _sidebarEl: HTMLElement | null = null;
  private _mainPaneEl: HTMLElement | null = null;
  private _activitySlotEl: HTMLElement | null = null;
  private _activityStripTextEl: HTMLElement | null = null;
  private _filterSlotEl: HTMLElement | null = null;
  private _missingPdfSlotEl: HTMLElement | null = null;
  private _selectionSlotEl: HTMLElement | null = null;
  private _dockBarEl: HTMLElement | null = null;
  private _dockCountTextEl: HTMLElement | null = null;
  private _dockMoveBtnEl: HTMLButtonElement | null = null;
  private _dockExportBtnEl: HTMLButtonElement | null = null;
  private _dockFillBtnEl: HTMLButtonElement | null = null;
  private _dockDiagBtnEl: HTMLButtonElement | null = null;
  private _dockParseBtnEl: HTMLButtonElement | null = null;
  private _dockPopoverEl: HTMLElement | null = null;
  private _dockSelectedItems: RenderItem[] = [];
  private _emptySlotEl: HTMLElement | null = null;
  private _tableWrapEl: HTMLElement | null = null;
  private _cardsWrapEl: HTMLElement | null = null;
  private _tableEl: HTMLTableElement | null = null;
  private _colgroupEl: HTMLElement | null = null;
  private _theadEl: HTMLElement | null = null;
  private _tbodyEl: HTMLElement | null = null;
  private _tfootEl: HTMLElement | null = null;
  private _selectAllCbEl: HTMLInputElement | null = null;
  private _breadcrumbEl: HTMLElement | null = null;
  private _sidebarExpandBtnEl: HTMLButtonElement | null = null;
  private _activePillsEl: HTMLElement | null = null;
  private _filterResetBtnEl: HTMLButtonElement | null = null;
  private _searchInputEl: HTMLInputElement | null = null;
  private _quickChipBtns = new Map<string, HTMLButtonElement>();
  private _viewToggleBtns = new Map<"table" | "cards", HTMLButtonElement>();
  private _filterOptionSig = "";
  private _sidebarSig = "";
  private _lastRawItems: RenderItem[] = [];
  private _rawItemByKey = new Map<string, RenderItem>();
  private _flatItemByKey = new Map<string, RenderItem>();
  private _rowElByKey = new Map<string, HTMLTableRowElement>();
  private _rowCbByKey = new Map<string, HTMLInputElement>();
  private _rowIdxByKey = new Map<string, number>();
  private _renderedSelectedKeys = new Set<string>();
  private _lastFocusedRenderedKey: string | null = null;
  private _virtualRowPool: HTMLTableRowElement[] = [];
  private _virtualRowMeta = new WeakMap<
    HTMLTableRowElement,
    { flatIndex: number; row: BasePaperRowDto; cb: HTMLInputElement | null }
  >();
  private _virtualPoolColSig = "";
  private _virtualLastIsScrolled: boolean | null = null;
  private _searchTextByRow = new WeakMap<BasePaperRowDto, string>();
  private _rawSearchTexts: string[] = [];
  private _lastHeaderSig = "";
  private _lastGroupCache: {
    snapshot: BaseTableSnapshotDto | null;
    data: obsidian.BasesQueryResult | undefined;
    dataSig: string;
    groups: RenderGroup[];
    flatItems: RenderItem[];
    searchTexts: string[];
  } | null = null;
  private _collapsedGroups = new Set<string>();
  private _collapsedGroupsLoaded = false;
  private _localSort: { key: string; dir: "ASC" | "DESC" } | null = null;
  private _activeResizeCleanup: (() => void) | null = null;
  private _localColumnSizes: Record<string, number> = {};
  private _currentFlatItems: RenderItem[] = [];
  private _currentSlots: RenderSlot[] = [];
  private _currentColumns: ColumnSpec[] = [];
  private _renderedSlotCount = 0;
  private _renderedPaperCount = 0;
  private _renderedCardCount = 0;
  private _virtualActive = false;
  private _virtualRange = { start: -1, end: -1 };
  private _virtualRowHeight = 32;
  private _virtualRafId: number | null = null;
  private _pendingScrollReset = false;
  private _tableScrollHandler: (() => void) | null = null;
  private _kitFilterState = new FilterBarState();
  private _kitFilterHostEl: HTMLElement | null = null;
  private _sidePeek: SidePeekController | null = null;
  private _sidePeekKey: string | null = null;

  // Dedicated Literature Organizer Workbench state
  private _viewMode: "table" | "cards" = "table";
  private _viewModeLoaded = false;
  private _sidebarCollapsed = false;
  private _sidebarStateLoaded = false;
  private _orgTree: OrgTreeDto | null = null;
  private _orgLoading = false;
  private _orgReloadQueued = false;
  private _collapsedOrgFolders = new Set<string>();
  private _collapsedZoteroNodes = new Set<string>();
  private _zoteroAutoCollapsedInit = false;
  private _projectsCardCollapsed = false;
  private _zoteroCardCollapsed = false;
  private _projectsScrollTop = 0;
  private _zoteroScrollTop = 0;
  private _sidebarScrollRafId: number | null = null;
  private _restoringSidebarScroll = false;
  private _inlineFolderAction:
    | { kind: "create"; parentId: string | null }
    | { kind: "rename"; folderId: string; currentName: string }
    | null = null;
  private _openDockPopover: "move" | "export" | null = null;
  private _dockMoveSearchQuery = "";
  private _projectFetchBtnEl: HTMLButtonElement | null = null;
  private _inboxHeaderDetected: boolean | null = null;
  private _inboxHeaderCheckedPath = "";
  private _zcolPopoverEl: HTMLElement | null = null;
  private _zcolPopoverOutsideHandler: ((ev: MouseEvent) => void) | null = null;
  private _fillPdfBusy = false;
  private _fillPdfCancelled = false;
  private _fillPdfProgress: { current: number; total: number } | null = null;
  private _dockFillCancelBtnEl: HTMLButtonElement | null = null;
  private _snapshotError: string | null = null;
  private _mainPaneResizeObserver: ResizeObserver | null = null;
  private _lastExplicitTablePx: number | null = null;
  private _lastNarrowMode = false;
  private _focusedTreeItem: { tree: "projects" | "zotero"; id: string } | null =
    null;
  private _pendingTreeFocusRestore = false;
  private _dragPaperKeys: string[] = [];
  private _dragExpandTimer: ReturnType<typeof setTimeout> | null = null;
  private _dragCardExpandTimer: ReturnType<typeof setTimeout> | null = null;
  private _dragHoverFolderId: string | null = null;
  private _dragAutoExpandedSidebar = false;
  private _dragDropped = false;
  private _memoryCache = new Map<string, PaperMemoryCardDto | null>();
  private _abstractCache = new Map<string, string>();
  private _undoStack: Array<{
    kind: "assign" | "unassign";
    folderId: string;
    folderName: string;
    keys: string[];
  }> = [];
  private _savedBaseViewState: BaseViewState | null = null;
  private _baseStateLoaded = false;
  private _orgExpandedRestored = false;
  private _zotExpandedRestored = false;
  private _pendingSavedScrollTop: number | null = null;
  private _saveViewStateTimer: ReturnType<typeof setTimeout> | null = null;
  private _lastOrgExpandableIds: string[] = [];
  private _lastZotExpandableParents: string[] = [];

  private _getBaseStateVaultId(): string {
    const appObj = (this.app ?? this.plugin?.app) as
      | {
          vault?: {
            getName?: () => string;
            adapter?: { basePath?: string; getBasePath?: () => string };
          };
        }
      | undefined;
    const raw =
      appObj?.vault?.adapter?.getBasePath?.() ||
      appObj?.vault?.adapter?.basePath ||
      appObj?.vault?.getName?.() ||
      "default";
    return String(raw).trim() || "default";
  }

  private _scheduleSaveBaseViewState(): void {
    if (this._saveViewStateTimer !== null) {
      clearTimeout(this._saveViewStateTimer);
    }
    this._saveViewStateTimer = setTimeout(() => {
      this._saveViewStateTimer = null;
      this._flushSaveBaseViewState();
    }, 250);
  }

  private _flushSaveBaseViewState(): void {
    const patch: Partial<BaseViewState> = {};
    if (this._tableWrapEl) {
      patch.scrollTop = Math.max(0, this._tableWrapEl.scrollTop || 0);
    }
    if (this._lastOrgExpandableIds.length > 0) {
      patch.expandedProjectIds = this._lastOrgExpandableIds.filter(
        (id) => !this._collapsedOrgFolders.has(id)
      );
    }
    if (this._lastZotExpandableParents.length > 0) {
      patch.expandedZoteroPaths = this._lastZotExpandableParents.filter(
        (p) => !this._collapsedZoteroNodes.has(p)
      );
    }
    saveBaseViewState(this._getBaseStateVaultId(), patch);
  }

  private _pushUndoEntry(entry: {
    kind: "assign" | "unassign";
    folderId: string;
    folderName: string;
    keys: string[];
  }): void {
    this._undoStack.push(entry);
    if (this._undoStack.length > 20) {
      this._undoStack.splice(0, this._undoStack.length - 20);
    }
  }

  private async _undoLastFolderAction(): Promise<boolean> {
    const entry = this._undoStack.pop();
    if (!entry) return false;
    if (entry.kind === "assign") {
      await this._assignPapersToFolder(entry.folderId, [], entry.keys, {
        fromUndo: true,
      });
    } else {
      await this._assignPapersToFolder(entry.folderId, entry.keys, [], {
        fromUndo: true,
      });
    }
    return true;
  }

  private _renderReadingProgressPill(
    parent: HTMLElement,
    zoteroKey: string,
    isZh: boolean
  ): void {
    const prog = getReadingProgress(zoteroKey);
    if (!prog) return;
    const fullLabel = formatReadingProgressLabel(prog, isZh);
    if (!fullLabel) return;
    const total = Math.max(prog.page, prog.totalPages || prog.page);
    const shortLabel = isZh
      ? `第 ${prog.page}/${total} 页`
      : `p. ${prog.page}/${total}`;
    mkEl(parent, "span", {
      cls: "pf-read-progress-pill pf-tnum",
      text: shortLabel,
      attr: {
        title: fullLabel,
        "data-pf-testid": "read-progress-pill",
      },
    });
  }

  private _syncSidePeekToFocusedRow(): void {
    if (!this._sidePeek?.isOpen() || this._focusedRowIdx < 0) return;
    const item = this._currentFlatItems[this._focusedRowIdx];
    if (!item || item.row.zotero_key === this._sidePeekKey) return;
    this._openSidePeek(item.row, true);
  }

  private _notifyToast(
    message: string,
    tone: "info" | "success" | "warning" | "danger" = "info",
    opts?: {
      id?: string;
      durationMs?: number;
      undoLabel?: string;
      onUndo?: () => void;
    }
  ): void {
    if (this.plugin.toastQueue) {
      this.plugin.toastQueue.push({
        message,
        tone,
        id: opts?.id,
        durationMs: opts?.durationMs,
        undoLabel: opts?.undoLabel,
        onUndo: opts?.onUndo,
      });
      return;
    }
    pfNotify(this.plugin, {
      message,
      tone,
      id: opts?.id,
      durationMs: opts?.durationMs,
      undoLabel: opts?.undoLabel,
      onUndo: opts?.onUndo,
    });
  }

  private _loadPersistedUiPrefs(): void {
    if (!this._sidebarStateLoaded) {
      this._sidebarStateLoaded = true;
      const cfgVal = this.config?.get?.("org_sidebar_collapsed");
      if (typeof cfgVal === "boolean") {
        this._sidebarCollapsed = cfgVal;
      } else {
        try {
          this._sidebarCollapsed =
            globalThis.localStorage?.getItem("pf-org-sidebar-collapsed") ===
            "1";
        } catch {
          this._sidebarCollapsed = false;
        }
      }
    }
    if (!this._viewModeLoaded) {
      this._viewModeLoaded = true;
      const cfgMode = this.config?.get?.("view_mode");
      if (cfgMode === "cards" || cfgMode === "table") {
        this._viewMode = cfgMode;
      } else {
        try {
          const saved = globalThis.localStorage?.getItem("pf-base-view-mode");
          if (saved === "cards" || saved === "table") this._viewMode = saved;
        } catch {
          // ignore
        }
      }
    }
    if (!this._baseStateLoaded) {
      this._baseStateLoaded = true;
      const savedState = loadBaseViewState(this._getBaseStateVaultId());
      if (savedState) {
        this._savedBaseViewState = savedState;
        if (savedState.scrollTop > 0) {
          this._pendingSavedScrollTop = savedState.scrollTop;
        }
      }
    }
  }

  private _setSidebarCollapsed(collapsed: boolean): void {
    this._sidebarCollapsed = collapsed;
    try {
      this.config?.set?.("org_sidebar_collapsed", collapsed);
    } catch {
      // optional in mock
    }
    try {
      globalThis.localStorage?.setItem(
        "pf-org-sidebar-collapsed",
        collapsed ? "1" : "0"
      );
    } catch {
      // ignore
    }
    if (this._sidebarEl) {
      this._sidebarEl.classList.toggle("is-collapsed", collapsed);
    }
    if (this._sidebarExpandBtnEl) {
      this._sidebarExpandBtnEl.style.display = collapsed ? "" : "none";
    }
  }

  private _setViewMode(mode: "table" | "cards"): void {
    if (this._viewMode === mode) return;
    this._viewMode = mode;
    try {
      this.config?.set?.("view_mode", mode);
    } catch {
      // optional
    }
    try {
      globalThis.localStorage?.setItem("pf-base-view-mode", mode);
    } catch {
      // ignore
    }
    for (const [m, btn] of this._viewToggleBtns.entries()) {
      const on = m === mode;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-pressed", String(on));
    }
    this._renderBodyOnly();
  }

  private _hasExplicitUserColumnOrder(): boolean {
    const rawOrder =
      this.config?.getOrder?.() ??
      (Array.isArray(this.config?.get?.("order"))
        ? (this.config?.get?.("order") as obsidian.BasesPropertyId[])
        : undefined);
    return Array.isArray(rawOrder) && rawOrder.length > 0;
  }

  private _loadOrgTree(): void {
    if (this._orgLoading) {
      this._orgReloadQueued = true;
      return;
    }
    const client = this.plugin.getClient?.() as
      | { orgTree?: () => Promise<OrgTreeDto | null> }
      | undefined;
    if (typeof client?.orgTree !== "function") return;
    this._orgLoading = true;
    this._orgReloadQueued = false;
    void client
      .orgTree()
      .then((tree) => {
        if (tree) {
          const hadPrevTree = this._orgTree !== null;
          const prevHasProjects = (this._orgTree?.folders.length ?? 0) > 0;
          const prevFoldersSig = JSON.stringify(
            (this._orgTree?.folders ?? []).map((f) => [
              f.id,
              f.parent_id,
              f.name,
              f.path,
            ])
          );
          const prevMembershipsSig = JSON.stringify(
            this._orgTree?.memberships ?? {}
          );
          this._orgTree = tree;
          this._syncSnapshotRowsWithOrgTree();
          this._sidebarSig = "";
          if (!this._shellMounted) return;
          const nextHasProjects = (tree.folders?.length ?? 0) > 0;
          const nextFoldersSig = JSON.stringify(
            (tree.folders ?? []).map((f) => [f.id, f.parent_id, f.name, f.path])
          );
          const nextMembershipsSig = JSON.stringify(tree.memberships ?? {});
          const columnsChanged =
            prevHasProjects !== nextHasProjects &&
            !this._hasExplicitUserColumnOrder();
          const membershipsChanged = prevMembershipsSig !== nextMembershipsSig;
          const foldersChanged = prevFoldersSig !== nextFoldersSig;
          const filters = this._getFilters();
          const hasMountedBody =
            Boolean(this._tbodyEl && this._tbodyEl.childNodes.length > 0) ||
            (this._viewMode === "cards" &&
              Boolean(
                this._cardsWrapEl && this._cardsWrapEl.childNodes.length > 0
              ));
          if (
            !columnsChanged &&
            !membershipsChanged &&
            !foldersChanged &&
            !filters.orgFolderId &&
            hasMountedBody
          ) {
            this._renderSidebar(this._lastRawItems, filters);
            if (this._openDockPopover === "move" && this._selectionSlotEl) {
              this._renderSelectionBar(
                this._selectionSlotEl,
                this._currentFlatItems
              );
            }
          } else {
            this.render();
          }
          if (hadPrevTree && (membershipsChanged || foldersChanged)) {
            this._refreshOpenSidePeek();
          }
        }
      })
      .catch(() => {
        // Non-fatal: older daemon without org.tree
      })
      .finally(() => {
        this._orgLoading = false;
        if (this._orgReloadQueued && this._shellMounted) {
          this._orgReloadQueued = false;
          this._loadOrgTree();
        }
      });
  }

  private _syncSnapshotRowsWithOrgTree(targetKeys?: Iterable<string>): void {
    const tree = this._orgTree;
    if (!tree) return;
    const byId = new Map(tree.folders.map((f) => [f.id, f]));
    const patchRow = (row: BasePaperRowDto | undefined) => {
      if (!row) return;
      const rawIds = tree.memberships?.[row.zotero_key];
      const ids = Array.isArray(rawIds)
        ? rawIds.filter((id) => byId.has(id))
        : [];
      const paths = ids
        .map((id) => byId.get(id)?.path || byId.get(id)?.name || "")
        .filter(Boolean);
      row.org_folder_ids = ids;
      row.projects = paths;
    };
    const snapshotRows = this.plugin.getBaseSnapshotCache()?.rows;
    if (targetKeys) {
      const keySet = new Set(targetKeys);
      for (const k of keySet) {
        patchRow(snapshotRows?.[k]);
      }
      for (const it of this._lastRawItems) {
        if (keySet.has(it.row.zotero_key)) patchRow(it.row);
      }
      for (const it of this._currentFlatItems) {
        if (keySet.has(it.row.zotero_key)) patchRow(it.row);
      }
    } else {
      if (snapshotRows) {
        for (const row of Object.values(snapshotRows)) patchRow(row);
      }
      for (const it of this._lastRawItems) patchRow(it.row);
      for (const it of this._currentFlatItems) patchRow(it.row);
    }
  }

  private _computeFolderSubtreeCount(
    folder: OrgFolderDto,
    rawItems: RenderItem[] = this._lastRawItems
  ): number {
    if (rawItems.length > 0 && this._orgTree) {
      const ids = this._descendantFolderIds(folder.id);
      let cnt = 0;
      for (const it of rawItems) {
        const assigned = this._folderIdsForPaper(it.row);
        if (assigned.some((x) => ids.has(x))) cnt += 1;
      }
      return cnt;
    }
    if (this._orgTree) {
      const ids = this._descendantFolderIds(folder.id);
      let cnt = 0;
      for (const assigned of Object.values(this._orgTree.memberships ?? {})) {
        if (Array.isArray(assigned) && assigned.some((x) => ids.has(x))) {
          cnt += 1;
        }
      }
      return cnt;
    }
    return folder.count ?? 0;
  }

  private _folderIdsForPaper(row: BasePaperRowDto): string[] {
    // GAP-BASE-02: Once _orgTree is loaded, memberships[key] is the single source of truth;
    // empty/missing means 0 folders (never fall back to stale snapshot row.org_folder_ids).
    if (this._orgTree !== null) {
      const fromTree = this._orgTree.memberships?.[row.zotero_key];
      return Array.isArray(fromTree) ? fromTree : [];
    }
    if (Array.isArray(row.org_folder_ids) && row.org_folder_ids.length > 0) {
      return row.org_folder_ids;
    }
    return [];
  }

  private _folderNamesForPaper(row: BasePaperRowDto): string[] {
    const ids = this._folderIdsForPaper(row);
    if (this._orgTree !== null) {
      if (ids.length === 0) return [];
      const byId = new Map(this._orgTree.folders.map((f) => [f.id, f]));
      return ids.map((id) => byId.get(id)?.name || "").filter(Boolean);
    }
    if (Array.isArray(row.projects) && row.projects.length > 0) {
      return row.projects.map((p) => p.split("/").pop() || p).filter(Boolean);
    }
    return [];
  }

  private _descendantFolderIds(folderId: string): Set<string> {
    const ids = new Set<string>([folderId]);
    const folders = this._orgTree?.folders ?? [];
    let added = true;
    while (added) {
      added = false;
      for (const f of folders) {
        if (f.parent_id && ids.has(f.parent_id) && !ids.has(f.id)) {
          ids.add(f.id);
          added = true;
        }
      }
    }
    return ids;
  }

  private _isPaperInFolder(row: BasePaperRowDto, folderId: string): boolean {
    const targetIds = this._descendantFolderIds(folderId);
    const assigned = this._folderIdsForPaper(row);
    if (assigned.some((id) => targetIds.has(id))) return true;
    if (this._orgTree !== null) return false;
    return false;
  }

  private _getManagedInboxPoolName(row?: BasePaperRowDto): string {
    const snapshot = this.plugin.getBaseSnapshotCache?.();
    return String(
      snapshot?.inbox_state?.zotero_name ||
        row?.inbox_collection ||
        snapshot?.inbox_collection ||
        "pf-inbox"
    ).trim();
  }

  private _isPaperInManagedInbox(row: BasePaperRowDto): boolean {
    const inboxPool = this._getManagedInboxPoolName(row);
    const cols = Array.isArray(row.collections) ? row.collections : [];
    if (
      inboxPool &&
      cols.some((c) => {
        const clean = String(c || "").trim();
        return clean === inboxPool || clean.startsWith(`${inboxPool}/`);
      })
    ) {
      return true;
    }
    return row.zotero_out_of_scope === true;
  }

  private _isPaperUncategorized(row: BasePaperRowDto): boolean {
    if (this._folderIdsForPaper(row).length > 0) return false;
    if (this._orgTree !== null) return true;
    if (Array.isArray(row.projects) && row.projects.length > 0) return false;
    return true;
  }

  private _filterKey(): string {
    const filePath = (
      (this as unknown as { file?: { path?: string } })?.file?.path || ""
    ).trim();
    if (filePath) return filePath;
    const viewName = String(this.config?.name || "").trim();
    const ctrl = (
      this as unknown as {
        controller?: { file?: { path?: string }; viewName?: string };
      }
    )?.controller;
    const ctrlPath = String(ctrl?.file?.path || "").trim();
    if (ctrlPath) {
      return viewName ? `${ctrlPath}#${viewName}` : ctrlPath;
    }
    const rawEntries = this.data?.data;
    const firstDir =
      Array.isArray(rawEntries) && rawEntries[0]?.file?.path
        ? String(rawEntries[0].file.path).split("/").slice(0, -1).join("/")
        : "";
    if (viewName && firstDir) return `${firstDir}::${viewName}`;
    if (viewName) return viewName;
    if (firstDir) return firstDir;
    return "default";
  }

  private _isInboxBaseFileSync(): boolean {
    if (this._inboxHeaderDetected === true) return true;
    const self = this as unknown as {
      file?: { path?: string; name?: string };
      controller?: { file?: { path?: string; name?: string } };
    };
    const managedRel =
      this.plugin
        .getBaseSnapshotCache?.()
        ?.inbox_state?.base_rel_path?.trim() ||
      this.plugin.getBaseSnapshotCache?.()?.inbox_base_path?.trim() ||
      "";
    const candidates = [
      self.file?.path,
      self.file?.name,
      self.controller?.file?.path,
      self.controller?.file?.name,
      this._resolveActiveBaseFile()?.path,
    ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    return candidates.some((p) => {
      const clean = p.trim();
      if (managedRel && clean === managedRel) return true;
      return /(?:^|\/)(?:pf-inbox(?:-\d+)?|inbox)\.base$/i.test(clean);
    });
  }

  private _probeInboxBaseHeader(): void {
    if (this._isInboxBaseFileSync()) return;
    const baseFile = this._resolveActiveBaseFile();
    const path = baseFile?.path?.trim() || "";
    if (!baseFile || !path || path === this._inboxHeaderCheckedPath) return;
    this._inboxHeaderCheckedPath = path;
    const vault = (this.app ?? this.plugin.app)?.vault as unknown as {
      cachedRead?: (file: obsidian.TFile) => Promise<string>;
      read?: (file: obsidian.TFile) => Promise<string>;
    };
    const reader = vault?.cachedRead ?? vault?.read;
    if (typeof reader !== "function") return;
    void reader
      .call(vault, baseFile)
      .then((raw: string) => {
        const text = String(raw || "");
        const isInbox =
          /^#\s*paperforge-managed:\s*__pf_managed_inbox_v1__\b/im.test(text) ||
          /^#\s*paperforge-base-view:\s*inbox\b/im.test(text);
        this._inboxHeaderDetected = isInbox;
        if (!isInbox) return;
        const cur = this._getFilters();
        if (!cur.orgFolderId && !cur.collection && !cur.smartView) {
          this._localFilters = { ...cur, smartView: "inbox" };
          this.plugin.setBaseFilters?.(this._filterKey(), this._localFilters);
          this._sidebarSig = "";
          this._scheduleRender();
        }
      })
      .catch(() => {
        // Ignore read failures on non-vault or mock files
      });
  }

  private _getFilters(): BaseFilterState {
    if (this._localFilters) return this._localFilters;
    const loaded = this.plugin.getBaseFilters?.(this._filterKey()) ?? {};
    const next: BaseFilterState = { ...loaded };
    if (
      !next.orgFolderId &&
      !next.collection &&
      !next.smartView &&
      this._isInboxBaseFileSync()
    ) {
      next.smartView = "inbox";
    }
    this._localFilters = next;
    return this._localFilters;
  }

  private _updateFilters(
    patch: Partial<BaseFilterState>,
    opts?: { preserveSearchFocus?: boolean }
  ): void {
    const next: BaseFilterState = { ...this._getFilters(), ...patch };
    if (!next.query) delete next.query;
    if (!next.domain) delete next.domain;
    if (!next.collection) delete next.collection;
    if (!next.status || next.status === "all") delete next.status;
    if (!next.minIf || next.minIf <= 0) delete next.minIf;
    if (!next.year) delete next.year;
    if (!next.quartile) delete next.quartile;
    if (!next.casZone) delete next.casZone;
    if (!next.hasPdfOnly) delete next.hasPdfOnly;
    if (!next.hasAnnotations) delete next.hasAnnotations;
    if (!next.orgFolderId) delete next.orgFolderId;
    if (!next.smartView || next.smartView === "all") delete next.smartView;
    this._localFilters = next;
    this._pendingScrollReset = true;
    this.plugin.setBaseFilters?.(this._filterKey(), next);
    this.plugin.setActiveOrgFolderId?.(next.orgFolderId || null);
    this._syncKitFilterStateFromBase(next);

    if (opts?.preserveSearchFocus && this._shellMounted && this._filterSlotEl) {
      this._renderBodyOnly();
      return;
    }
    this.render();
  }

  private _hasActiveFilters(f: BaseFilterState): boolean {
    return Boolean(
      (f.query && f.query.trim()) ||
      f.domain ||
      f.collection ||
      (f.status && f.status !== "all") ||
      (f.minIf && f.minIf > 0) ||
      f.year ||
      f.quartile ||
      f.casZone ||
      f.hasPdfOnly ||
      f.hasAnnotations ||
      f.orgFolderId ||
      (f.smartView && f.smartView !== "all")
    );
  }

  private _hasFilterBarConditions(f: BaseFilterState): boolean {
    return Boolean(
      (f.query && f.query.trim()) ||
      f.domain ||
      (f.status && f.status !== "all") ||
      (f.minIf && f.minIf > 0) ||
      f.year ||
      f.quartile ||
      f.casZone ||
      f.hasPdfOnly ||
      f.hasAnnotations
    );
  }

  private _isRowMissingPdf(row: BasePaperRowDto): boolean {
    return isPaperMissingPdf(row);
  }

  private _matchesFilters(
    row: BasePaperRowDto,
    f: BaseFilterState,
    pre?: {
      queryLower?: string;
      quartileLower?: string;
      curYr?: number;
      haystack?: string;
    }
  ): boolean {
    if (f.orgFolderId && !this._isPaperInFolder(row, f.orgFolderId)) {
      return false;
    }
    if (f.smartView === "inbox" && !this._isPaperInManagedInbox(row)) {
      return false;
    }
    if (f.smartView === "uncategorized" && !this._isPaperUncategorized(row)) {
      return false;
    }
    if (f.smartView === "missing_pdf" && !this._isRowMissingPdf(row)) {
      return false;
    }
    if (f.hasPdfOnly && this._isRowMissingPdf(row)) return false;
    if (f.domain && row.domain !== f.domain) return false;
    if (f.collection) {
      const cols = Array.isArray(row.collections) ? row.collections : [];
      if (
        !cols.some(
          (c) => c === f.collection || c.startsWith(f.collection + "/")
        )
      ) {
        return false;
      }
    }
    if (f.status && f.status !== "all") {
      if (f.status === "no_pdf" && !this._isRowMissingPdf(row)) {
        return false;
      }
      if (
        f.status === "pending" &&
        (this._isRowMissingPdf(row) ||
          (row.ocr_status !== "pending" && row.index_status !== "pdf_only"))
      ) {
        return false;
      }
      if (
        f.status === "needs_repair" &&
        row.index_status !== "needs_repair" &&
        row.ocr_status !== "failed" &&
        row.ocr_status !== "done_incomplete"
      ) {
        return false;
      }
      if (
        f.status === "ocr_only" &&
        row.index_status !== "indexed_text_only" &&
        !(
          !row.index_status &&
          row.ocr_status === "done" &&
          (row.valid_vector_count ?? 0) === 0
        )
      ) {
        return false;
      }
      if (
        f.status === "indexed" &&
        row.index_status !== "indexed" &&
        !(
          !row.index_status &&
          row.ocr_status === "done" &&
          (row.valid_vector_count ?? 0) > 0
        )
      ) {
        return false;
      }
      if (
        f.status === "indexing" &&
        row.index_status !== "indexing" &&
        row.ocr_status !== "processing" &&
        row.ocr_status !== "queued" &&
        !this.plugin.isOcrRunningForKey?.(row.zotero_key)
      ) {
        return false;
      }
      if (
        f.status === "done" &&
        row.ocr_status !== "done" &&
        row.index_status !== "indexed" &&
        row.index_status !== "indexed_text_only"
      ) {
        return false;
      }
      if (
        f.status === "deep_done" &&
        row.deep_reading_status !== "done" &&
        row.deep_reading_status !== "complete"
      ) {
        return false;
      }
    }
    if (f.minIf && f.minIf > 0) {
      const num = Number.parseFloat(String(row.impact_factor || ""));
      if (!Number.isFinite(num) || num < f.minIf) return false;
    }
    if (f.year) {
      const rowYr = Number.parseInt(String(row.year || ""), 10);
      const curYr = pre?.curYr ?? new Date().getFullYear();
      if (f.year === "3y") {
        if (!Number.isFinite(rowYr) || rowYr < curYr - 2) return false;
      } else if (f.year === "5y") {
        if (!Number.isFinite(rowYr) || rowYr < curYr - 4) return false;
      } else if (String(row.year || "").trim() !== f.year) {
        return false;
      }
    }
    if (f.quartile) {
      const parsed = parsePartitionParts(row.journal_partition);
      const raw = String(row.journal_partition || "").toLowerCase();
      const targetQ = pre?.quartileLower ?? f.quartile.toLowerCase();
      if (parsed.jcr) {
        if (parsed.jcr.toLowerCase() !== targetQ) return false;
      } else if (!raw || !raw.includes(targetQ)) {
        return false;
      }
    }
    if (f.casZone) {
      const parsed = parsePartitionParts(row.journal_partition);
      const raw = String(row.journal_partition || "");
      if (parsed.cas) {
        if (parsed.cas !== f.casZone) return false;
      } else if (!raw.includes(f.casZone)) {
        return false;
      }
    }
    if (f.hasAnnotations) {
      const count =
        (row.user_ann_count || 0) +
        (row.agent_ann_count || 0) +
        (row.memory_facet_count || 0);
      if (count <= 0) return false;
    }
    const q =
      pre?.queryLower !== undefined
        ? pre.queryLower
        : f.query
          ? f.query.trim().toLowerCase()
          : "";
    if (q) {
      const hay = pre?.haystack ?? this._getRowSearchText(row);
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  private _getRowSearchText(row: BasePaperRowDto): string {
    let hay = this._searchTextByRow.get(row);
    if (hay === undefined) {
      hay = getSearchHaystack(row);
      this._searchTextByRow.set(row, hay);
    }
    return hay;
  }

  private _resetRenderedRowMaps(): void {
    this._rowElByKey.clear();
    this._rowCbByKey.clear();
    this._rowIdxByKey.clear();
    this._renderedSelectedKeys.clear();
    this._lastFocusedRenderedKey = null;
  }

  private _buildFilterPrecompute(f: BaseFilterState): {
    queryLower: string;
    quartileLower: string;
    curYr: number;
    hasNonQueryCond: boolean;
  } {
    const queryLower = f.query ? f.query.trim().toLowerCase() : "";
    const quartileLower = f.quartile ? f.quartile.toLowerCase() : "";
    const hasNonQueryCond = Boolean(
      f.domain ||
      f.collection ||
      (f.status && f.status !== "all") ||
      (f.minIf && f.minIf > 0) ||
      f.year ||
      f.quartile ||
      f.casZone ||
      f.hasPdfOnly ||
      f.hasAnnotations ||
      f.orgFolderId ||
      (f.smartView && f.smartView !== "all")
    );
    return {
      queryLower,
      quartileLower,
      curYr: f.year === "3y" || f.year === "5y" ? new Date().getFullYear() : 0,
      hasNonQueryCond,
    };
  }

  private _filterItemsFast(
    items: RenderItem[],
    filters: BaseFilterState,
    pre: {
      queryLower: string;
      quartileLower: string;
      curYr: number;
      hasNonQueryCond: boolean;
    },
    searchTexts?: string[]
  ): RenderItem[] {
    if (!pre.hasNonQueryCond && !pre.queryLower) return items;
    const out: RenderItem[] = [];
    const useFlatHay =
      searchTexts !== undefined && searchTexts.length === items.length;
    if (!pre.hasNonQueryCond && pre.queryLower) {
      const q = pre.queryLower;
      for (let i = 0; i < items.length; i += 1) {
        const hay = useFlatHay
          ? searchTexts[i]
          : this._getRowSearchText(items[i].row);
        if (hay.includes(q)) out.push(items[i]);
      }
      return out;
    }
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (
        this._matchesFilters(it.row, filters, {
          queryLower: pre.queryLower,
          quartileLower: pre.quartileLower,
          curYr: pre.curYr,
          haystack: useFlatHay ? searchTexts[i] : undefined,
        })
      ) {
        out.push(it);
      }
    }
    return out;
  }

  constructor(
    controller: obsidian.QueryController,
    containerEl: HTMLElement,
    plugin: PaperForgeBasesHost
  ) {
    super(controller);
    this.containerEl = containerEl;
    this.plugin = plugin;
  }

  onload(): void {
    const app = this.app ?? this.plugin.app;
    const ws = app?.workspace as unknown as {
      on?: (name: string, cb: (payload?: unknown) => void) => obsidian.EventRef;
    };
    if (typeof ws?.on === "function") {
      this._stateRef = ws.on("paperforge:state-changed", (payload) => {
        this._handleStateChanged(payload as StateChangedPayload | undefined);
      });
      this._focusFilterRef = ws.on(
        "paperforge:base-focus-filter",
        (payload) => {
          const p = payload as
            | { filter?: string; orgFolderId?: string }
            | undefined;
          if (!p) return;
          if (p.filter === "missing_pdf") {
            this._missingPdfHintDismissed = false;
            this._updateFilters({
              smartView: "missing_pdf",
              orgFolderId: "",
              collection: "",
            });
          } else if (p.filter === "needs_repair") {
            this._updateFilters({
              smartView: "all",
              status: "needs_repair",
              orgFolderId: "",
              collection: "",
            });
          } else if (p.filter === "inbox") {
            this._updateFilters({
              smartView: "inbox",
              orgFolderId: "",
              collection: "",
            });
          } else if (p.filter === "uncategorized") {
            this._updateFilters({
              smartView: "uncategorized",
              orgFolderId: "",
              collection: "",
            });
          } else if (p.orgFolderId) {
            this._updateFilters({
              orgFolderId: p.orgFolderId,
              smartView: "all",
              collection: "",
            });
          }
        }
      );
    }
    this._probeInboxBaseHeader();
    this.plugin.setActiveOrgFolderId?.(this._getFilters().orgFolderId || null);
    if (!this.plugin.getBaseSnapshotCache() && !this._loadingSnapshot) {
      this._loadBaseSnapshot();
    }
    this._loadOrgTree();
    this.render();
  }

  private _loadBaseSnapshot(): void {
    if (this._loadingSnapshot) return;
    this._loadingSnapshot = true;
    this._snapshotError = null;
    void this.plugin
      .refreshBaseSnapshot()
      .then((snap) => {
        if (snap) {
          this._snapshotError = null;
        } else if (this.plugin.lastBaseSnapshotError) {
          this._snapshotError = formatHumanError(
            this.plugin.lastBaseSnapshotError
          );
        }
      })
      .catch((err: unknown) => {
        this._snapshotError = formatHumanError(err);
      })
      .finally(() => {
        this._loadingSnapshot = false;
        this._scheduleRender();
      });
  }

  private _handleStateChanged(payload?: StateChangedPayload): void {
    const changed = Array.isArray(payload?.changedKeys)
      ? payload!.changedKeys.filter(Boolean)
      : [];
    if (payload?.progressOnly) {
      // Background progress ticks only touch live activity/status affordances;
      // they must never rebuild the table or other views.
      if (changed.length > 0) {
        if (this._viewMode === "cards") {
          this._patchChangedCards(changed);
        } else {
          this._patchChangedRows(changed);
        }
      }
      if (
        this._sidePeek?.isOpen() &&
        this._sidePeekKey &&
        (changed.length === 0 || changed.includes(this._sidePeekKey))
      ) {
        this._refreshOpenSidePeek();
      }
      this._renderActivityStrip(this._lastRawItems);
      return;
    }
    if (payload?.assetsChanged !== false) {
      // GAP-BASE-04: Reload _orgTree (coalesced via _orgLoading/_orgReloadQueued)
      // so external org mutations from Orb/MCP/CLI/other panes sync immediately.
      this._loadOrgTree();
    }
    if (changed.length > 0) {
      if (
        this._sidePeek?.isOpen() &&
        this._sidePeekKey &&
        changed.includes(this._sidePeekKey)
      ) {
        this._refreshOpenSidePeek();
      }
      if (this._viewMode === "cards") {
        if (
          this._shellMounted &&
          this._cardsWrapEl &&
          this._cardsWrapEl.isConnected
        ) {
          if (this._patchChangedCards(changed)) {
            this._renderActivityStrip(this._lastRawItems);
            return;
          }
        }
      } else if (
        this._shellMounted &&
        this._tbodyEl &&
        this._tbodyEl.isConnected
      ) {
        if (this._patchChangedRows(changed)) {
          this._renderActivityStrip(this._lastRawItems);
          return;
        }
      }
      const rows = this.plugin.getBaseSnapshotCache()?.rows ?? {};
      const allKnown = changed.every((k) => Boolean(rows[k]));
      const visibleKeys = new Set(
        this._currentFlatItems.map((it) => it.row.zotero_key)
      );
      const filters = this._getFilters();
      const anyNewlyVisible = changed.some(
        (k) =>
          !visibleKeys.has(k) &&
          Boolean(rows[k]) &&
          this._matchesFilters(rows[k], filters)
      );
      if (
        !anyNewlyVisible &&
        allKnown &&
        Object.keys(rows).length === this._renderedSnapshotKeyCount
      ) {
        // Rows hidden by the current filter or not yet mounted do not justify
        // a full rebuild.
        this._renderActivityStrip(this._lastRawItems);
        return;
      }
      this._scheduleRender();
      return;
    }
    if (payload?.assetsChanged === false) {
      this._renderActivityStrip(this._lastRawItems);
      this._refreshOpenSidePeek();
      return;
    }
    // When snapshot row count is unchanged (e.g. post-OCR asset publication
    // without explicit changedKeys), diff against mounted rows/cards and patch in place.
    const snapshotRows = this.plugin.getBaseSnapshotCache()?.rows;
    const bodyConnected =
      this._viewMode === "cards"
        ? Boolean(this._cardsWrapEl && this._cardsWrapEl.isConnected)
        : Boolean(this._tbodyEl && this._tbodyEl.isConnected);
    if (
      snapshotRows &&
      this._shellMounted &&
      bodyConnected &&
      Object.keys(snapshotRows).length === this._renderedSnapshotKeyCount &&
      this._lastRawItems.length > 0
    ) {
      const filters = this._getFilters();
      const inferredChanged: string[] = [];
      let needsFull = false;
      for (const item of this._lastRawItems) {
        const key = item.row.zotero_key;
        const fresh = snapshotRows[key];
        if (!fresh) {
          needsFull = true;
          break;
        }
        if (this._rowNeedsFullRender(item.row, fresh, filters)) {
          needsFull = true;
          break;
        }
        if (
          item.row.ocr_status !== fresh.ocr_status ||
          item.row.index_status !== fresh.index_status ||
          item.row.valid_vector_count !== fresh.valid_vector_count ||
          item.row.deep_reading_status !== fresh.deep_reading_status ||
          item.row.needs_diagnostic !== fresh.needs_diagnostic ||
          item.row.user_ann_count !== fresh.user_ann_count ||
          item.row.agent_ann_count !== fresh.agent_ann_count ||
          item.row.memory_facet_count !== fresh.memory_facet_count
        ) {
          inferredChanged.push(key);
        }
      }
      if (!needsFull) {
        if (inferredChanged.length > 0) {
          if (this._viewMode === "cards") {
            this._patchChangedCards(inferredChanged);
          } else {
            this._patchChangedRows(inferredChanged);
          }
        }
        this._refreshOpenSidePeek();
        this._renderActivityStrip(this._lastRawItems);
        return;
      }
    }
    this._refreshOpenSidePeek();
    this._scheduleRender();
  }

  private _patchChangedCards(changedKeys: string[]): boolean {
    const wrap = this._cardsWrapEl;
    if (!wrap) return false;
    const snapshot = this.plugin.getBaseSnapshotCache();
    const rowsByKey = snapshot?.rows;
    if (!rowsByKey) return false;
    const filters = this._getFilters();
    const showCheckboxes = this.config?.get?.("show_checkboxes") !== false;
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    let patchedAny = false;
    let touchedSelected = false;
    let needsFullRender = false;
    for (const key of changedKeys) {
      const fresh = rowsByKey[key];
      if (!fresh) continue;
      const rawItem = this._lastRawItems.find(
        (it) => it.row.zotero_key === key
      );
      if (rawItem) rawItem.row = fresh;
      const flatIdx = this._currentFlatItems.findIndex(
        (it) => it.row.zotero_key === key
      );
      const flatItem =
        flatIdx >= 0 ? this._currentFlatItems[flatIdx] : undefined;
      const previousRow = flatItem?.row;
      if (flatItem) flatItem.row = fresh;
      if (this._selectedKeys.has(key)) touchedSelected = true;
      if (
        previousRow &&
        this._rowNeedsFullRender(previousRow, fresh, filters)
      ) {
        needsFullRender = true;
      }
      const escKey = CSS?.escape ? CSS.escape(key) : key.replace(/"/g, '\\"');
      const cardEl = wrap.querySelector<HTMLElement>(
        `.pf-paper-card[data-paper-key="${escKey}"]`
      );
      if (!cardEl) {
        if (flatItem) patchedAny = true;
        continue;
      }
      const nextCard = this._buildPaperCard(
        fresh,
        flatIdx >= 0
          ? flatIdx
          : Number(cardEl.getAttribute("data-flat-idx") ?? "0"),
        this._currentFlatItems,
        showCheckboxes,
        isZh
      );
      cardEl.replaceWith(nextCard);
      patchedAny = true;
    }
    if (needsFullRender) {
      this._scheduleRender();
    }
    if (
      touchedSelected &&
      this._selectionSlotEl &&
      this._selectedKeys.size > 0
    ) {
      this._renderSelectionBar(this._selectionSlotEl, this._currentFlatItems);
    }
    return patchedAny;
  }

  private _patchChangedRows(changedKeys: string[]): boolean {
    const tbody = this._tbodyEl;
    if (!tbody) return false;
    const snapshot = this.plugin.getBaseSnapshotCache();
    const rowsByKey = snapshot?.rows;
    if (!rowsByKey) return false;
    const filters = this._getFilters();
    let patchedAny = false;
    let touchedSelected = false;
    for (const key of changedKeys) {
      const fresh = rowsByKey[key];
      if (!fresh) continue;
      const rawItem =
        this._rawItemByKey.get(key) ??
        this._lastRawItems.find((it) => it.row.zotero_key === key);
      if (rawItem) rawItem.row = fresh;
      const flatItem =
        this._flatItemByKey.get(key) ??
        this._currentFlatItems.find((it) => it.row.zotero_key === key);
      const previousRow = flatItem?.row;
      if (flatItem) flatItem.row = fresh;
      if (this._selectedKeys.has(key)) touchedSelected = true;
      const tr =
        this._rowElByKey.get(key) ??
        tbody.querySelector<HTMLTableRowElement>(
          `tr.pf-base-row[data-paper-key="${CSS?.escape ? CSS.escape(key) : key.replace(/"/g, '\\"')}"]`
        );
      if (!tr) {
        if (flatItem) patchedAny = true;
        continue;
      }
      const statusCell = tr.querySelector<HTMLElement>(
        "td.pf-base-cell-ocr_status"
      );
      if (statusCell) {
        statusCell.textContent = "";
        this._renderStatusBadge(statusCell, fresh);
        patchedAny = true;
      }
      const annCell = tr.querySelector<HTMLElement>(
        "td.pf-base-cell-annotations"
      );
      if (annCell) {
        const totalAnns =
          (fresh.user_ann_count || 0) + (fresh.agent_ann_count || 0);
        const memCount = fresh.memory_facet_count || 0;
        const parts: string[] = [];
        if (totalAnns > 0)
          parts.push(
            t("base_count_annotations").replace("{n}", String(totalAnns))
          );
        if (memCount > 0)
          parts.push(t("base_count_memory").replace("{n}", String(memCount)));
        annCell.textContent = parts.length > 0 ? parts.join(" · ") : "—";
        annCell.classList.toggle("pf-base-muted", parts.length === 0);
        patchedAny = true;
      }
      if (
        previousRow &&
        this._rowNeedsFullRender(previousRow, fresh, filters)
      ) {
        this._scheduleRender();
      }
    }
    if (
      touchedSelected &&
      this._selectionSlotEl &&
      this._selectedKeys.size > 0
    ) {
      this._renderSelectionBar(this._selectionSlotEl, this._currentFlatItems);
    }
    return patchedAny;
  }

  private _rowNeedsFullRender(
    previous: BasePaperRowDto,
    next: BasePaperRowDto,
    filters: BaseFilterState
  ): boolean {
    if (this._hasActiveFilters(filters)) {
      const was = this._matchesFilters(previous, filters);
      const now = this._matchesFilters(next, filters);
      if (was !== now) return true;
    }
    const fields: Array<keyof BasePaperRowDto> = [
      "title",
      "first_author",
      "year",
      "journal",
      "impact_factor",
      "impact_factor_source",
      "journal_partition",
      "domain",
      "has_pdf",
      "main_note_path",
      "pdf_path",
      "zotero_out_of_scope",
    ];
    for (const field of fields) {
      if (previous[field] !== next[field]) return true;
    }
    if (
      (previous as { pdf_file_missing?: boolean }).pdf_file_missing !==
      (next as { pdf_file_missing?: boolean }).pdf_file_missing
    ) {
      return true;
    }
    if (
      !sameStringArray(previous.projects, next.projects) ||
      !sameStringArray(previous.org_folder_ids, next.org_folder_ids) ||
      !sameStringArray(previous.collections, next.collections) ||
      !sameStringArray(
        previous.out_of_scope_collections,
        next.out_of_scope_collections
      )
    ) {
      return true;
    }
    return false;
  }

  onunload(): void {
    if (this._searchDebounceTimer) {
      clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = null;
    }
    if (this._renderCoalesceTimer !== null) {
      clearTimeout(this._renderCoalesceTimer);
      this._renderCoalesceTimer = null;
    }
    if (this._saveViewStateTimer !== null) {
      clearTimeout(this._saveViewStateTimer);
      this._saveViewStateTimer = null;
      this._flushSaveBaseViewState();
    }
    if (
      this._virtualRafId !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(this._virtualRafId);
      this._virtualRafId = null;
    }
    if (
      this._sidebarScrollRafId !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(this._sidebarScrollRafId);
      this._sidebarScrollRafId = null;
    }
    this._restoringSidebarScroll = false;
    this._orgReloadQueued = false;
    if (this._tableWrapEl && this._tableScrollHandler) {
      this._tableWrapEl.removeEventListener("scroll", this._tableScrollHandler);
    }
    this._tableScrollHandler = null;
    this._activeResizeCleanup?.();
    this._activeResizeCleanup = null;
    this._mainPaneResizeObserver?.disconnect();
    this._mainPaneResizeObserver = null;
    if (this._dragExpandTimer !== null) {
      clearTimeout(this._dragExpandTimer);
      this._dragExpandTimer = null;
    }
    if (this._dragCardExpandTimer !== null) {
      clearTimeout(this._dragCardExpandTimer);
      this._dragCardExpandTimer = null;
    }
    this._dragAutoExpandedSidebar = false;
    this._dragDropped = false;
    this._closeDockPopover();
    this._closeZcolPopover();
    this.plugin.layerStack?.unregister("pf-base-filterbar-picker");
    this.plugin.layerStack?.unregister("pf-org-inline-folder");
    this.plugin.layerStack?.unregister("pf-org-delete-confirm");
    this.containerEl?.querySelector(".pf-org-confirm-backdrop")?.remove();
    this._sidePeek?.destroy();
    this._sidePeek = null;
    this._sidePeekKey = null;
    this.containerEl?.classList.remove("is-sidepeek-open");
    this._disconnectLoadMoreObserver();
    this._resetRenderedRowMaps();
    this._rawItemByKey.clear();
    this._flatItemByKey.clear();
    this._lastGroupCache = null;
    this._lastHeaderSig = "";
    this._shellMounted = false;
    const app = this.app ?? this.plugin.app;
    const ws = app?.workspace as unknown as {
      offref?: (ref: obsidian.EventRef) => void;
    };
    if (this._stateRef && typeof ws?.offref === "function") {
      ws.offref(this._stateRef);
    }
    this._stateRef = null;
    if (this._focusFilterRef && typeof ws?.offref === "function") {
      ws.offref(this._focusFilterRef);
    }
    this._focusFilterRef = null;
  }

  private _scheduleRender(): void {
    const root = this.containerEl;
    if (!root) return;
    if (!root.isConnected) {
      this.render();
      return;
    }
    if (this._renderCoalesceTimer !== null) return;
    this._renderCoalesceTimer = setTimeout(() => {
      this._renderCoalesceTimer = null;
      if (this.containerEl?.isConnected) this.render();
    }, 80);
  }

  private _dataRenderSig(): string {
    const raw = this.data as unknown as
      | { data?: unknown[]; groupedData?: unknown[] }
      | undefined;
    const entries = Array.isArray(raw?.data) ? raw.data.length : 0;
    const groups = Array.isArray(raw?.groupedData) ? raw.groupedData.length : 0;
    const snapshot = this.plugin.getBaseSnapshotCache();
    return `${entries}:${groups}:${snapshot?.seq ?? ""}:${snapshot?.updated_at ?? ""}`;
  }

  onDataUpdated(): void {
    if (
      !this.plugin.getBaseSnapshotCache() &&
      !this._loadingSnapshot &&
      !this._snapshotError &&
      !this.plugin.lastBaseSnapshotError
    ) {
      this._loadBaseSnapshot();
    }
    if (
      this._shellMounted &&
      this.data === this._lastHandledDataRef &&
      this._dataRenderSig() === this._lastHandledDataSig
    ) {
      return;
    }
    this._scheduleRender();
  }

  private _disconnectLoadMoreObserver(): void {
    if (this._loadMoreObserver) {
      this._loadMoreObserver.disconnect();
      this._loadMoreObserver = null;
    }
  }

  private _collectGroups(snapshot: BaseTableSnapshotDto | null): RenderGroup[] {
    const rowsByKey = snapshot?.rows ?? {};
    const pathIndex = getPathIndex(snapshot);
    const grouped = this.data?.groupedData;
    const groupHasKey = (g: unknown): boolean => {
      if (!g || typeof g !== "object") return false;
      const obj = g as { hasKey?: unknown; key?: unknown };
      if (typeof obj.hasKey === "function") return Boolean(obj.hasKey());
      if (typeof obj.hasKey === "boolean") return obj.hasKey;
      return Boolean(obj.key);
    };
    if (
      Array.isArray(grouped) &&
      grouped.length > 0 &&
      (grouped.length > 1 || groupHasKey(grouped[0]))
    ) {
      const seen = new Set<string>();
      const out: RenderGroup[] = [];
      for (const grp of grouped) {
        const items: RenderItem[] = [];
        for (const entry of grp.entries ?? []) {
          const resolved = resolveRowForEntry(entry, rowsByKey, pathIndex);
          if (!isAllowedBaseEntry(entry, resolved !== null)) continue;
          const matched = resolved ?? stubRowForEntry(entry, snapshot);
          if (matched && !seen.has(matched.zotero_key)) {
            seen.add(matched.zotero_key);
            items.push({ row: matched, entry });
          }
        }
        if (items.length > 0) {
          const rawKey = groupHasKey(grp) ? readValueString(grp.key) : "";
          out.push({
            groupLabel: rawKey || t("base_ungrouped"),
            items,
          });
        }
      }
      return out;
    }

    const entries = this.data?.data;
    if (Array.isArray(entries)) {
      const items: RenderItem[] = [];
      const seen = new Set<string>();
      for (const entry of entries) {
        const resolved = resolveRowForEntry(entry, rowsByKey, pathIndex);
        if (!isAllowedBaseEntry(entry, resolved !== null)) continue;
        const matched = resolved ?? stubRowForEntry(entry, snapshot);
        if (matched && !seen.has(matched.zotero_key)) {
          seen.add(matched.zotero_key);
          items.push({ row: matched, entry });
        }
      }
      return items.length > 0 ? [{ groupLabel: null, items }] : [];
    }

    const items = Object.values(rowsByKey).map((row) => ({ row }));
    return items.length > 0 ? [{ groupLabel: null, items }] : [];
  }

  private _resolveColumns(rawItems?: RenderItem[]): ColumnSpec[] {
    const showAnnotationsCfg = this.config?.get?.("show_annotations");
    const showProjectsCfg = this.config?.get?.("show_projects");
    const showAnnotations = showAnnotationsCfg !== false;
    const rawOrder =
      this.config?.getOrder?.() ??
      (Array.isArray(this.config?.get?.("order"))
        ? (this.config?.get?.("order") as obsidian.BasesPropertyId[])
        : undefined);
    const hasUserOrder = Array.isArray(rawOrder) && rawOrder.length > 0;
    const pool = rawItems ?? this._lastRawItems;
    const distinctDomains = new Set(
      pool.map((it) => String(it.row.domain || "").trim()).filter(Boolean)
    );
    const hideRedundantSingleDomain =
      !hasUserOrder && pool.length >= 2 && distinctDomains.size === 1;
    const hasAnyJournal = pool.some(
      (it) => String(it.row.journal || "").trim().length > 0
    );
    const hasAnyImpactFactor = pool.some(
      (it) =>
        String(it.row.impact_factor || "").trim().length > 0 ||
        String(it.row.journal_partition || "").trim().length > 0
    );
    const hideEmptyJournal =
      !hasUserOrder && pool.length >= 2 && !hasAnyJournal;
    const hideEmptyImpactFactor =
      !hasUserOrder && pool.length >= 2 && !hasAnyImpactFactor;
    const hasProjects = (this._orgTree?.folders.length ?? 0) > 0;
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const fallbackOrder: obsidian.BasesPropertyId[] = [
      "note.title",
      "note.first_author",
      "note.year",
      ...(hideEmptyJournal
        ? []
        : (["note.journal"] as obsidian.BasesPropertyId[])),
      ...(hideEmptyImpactFactor
        ? []
        : (["note.impact_factor"] as obsidian.BasesPropertyId[])),
      ...(hasProjects && showProjectsCfg !== false
        ? (["note.projects"] as obsidian.BasesPropertyId[])
        : []),
      ...(hideRedundantSingleDomain
        ? []
        : (["note.domain"] as obsidian.BasesPropertyId[])),
      ...(showAnnotations
        ? (["note.annotations"] as obsidian.BasesPropertyId[])
        : []),
      "note.ocr_status",
    ];
    const order = hasUserOrder ? [...rawOrder] : fallbackOrder;

    // Only strip legacy queue flags when using default fallback order; respect explicit user selection.
    const filtered = hasUserOrder
      ? order
      : order.filter((propId) => {
          const clean = String(propId).replace(/^(note|file|formula)\./, "");
          return (
            clean !== "do_ocr" &&
            clean !== "analyze" &&
            clean !== "zotero_key" &&
            clean !== "pdf_path"
          );
        });

    // Only auto-insert `projects` when user actually has project folders (GAP-BASE-14)
    // or explicitly enabled `show_projects: true`.
    const shouldAutoInsertProjects =
      showProjectsCfg === true ||
      (!hasUserOrder && showProjectsCfg !== false && hasProjects);
    if (
      shouldAutoInsertProjects &&
      !filtered.some(
        (id) => String(id).replace(/^(note|file|formula)\./, "") === "projects"
      )
    ) {
      const insertIdx = filtered.findIndex((id) => {
        const clean = String(id).replace(/^(note|file|formula)\./, "");
        return clean === "annotations" || clean === "ocr_status";
      });
      if (insertIdx >= 0) {
        filtered.splice(
          insertIdx,
          0,
          "note.projects" as obsidian.BasesPropertyId
        );
      } else {
        filtered.push("note.projects" as obsidian.BasesPropertyId);
      }
    }

    // Only auto-insert `annotations` when not explicitly omitted by user column config
    // (either default fallback order with show_annotations !== false, or explicit `show_annotations: true`).
    const shouldAutoInsertAnnotations =
      showAnnotationsCfg === true || (!hasUserOrder && showAnnotations);
    if (
      shouldAutoInsertAnnotations &&
      !filtered.some(
        (id) =>
          String(id).replace(/^(note|file|formula)\./, "") === "annotations"
      )
    ) {
      const statusIdx = filtered.findIndex(
        (id) =>
          String(id).replace(/^(note|file|formula)\./, "") === "ocr_status"
      );
      if (statusIdx >= 0) {
        filtered.splice(
          statusIdx,
          0,
          "note.annotations" as obsidian.BasesPropertyId
        );
      } else {
        filtered.push("note.annotations" as obsidian.BasesPropertyId);
      }
    }

    const specs: ColumnSpec[] = [];
    const seenKey = new Set<string>();
    for (const propId of filtered) {
      const str = String(propId);
      const clean =
        str === "file.name"
          ? "title"
          : str.replace(/^(note|file|formula)\./, "");
      if (seenKey.has(clean)) continue;
      seenKey.add(clean);
      const cfgName = this.config?.getDisplayName?.(propId)?.trim() ?? "";
      const hasExplicitAlias =
        cfgName.length > 0 &&
        cfgName !== clean &&
        cfgName !== str &&
        !(str === "file.name" && cfgName.toLowerCase() === "name");
      const display = hasExplicitAlias
        ? cfgName
        : defaultColumnLabel(str, isZh) ||
          defaultColumnLabel(clean, isZh) ||
          cfgName ||
          clean;
      specs.push({
        id: propId,
        key: clean,
        label: display,
        numeric: NUMERIC_COLUMNS.has(clean),
      });
    }
    return specs;
  }

  private _deriveIndexStatus(row: BasePaperRowDto): string {
    const rawOcr = row.ocr_status || "pending";
    if (row.index_status) {
      return row.index_status;
    }
    if (rawOcr === "failed" || rawOcr === "done_incomplete") {
      return "needs_repair";
    }
    if (rawOcr === "processing" || rawOcr === "queued") {
      return "indexing";
    }
    if (rawOcr === "nopdf") {
      return "no_pdf";
    }
    if (rawOcr === "done") {
      return (row.valid_vector_count ?? 0) > 0
        ? "indexed"
        : "indexed_text_only";
    }
    return this._isRowMissingPdf(row) ? "no_pdf" : "pdf_only";
  }

  private _triggerFetchPdfForRow(row: BasePaperRowDto): void {
    const appRef = this.app ?? this.plugin.app;
    let query = "";
    const rowDoi = String(row.doi || "").trim();
    const rowPmid = String((row as { pmid?: string }).pmid || "").trim();
    if (rowDoi) query = rowDoi;
    else if (rowPmid) query = `PMID:${rowPmid}`;
    if (!query && row.main_note_path) {
      try {
        const f = appRef?.vault?.getAbstractFileByPath?.(row.main_note_path);
        const fm = f
          ? (
              appRef?.metadataCache as unknown as {
                getFileCache?: (
                  file: unknown
                ) => { frontmatter?: Record<string, unknown> } | null;
              }
            )?.getFileCache?.(f)?.frontmatter
          : null;
        const doi = String(fm?.doi ?? "").trim();
        const pmid = String(fm?.pmid ?? "").trim();
        if (doi) query = doi;
        else if (pmid) query = `PMID:${pmid}`;
      } catch {
        // Fall back to row title
      }
    }
    if (!query) query = (row.title || "").trim() || row.zotero_key;
    const ws = appRef?.workspace as unknown as {
      trigger?: (name: string, payload?: unknown) => void;
    };
    ws?.trigger?.("paperforge:open-orb-tool", {
      tool: "fetch",
      orgFolderId: this._getFilters().orgFolderId || null,
      prefillQueries: [query],
      autoSubmit: true,
      targetZoteroKey: row.zotero_key,
    });
  }

  private _triggerStatusNextAction(
    row: BasePaperRowDto,
    derived: string
  ): void {
    if (derived === "no_pdf") {
      this._triggerFetchPdfForRow(row);
      return;
    }
    if (derived === "pdf_only") {
      void this.plugin.requestOcrRun({
        kind: "papers",
        keys: [row.zotero_key],
      });
      return;
    }
    if (derived === "needs_repair") {
      this.plugin.openOcrDiagnostic(row.zotero_key);
      return;
    }
    if (derived === "indexed_text_only") {
      if (this.plugin.requestIndexRun) {
        void this.plugin.requestIndexRun({
          kind: "papers",
          keys: [row.zotero_key],
        });
        return;
      }
      void this.plugin.getClient().daemonTriggerAutoEmbed?.();
      return;
    }
    if (derived === "indexing") {
      const ws = (this.app ?? this.plugin.app)?.workspace as unknown as {
        trigger?: (name: string, payload?: unknown) => void;
      };
      ws?.trigger?.("paperforge:open-orb-tool", { tool: "queue" });
      return;
    }
    // `indexed` (or deep-done): open read-only healthy diagnostics
    this.plugin.openOcrDiagnostic(row.zotero_key);
  }

  private _renderStatusBadge(cell: HTMLElement, row: BasePaperRowDto): void {
    const lang = getActiveLang(this.app ?? this.plugin.app);
    const isZh = lang === "zh";
    const mkStatusBtn = (
      parent: HTMLElement,
      opts: {
        cls: string;
        icon: PfIconName;
        label: string;
        actionKey: string;
        title: string;
        testid?: string;
        onClick: () => void;
      }
    ): HTMLButtonElement => {
      const attr: Record<string, string> = {
        type: "button",
        title: opts.title,
        "data-pf-status-action": opts.actionKey,
      };
      if (opts.testid) attr["data-pf-testid"] = opts.testid;
      const btn = mkEl(parent, "button", {
        cls: `pf-badge-outline is-clickable ${opts.cls}`,
        attr,
      });
      appendPfIcon(btn, opts.icon, 11, "pf-badge-ico");
      btn.appendChild(
        (btn.ownerDocument || document).createTextNode(opts.label)
      );
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        opts.onClick();
      });
      return btn;
    };

    if (this.plugin.isOcrRunningForKey(row.zotero_key)) {
      const prog = this.plugin._ocrProgress;
      const pctLabel =
        prog && prog.total > 0 ? ` ${prog.current}/${prog.total}` : "";
      mkStatusBtn(cell, {
        cls: "is-running pf-tnum",
        icon: "refresh-cw",
        label: `${formatBaseCanonicalStatusLabel("indexing", lang)}${pctLabel}`,
        actionKey: "indexing",
        title: isZh ? "点击查看任务队列" : "Click to open activity queue",
        testid: "base-status-indexing",
        onClick: () => this._triggerStatusNextAction(row, "indexing"),
      });
      return;
    }

    const rawOcr = row.ocr_status || "pending";
    const derived = this._deriveIndexStatus(row);

    const stack = mkEl(cell, "span", {
      cls: "pf-base-status-stack pf-base-status-singleline",
    });
    const isDeepDone =
      row.deep_reading_status === "done" ||
      row.deep_reading_status === "complete";
    const needsRepair =
      derived === "needs_repair" ||
      rawOcr === "failed" ||
      rawOcr === "done_incomplete";

    if (needsRepair) {
      const isFail = rawOcr === "failed";
      mkStatusBtn(stack, {
        cls: isFail ? "is-fail" : "is-warn",
        icon: "alert-triangle",
        label: formatBaseCanonicalStatusLabel("needs_repair", lang),
        actionKey: "needs_repair",
        title: t("base_status_diag_tip"),
        testid: "base-status-diag",
        onClick: () => this._triggerStatusNextAction(row, "needs_repair"),
      });
      return;
    }

    // Keep row height strictly 34px (matching VIRTUAL_EST_ROW_H):
    // Deep-read supersedes indexed into one crisp single-line pill with full tooltip.
    if (isDeepDone) {
      const idxText =
        derived === "indexed"
          ? formatBaseCanonicalStatusLabel("indexed", lang)
          : derived === "indexed_text_only"
            ? formatBaseCanonicalStatusLabel("indexed_text_only", lang)
            : "";
      const deepLabel = t("base_status_deep_done");
      mkStatusBtn(stack, {
        cls: "is-deep",
        icon: "sparkles",
        label: deepLabel,
        actionKey:
          derived === "indexed_text_only" ? "indexed_text_only" : "indexed",
        title: idxText ? `${idxText} · ${deepLabel}` : deepLabel,
        testid: "base-status-deep-pill",
        onClick: () =>
          this._triggerStatusNextAction(
            row,
            derived === "indexed_text_only" ? "indexed_text_only" : "indexed"
          ),
      });
      return;
    }

    if (derived === "indexed") {
      mkStatusBtn(stack, {
        cls: "is-done",
        icon: "check-circle",
        label: formatBaseCanonicalStatusLabel("indexed", lang),
        actionKey: "indexed",
        title: isZh ? "点击查看解析诊断" : "Click to view parse diagnostics",
        testid: "base-status-indexed",
        onClick: () => this._triggerStatusNextAction(row, "indexed"),
      });
    } else if (derived === "indexed_text_only") {
      mkStatusBtn(stack, {
        cls: "is-info",
        icon: "check",
        label: formatBaseCanonicalStatusLabel("indexed_text_only", lang),
        actionKey: "indexed_text_only",
        title: isZh ? "点击补全语义向量" : "Click to build semantic vectors",
        testid: "base-status-ocr-only",
        onClick: () => this._triggerStatusNextAction(row, "indexed_text_only"),
      });
    } else if (derived === "indexing") {
      mkStatusBtn(stack, {
        cls: "is-running",
        icon: "refresh-cw",
        label: formatBaseCanonicalStatusLabel("indexing", lang),
        actionKey: "indexing",
        title: isZh ? "点击查看任务队列" : "Click to open activity queue",
        testid: "base-status-indexing",
        onClick: () => this._triggerStatusNextAction(row, "indexing"),
      });
    } else if (derived === "no_pdf") {
      mkStatusBtn(stack, {
        cls: "is-warn is-muted",
        icon: "alert-triangle",
        label: formatBaseCanonicalStatusLabel("no_pdf", lang),
        actionKey: "no_pdf",
        title: isZh ? "点击抓取原文 PDF" : "Click to fetch PDF",
        testid: "base-status-no-pdf",
        onClick: () => this._triggerStatusNextAction(row, "no_pdf"),
      });
    } else {
      mkStatusBtn(stack, {
        cls: "is-pending",
        icon: "file-text",
        label: formatBaseCanonicalStatusLabel("pdf_only", lang),
        actionKey: "pdf_only",
        title: isZh ? "点击解析全文" : "Click to parse full text",
        testid: "base-status-pdf-only",
        onClick: () => this._triggerStatusNextAction(row, "pdf_only"),
      });
    }
  }

  private _formatStatusFilterLabel(status: string, isZh: boolean): string {
    const lang = isZh ? "zh" : "en";
    switch (status) {
      case "needs_repair":
      case "ocr_only":
      case "indexed_text_only":
      case "no_pdf":
      case "nopdf":
      case "pending":
      case "pdf_only":
      case "indexing":
      case "processing":
      case "queued":
      case "indexed":
      case "done":
        return formatBaseCanonicalStatusLabel(status, lang);
      case "deep_done":
        return (
          t("base_filter_status_deep_done") || (isZh ? "已精读" : "Deep Read")
        );
      default:
        return status;
    }
  }

  private _formatYearFilterLabel(year: string, isZh: boolean): string {
    if (year === "3y") return isZh ? "近 3 年" : "Last 3 yrs";
    if (year === "5y") return isZh ? "近 5 年" : "Last 5 yrs";
    if (year === "1y") return isZh ? "近 1 年" : "Last 1 yr";
    return year;
  }

  private _syncKitFilterStateFromBase(f: BaseFilterState): void {
    const nextActive: Array<{ fieldKey: string; value: string }> = [];
    if (f.quartile)
      nextActive.push({ fieldKey: "quartile", value: f.quartile });
    if (f.casZone) nextActive.push({ fieldKey: "casZone", value: f.casZone });
    if (f.year) nextActive.push({ fieldKey: "year", value: f.year });
    if (f.minIf && f.minIf > 0) {
      nextActive.push({ fieldKey: "minIf", value: String(f.minIf) });
    }
    if (f.status && f.status !== "all") {
      nextActive.push({ fieldKey: "status", value: f.status });
    }
    if (f.hasPdfOnly) {
      nextActive.push({ fieldKey: "hasPdfOnly", value: "true" });
    }
    if (f.domain) nextActive.push({ fieldKey: "domain", value: f.domain });
    if (f.hasAnnotations) {
      nextActive.push({ fieldKey: "annotations", value: "has" });
    }
    this._kitFilterState.query = f.query || "";
    this._kitFilterState.active = nextActive;
  }

  private _renderKitFilterBar(
    host: HTMLElement,
    rawItems: RenderItem[],
    filters: BaseFilterState
  ): void {
    host.textContent = "";
    this._syncKitFilterStateFromBase(filters);
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";

    const distinctYears = Array.from(
      new Set(
        rawItems
          .map((it) => String(it.row.year || "").trim())
          .filter((y) => /^\d{4}$/.test(y))
      )
    )
      .sort((a, b) => Number(b) - Number(a))
      .slice(0, 6);

    const distinctDomains = Array.from(
      new Set(rawItems.map((it) => it.row.domain).filter(Boolean))
    ).sort();

    // Pure JCR Q1-Q4 and pure CAS 1区-4区 (never fragmented compound strings!)
    const fields: FilterField[] = [
      {
        key: "quartile",
        label: isZh ? "JCR 分区" : "JCR Quartile",
        options: [
          { value: "Q1", label: "Q1" },
          { value: "Q2", label: "Q2" },
          { value: "Q3", label: "Q3" },
          { value: "Q4", label: "Q4" },
        ],
      },
      {
        key: "casZone",
        label: isZh ? "中科院分区" : "CAS Zone",
        options: [
          { value: "1区", label: "1区" },
          { value: "2区", label: "2区" },
          { value: "3区", label: "3区" },
          { value: "4区", label: "4区" },
        ],
      },
      {
        key: "year",
        label: isZh ? "年份" : "Year",
        options: [
          { value: "3y", label: isZh ? "近 3 年" : "Last 3 yrs" },
          { value: "5y", label: isZh ? "近 5 年" : "Last 5 yrs" },
          ...distinctYears.map((y) => ({ value: y, label: y })),
        ],
      },
      {
        key: "minIf",
        label: "IF",
        options: [
          { value: "3", label: "IF ≥ 3" },
          { value: "5", label: "IF ≥ 5" },
          { value: "10", label: "IF ≥ 10" },
          { value: "20", label: "IF ≥ 20" },
        ],
      },
      {
        key: "status",
        label: isZh ? "状态" : "Status",
        options: [
          {
            value: "pending",
            label: this._formatStatusFilterLabel("pending", isZh),
          },
          {
            value: "ocr_only",
            label: this._formatStatusFilterLabel("ocr_only", isZh),
          },
          {
            value: "indexing",
            label: this._formatStatusFilterLabel("indexing", isZh),
          },
          {
            value: "indexed",
            label: this._formatStatusFilterLabel("indexed", isZh),
          },
          {
            value: "deep_done",
            label: this._formatStatusFilterLabel("deep_done", isZh),
          },
          {
            value: "needs_repair",
            label: this._formatStatusFilterLabel("needs_repair", isZh),
          },
          {
            value: "no_pdf",
            label: this._formatStatusFilterLabel("no_pdf", isZh),
          },
        ],
      },
      {
        key: "hasPdfOnly",
        label: isZh ? "PDF 附件" : "PDF",
        options: [{ value: "true", label: isZh ? "仅含 PDF" : "Has PDF Only" }],
      },
      ...(distinctDomains.length > 1
        ? [
            {
              key: "domain",
              label: isZh ? "学科" : "Domain",
              options: distinctDomains.map((d) => ({ value: d, label: d })),
            },
          ]
        : []),
      {
        key: "annotations",
        label: isZh ? "批注" : "Notes",
        options: [
          { value: "has", label: isZh ? "有批注或记忆" : "Has Notes / Memory" },
        ],
      },
    ];

    const kitEl = renderFilterBar(host, {
      state: this._kitFilterState,
      fields,
      hideSearch: true,
      hidePills: true,
      addButtonLabel: isZh ? "+ 筛选" : "+ Filter",
      layerStack: this.plugin.layerStack,
      layerId: "pf-base-filterbar-picker",
      onChange: () => {
        // Explicit single-select (radio) semantics per field, aligned with BaseFilterState
        const lastByField = new Map<string, string>();
        for (const entry of this._kitFilterState.active) {
          lastByField.set(entry.fieldKey, entry.value);
        }
        this._kitFilterState.active = Array.from(lastByField.entries()).map(
          ([fieldKey, value]) => ({ fieldKey, value })
        );
        const minIfStr = lastByField.get("minIf");
        this._updateFilters(
          {
            quartile: lastByField.get("quartile") || "",
            casZone: lastByField.get("casZone") || "",
            year: lastByField.get("year") || "",
            minIf: minIfStr ? Number(minIfStr) || 0 : 0,
            status: lastByField.get("status") || "all",
            hasPdfOnly: lastByField.get("hasPdfOnly") === "true",
            domain: lastByField.get("domain") || "",
            hasAnnotations: Boolean(lastByField.get("annotations")),
          },
          { preserveSearchFocus: true }
        );
        if (this._kitFilterHostEl) {
          this._renderKitFilterBar(
            this._kitFilterHostEl,
            this._lastRawItems,
            this._getFilters()
          );
        }
      },
    });
    kitEl.classList.add("pf-base-uikit-filterbar");
    kitEl.setAttribute("data-pf-testid", "base-uikit-filterbar");
  }

  private _renderBreadcrumb(
    el: HTMLElement,
    rawCount: number,
    matchedCount: number,
    filters: BaseFilterState
  ): void {
    el.textContent = "";
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    let parentText = "";
    let currentText = isZh ? "全部文献" : "All Papers";

    if (filters.orgFolderId && this._orgTree) {
      const f = this._orgTree.folders.find((x) => x.id === filters.orgFolderId);
      if (f) {
        const parts = (f.path || f.name).split("/").filter(Boolean);
        if (parts.length > 1) {
          parentText = parts.slice(0, -1).join(" / ");
          currentText = parts[parts.length - 1];
        } else {
          currentText = f.name;
        }
      }
    } else if (filters.collection) {
      const parts = filters.collection.split("/").filter(Boolean);
      parentText = parts.length > 1 ? parts.slice(0, -1).join(" / ") : "Zotero";
      currentText = parts[parts.length - 1] || filters.collection;
    } else if (filters.smartView === "inbox") {
      const inboxPool = this._getManagedInboxPoolName();
      currentText = isZh ? `收件箱 (${inboxPool})` : `Inbox (${inboxPool})`;
    } else if (filters.smartView === "uncategorized") {
      currentText = isZh ? "未归入项目" : "Unassigned";
    } else if (filters.smartView === "missing_pdf") {
      currentText = isZh ? "无 PDF" : "No PDF";
    }

    if (parentText) {
      mkEl(el, "span", { cls: "pf-bc-parent", text: parentText });
      mkEl(el, "span", { cls: "pf-bc-sep", text: "/" });
    }
    mkEl(el, "span", { cls: "pf-bc-current", text: currentText });
    mkEl(el, "span", { cls: "pf-bc-sep", text: "·" });
    const countLabel =
      this._hasFilterBarConditions(filters) && matchedCount !== rawCount
        ? isZh
          ? `${matchedCount} / ${rawCount} 篇`
          : `${matchedCount} / ${rawCount}`
        : isZh
          ? `${matchedCount} 篇`
          : `${matchedCount}`;
    mkEl(el, "span", { cls: "pf-bc-count pf-tnum", text: countLabel });
  }

  private _renderActiveFilterPills(
    el: HTMLElement,
    filters: BaseFilterState
  ): void {
    el.textContent = "";
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const extras: Array<{
      key: string;
      label: string;
      narrowOnly?: boolean;
      clear: () => void;
    }> = [];
    if (filters.quartile) {
      extras.push({
        key: "quartile",
        label: `JCR: ${filters.quartile}`,
        narrowOnly: filters.quartile === "Q1",
        clear: () => this._updateFilters({ quartile: "" }),
      });
    }
    if (filters.casZone) {
      extras.push({
        key: "casZone",
        label: `${isZh ? "中科院" : "CAS"}: ${filters.casZone}`,
        narrowOnly: filters.casZone === "1区",
        clear: () => this._updateFilters({ casZone: "" }),
      });
    }
    if (filters.hasPdfOnly) {
      extras.push({
        key: "hasPdfOnly",
        label: isZh ? "仅 PDF" : "PDF Only",
        narrowOnly: true,
        clear: () => this._updateFilters({ hasPdfOnly: false }),
      });
    }
    if (filters.year) {
      extras.push({
        key: "year",
        label: `${isZh ? "年份" : "Year"}: ${this._formatYearFilterLabel(filters.year, isZh)}`,
        clear: () => this._updateFilters({ year: "" }),
      });
    }
    if (filters.minIf && filters.minIf > 0) {
      extras.push({
        key: "minIf",
        label: `IF ≥ ${filters.minIf}`,
        clear: () => this._updateFilters({ minIf: 0 }),
      });
    }
    if (filters.status && filters.status !== "all") {
      extras.push({
        key: "status",
        label: `${isZh ? "状态" : "Status"}: ${this._formatStatusFilterLabel(filters.status, isZh)}`,
        clear: () => this._updateFilters({ status: "all" }),
      });
    }
    if (filters.domain) {
      extras.push({
        key: "domain",
        label: `${isZh ? "学科" : "Domain"}: ${filters.domain}`,
        clear: () => this._updateFilters({ domain: "" }),
      });
    }
    if (filters.hasAnnotations) {
      extras.push({
        key: "annotations",
        label: isZh ? "有批注或记忆" : "Has Notes",
        clear: () => this._updateFilters({ hasAnnotations: false }),
      });
    }
    for (const ex of extras) {
      const pill = mkEl(el, "button", {
        cls: `pf-kit-filterbar-pill${ex.narrowOnly ? " pf-kit-filterbar-pill--narrow-only" : ""}`,
        attr: {
          type: "button",
          "data-pf-filter-pill": ex.key,
          "aria-label": isZh
            ? `移除筛选：${ex.label}`
            : `Remove filter: ${ex.label}`,
        },
      });
      mkEl(pill, "span", { text: ex.label });
      const x = mkEl(pill, "span", { cls: "pf-kit-filterbar-pill-x" });
      setPfIcon(x, "x", 11);
      pill.addEventListener("click", ex.clear);
    }
  }

  private _updateFilterBarMeta(
    rawCount: number,
    matchedCount: number,
    filters: BaseFilterState
  ): void {
    if (this._breadcrumbEl) {
      this._renderBreadcrumb(
        this._breadcrumbEl,
        rawCount,
        matchedCount,
        filters
      );
    }
    if (this._projectFetchBtnEl) {
      this._projectFetchBtnEl.classList.toggle(
        "pf-is-hidden",
        !filters.orgFolderId
      );
    }
    if (this._sidebarExpandBtnEl) {
      this._sidebarExpandBtnEl.style.display = this._sidebarCollapsed
        ? ""
        : "none";
    }
    const q1On = filters.quartile === "Q1";
    const q1Btn = this._quickChipBtns.get("q1");
    if (q1Btn) {
      q1Btn.classList.toggle("is-active", q1On);
      q1Btn.setAttribute("aria-pressed", String(q1On));
    }
    const cas1On = filters.casZone === "1区";
    const cas1Btn = this._quickChipBtns.get("cas1");
    if (cas1Btn) {
      cas1Btn.classList.toggle("is-active", cas1On);
      cas1Btn.setAttribute("aria-pressed", String(cas1On));
    }
    const hasPdfOn = Boolean(filters.hasPdfOnly);
    const hasPdfBtn = this._quickChipBtns.get("has_pdf");
    if (hasPdfBtn) {
      hasPdfBtn.classList.toggle("is-active", hasPdfOn);
      hasPdfBtn.setAttribute("aria-pressed", String(hasPdfOn));
    }
    for (const [m, btn] of this._viewToggleBtns.entries()) {
      const on = m === this._viewMode;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-pressed", String(on));
    }
    if (this._filterResetBtnEl) {
      this._filterResetBtnEl.style.display = this._hasFilterBarConditions(
        filters
      )
        ? ""
        : "none";
    }
    if (this._activePillsEl) {
      this._renderActiveFilterPills(this._activePillsEl, filters);
    }
    if (this._kitFilterHostEl) {
      this._renderKitFilterBar(
        this._kitFilterHostEl,
        this._lastRawItems,
        filters
      );
    }
  }

  private _renderFilterBar(
    host: HTMLElement,
    rawItems: RenderItem[],
    matchedCount: number,
    filters: BaseFilterState
  ): void {
    const lang = getActiveLang(this.app ?? this.plugin.app);
    const isZh = lang === "zh";
    const sig = `${lang}`;
    if (
      this._searchInputEl &&
      host.contains(this._searchInputEl) &&
      sig === this._filterOptionSig
    ) {
      if (
        this._searchInputEl.ownerDocument?.activeElement !== this._searchInputEl
      ) {
        this._searchInputEl.value = filters.query || "";
      }
      this._updateFilterBarMeta(rawItems.length, matchedCount, filters);
      return;
    }

    this._filterOptionSig = sig;
    this._quickChipBtns.clear();
    this._viewToggleBtns.clear();
    host.textContent = "";

    const bar = mkEl(host, "div", {
      cls: "pf-base-filter-bar",
      attr: { "data-pf-testid": "base-filter-bar" },
    });

    const left = mkEl(bar, "div", { cls: "pf-topbar-left" });

    // Reopen sidebar button (shown when collapsed)
    const expandBtn = createPfIconBtn(left, {
      icon: "panel-left",
      label: isZh ? "展开文献整理侧栏" : "Expand Organizer Sidebar",
      size: 15,
      cls: "pf-org-expand-btn",
      testid: "org-sidebar-expand",
    });
    expandBtn.style.display = this._sidebarCollapsed ? "" : "none";
    expandBtn.addEventListener("click", () => this._setSidebarCollapsed(false));
    this._sidebarExpandBtnEl = expandBtn;

    this._breadcrumbEl = mkEl(left, "div", {
      cls: "pf-topbar-breadcrumb",
      attr: { "data-pf-testid": "base-breadcrumb" },
    });

    const projFetchBtn = mkEl(left, "button", {
      cls: `pf-base-project-fetch-btn${filters.orgFolderId ? "" : " pf-is-hidden"}`,
      text: isZh ? "+ 抓取文献" : "+ Fetch Paper",
      attr: {
        type: "button",
        "data-pf-testid": "base-fetch-into-project",
        title: isZh
          ? "抓取新文献并自动归入当前项目文件夹"
          : "Fetch papers directly into this project folder",
      },
    }) as HTMLButtonElement;
    projFetchBtn.addEventListener("click", () => {
      const ws = (this.app ?? this.plugin.app)?.workspace as unknown as {
        trigger?: (name: string, payload?: unknown) => void;
      };
      const activeFolderId = this._getFilters().orgFolderId || null;
      ws?.trigger?.("paperforge:open-orb-tool", {
        tool: "fetch",
        orgFolderId: activeFolderId,
      });
    });
    this._projectFetchBtnEl = projFetchBtn;

    mkEl(left, "span", { cls: "pf-topbar-vsep" });

    const chips = mkEl(left, "div", { cls: "pf-topbar-chips" });
    const addChip = (
      id: string,
      label: string,
      testid: string,
      onClick: () => void
    ) => {
      const btn = mkEl(chips, "button", {
        cls: "pf-topbar-chip",
        text: label,
        attr: { type: "button", "data-pf-testid": testid },
      });
      btn.addEventListener("click", onClick);
      this._quickChipBtns.set(id, btn);
    };
    addChip("q1", "Q1", "base-chip-q1", () => {
      const cur = this._getFilters();
      this._updateFilters(
        { quartile: cur.quartile === "Q1" ? "" : "Q1" },
        { preserveSearchFocus: true }
      );
    });
    addChip("cas1", isZh ? "1区" : "CAS 1", "base-chip-cas1", () => {
      const cur = this._getFilters();
      this._updateFilters(
        { casZone: cur.casZone === "1区" ? "" : "1区" },
        { preserveSearchFocus: true }
      );
    });
    addChip("has_pdf", isZh ? "仅 PDF" : "PDF Only", "base-chip-pdf", () => {
      const cur = this._getFilters();
      this._updateFilters(
        { hasPdfOnly: !cur.hasPdfOnly },
        { preserveSearchFocus: true }
      );
    });

    this._kitFilterHostEl = mkEl(chips, "div", { cls: "pf-base-kit-inline" });

    const reset = mkEl(chips, "button", {
      cls: "pf-btn pf-btn-ghost pf-base-filter-reset",
      text: t("base_filter_reset"),
      attr: { type: "button", "data-pf-testid": "base-filter-reset" },
    });
    this._filterResetBtnEl = reset;
    reset.addEventListener("click", () => {
      this._kitFilterState.query = "";
      this._kitFilterState.clearFilters();
      this.plugin.layerStack?.unregister("pf-base-filterbar-picker");
      this._updateFilters({
        query: "",
        domain: "",
        status: "all",
        minIf: 0,
        year: "",
        quartile: "",
        casZone: "",
        hasPdfOnly: false,
        hasAnnotations: false,
      });
    });

    const right = mkEl(bar, "div", { cls: "pf-topbar-right" });

    // Custom AsterLab Recessed Segmented Toggle [表格 | 卡片]
    const seg = mkEl(right, "div", {
      cls: "pf-seg-control",
      attr: { role: "group", "aria-label": isZh ? "视图切换" : "View Mode" },
    });
    const addModeBtn = (
      mode: "table" | "cards",
      icon: "list" | "layout-grid",
      label: string,
      testid: string
    ) => {
      const btn = mkEl(seg, "button", {
        cls: `pf-seg-item${this._viewMode === mode ? " is-active" : ""}`,
        attr: {
          type: "button",
          "aria-pressed": String(this._viewMode === mode),
          "data-pf-testid": testid,
        },
      });
      const ico = mkEl(btn, "span");
      setPfIcon(ico, icon, 13);
      mkEl(btn, "span", { text: label });
      btn.addEventListener("click", () => this._setViewMode(mode));
      this._viewToggleBtns.set(mode, btn);
    };
    addModeBtn(
      "table",
      "list",
      isZh ? "表格" : "Table",
      "base-view-mode-table"
    );
    addModeBtn(
      "cards",
      "layout-grid",
      isZh ? "卡片" : "Cards",
      "base-view-mode-cards"
    );

    // Recessed live search input (persistent DOM element — zero focus loss!)
    const searchWell = mkEl(right, "div", { cls: "pf-search-well" });
    const searchIco = mkEl(searchWell, "span");
    setPfIcon(searchIco, "search", 13);
    const searchInput = mkEl(searchWell, "input", {
      cls: "pf-base-filter-search",
      attr: {
        type: "search",
        placeholder: t("base_filter_search_placeholder"),
        "data-pf-testid": "base-filter-search",
      },
    }) as HTMLInputElement;
    this._searchInputEl = searchInput;
    searchInput.value = filters.query || "";
    searchInput.addEventListener("input", () => {
      if (this._searchDebounceTimer) clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = setTimeout(() => {
        this._searchDebounceTimer = null;
        this._updateFilters(
          { query: searchInput.value.trim() },
          { preserveSearchFocus: true }
        );
      }, 120);
    });
    searchInput.addEventListener("change", () => {
      if (this._searchDebounceTimer) {
        clearTimeout(this._searchDebounceTimer);
        this._searchDebounceTimer = null;
      }
      this._updateFilters(
        { query: searchInput.value.trim() },
        { preserveSearchFocus: true }
      );
    });
    searchInput.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        if (this._searchDebounceTimer) {
          clearTimeout(this._searchDebounceTimer);
          this._searchDebounceTimer = null;
        }
        this._updateFilters(
          { query: searchInput.value.trim() },
          { preserveSearchFocus: true }
        );
      }
    });

    this._activePillsEl = mkEl(host, "div", { cls: "pf-active-filter-pills" });
    this._updateFilterBarMeta(rawItems.length, matchedCount, filters);
  }

  private async _createOrgFolder(
    name: string,
    parentId: string | null = null,
    assignKeys?: string[]
  ): Promise<OrgFolderDto | null> {
    const clean = name.trim();
    if (!clean) return null;
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const client = this.plugin.getClient?.() as
      | {
          orgFolderCreate?: PaperForgeClient["orgFolderCreate"];
          orgAssign?: PaperForgeClient["orgAssign"];
        }
      | undefined;

    const prevHasProjects = (this._orgTree?.folders.length ?? 0) > 0;
    if (typeof client?.orgFolderCreate !== "function") {
      this._notifyToast(
        isZh
          ? `无法创建项目「${clean}」：后台服务暂不可用，请稍后重试`
          : `Could not create project "${clean}": backend service unavailable`,
        "danger",
        {
          undoLabel: isZh ? "重试" : "Retry",
          onUndo: () => {
            void this._createOrgFolder(clean, parentId, assignKeys);
          },
        }
      );
      return null;
    }

    let created: OrgFolderDto | null = null;
    try {
      const res = await client.orgFolderCreate({
        name: clean,
        parent_id: parentId,
      });
      if (res?.folder) {
        created = res.folder;
        if (res.tree) this._orgTree = res.tree;
      }
    } catch (err) {
      const detail = formatHumanError(err);
      this._notifyToast(
        isZh
          ? `创建项目「${clean}」失败：${detail}`
          : `Failed to create project "${clean}": ${detail}`,
        "danger",
        {
          undoLabel: isZh ? "重试" : "Retry",
          onUndo: () => {
            void this._createOrgFolder(clean, parentId, assignKeys);
          },
        }
      );
      return null;
    }

    if (!created) {
      this._notifyToast(
        isZh
          ? `创建项目「${clean}」失败：后台未返回有效结果，请检查服务后重试`
          : `Failed to create project "${clean}": backend offline or returned no result`,
        "danger",
        {
          undoLabel: isZh ? "重试" : "Retry",
          onUndo: () => {
            void this._createOrgFolder(clean, parentId, assignKeys);
          },
        }
      );
      return null;
    }

    const assignedPapers = Boolean(
      assignKeys && assignKeys.length > 0 && created
    );
    if (assignedPapers && created) {
      await this._assignPapersToFolder(created.id, assignKeys!, []);
    } else {
      this._notifyToast(
        isZh
          ? `已创建项目「${created.name}」`
          : `Created project "${created.name}"`,
        "success"
      );
    }
    this._sidebarSig = "";
    const nextHasProjects = (this._orgTree?.folders.length ?? 0) > 0;
    const columnsChanged =
      prevHasProjects !== nextHasProjects &&
      !this._hasExplicitUserColumnOrder();
    const hasMountedBody =
      Boolean(this._tbodyEl && this._tbodyEl.childNodes.length > 0) ||
      (this._viewMode === "cards" &&
        Boolean(this._cardsWrapEl && this._cardsWrapEl.childNodes.length > 0));
    if (!assignedPapers && !columnsChanged && hasMountedBody) {
      this._renderSidebar(this._lastRawItems, this._getFilters());
      if (this._openDockPopover === "move" && this._selectionSlotEl) {
        this._renderSelectionBar(this._selectionSlotEl, this._currentFlatItems);
      }
    } else {
      this.render();
    }
    return created;
  }

  private async _renameOrgFolder(id: string, nextName: string): Promise<void> {
    const clean = nextName.trim();
    if (!clean) return;
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const client = this.plugin.getClient?.() as
      | { orgFolderRename?: PaperForgeClient["orgFolderRename"] }
      | undefined;
    if (typeof client?.orgFolderRename !== "function") {
      this._notifyToast(
        isZh
          ? "无法重命名项目文件夹：后台服务暂不可用"
          : "Could not rename project folder: backend service unavailable",
        "danger"
      );
      return;
    }
    try {
      const res = await client.orgFolderRename({ id, name: clean });
      if (!res) {
        this._notifyToast(
          isZh
            ? `重命名项目为「${clean}」失败，请稍后重试`
            : `Failed to rename project to "${clean}"`,
          "danger",
          {
            undoLabel: isZh ? "重试" : "Retry",
            onUndo: () => {
              void this._renameOrgFolder(id, clean);
            },
          }
        );
        return;
      }
      if (res.tree) {
        this._orgTree = res.tree;
      } else if (this._orgTree) {
        const f = this._orgTree.folders.find((x) => x.id === id);
        if (f) {
          const prefix = f.path.includes("/")
            ? `${f.path.slice(0, f.path.lastIndexOf("/"))}/`
            : "";
          f.name = clean;
          f.path = `${prefix}${clean}`;
        }
      }
    } catch (err) {
      const detail = formatHumanError(err);
      this._notifyToast(
        isZh
          ? `重命名项目失败：${detail}`
          : `Failed to rename project: ${detail}`,
        "danger",
        {
          undoLabel: isZh ? "重试" : "Retry",
          onUndo: () => {
            void this._renameOrgFolder(id, clean);
          },
        }
      );
      return;
    }
    this._syncSnapshotRowsWithOrgTree();
    this._sidebarSig = "";
    this.render();
    this._refreshOpenSidePeek();
  }

  private _requestDeleteOrgFolder(folder: OrgFolderDto): void {
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const gone = this._descendantFolderIds(folder.id);
    const subCount = Math.max(0, gone.size - 1);
    const affectedPapers = new Set<string>();
    for (const [key, ids] of Object.entries(this._orgTree?.memberships ?? {})) {
      if (ids.some((id) => gone.has(id))) affectedPapers.add(key);
    }
    for (const it of this._lastRawItems) {
      if (this._folderIdsForPaper(it.row).some((id) => gone.has(id))) {
        affectedPapers.add(it.row.zotero_key);
      }
    }
    const paperCount = Math.max(affectedPapers.size, folder.count ?? 0);
    const scopeParts: string[] = [];
    if (subCount > 0) {
      scopeParts.push(
        isZh ? `${subCount} 个子文件夹` : `${subCount} subfolder(s)`
      );
    }
    if (paperCount > 0) {
      scopeParts.push(
        isZh ? `${paperCount} 篇文献归属` : `${paperCount} paper assignment(s)`
      );
    }
    const scopeText =
      scopeParts.length > 0
        ? isZh
          ? `（含 ${scopeParts.join("、")}）`
          : ` (${scopeParts.join(", ")})`
        : "";
    const effectLabel = isZh
      ? `将移除项目「${folder.name}」${scopeText}。文献笔记与 PDF 原文保持完整不受影响。`
      : `Removes project "${folder.name}"${scopeText}. Paper notes and PDF files remain untouched.`;

    const title = isZh
      ? `删除项目「${folder.name}」`
      : `Delete "${folder.name}"`;
    const confirmLabel = isZh ? "确认删除" : "Delete";
    const cancelLabel = isZh ? "取消" : "Cancel";
    const onConfirm = () => {
      void this._deleteOrgFolder(folder);
    };

    let modalCtor: unknown;
    try {
      modalCtor = (obsidian as unknown as Record<string, unknown>).Modal;
    } catch {
      modalCtor = undefined;
    }
    if (typeof modalCtor === "function") {
      void import("./modals")
        .then(({ PaperForgeConfirmModal }) => {
          new PaperForgeConfirmModal(
            this.app ?? this.plugin.app,
            {
              title,
              effectLabel,
              confirmLabel,
              cancelLabel,
              confirmTone: "warning",
            },
            onConfirm
          ).open();
        })
        .catch(() => {
          this._openFallbackConfirmDialog({
            title,
            effectLabel,
            confirmLabel,
            cancelLabel,
            onConfirm,
          });
        });
      return;
    }
    this._openFallbackConfirmDialog({
      title,
      effectLabel,
      confirmLabel,
      cancelLabel,
      onConfirm,
    });
  }

  private _openFallbackConfirmDialog(opts: {
    title: string;
    effectLabel: string;
    confirmLabel: string;
    cancelLabel: string;
    onConfirm: () => void;
  }): void {
    const host = this.containerEl || document.body;
    const doc = host.ownerDocument || document;
    const prevFocus = doc.activeElement as HTMLElement | null;
    host.querySelector(".pf-org-confirm-backdrop")?.remove();
    const backdrop = mkEl(host, "div", {
      cls: "pf-org-confirm-backdrop",
      attr: { "data-pf-testid": "org-delete-confirm-modal" },
    });
    const dialog = mkEl(backdrop, "div", {
      cls: "paperforge-modal paperforge-confirm-modal",
      attr: { role: "alertdialog", "aria-modal": "true" },
    });
    mkEl(dialog, "h2", { text: opts.title });
    mkEl(dialog, "div", {
      cls: "paperforge-confirm-effect",
      text: opts.effectLabel,
    });
    const actions = mkEl(dialog, "div", { cls: "paperforge-confirm-actions" });
    const close = () => {
      this.plugin.layerStack?.unregister("pf-org-delete-confirm");
      backdrop.remove();
      if (prevFocus && prevFocus.isConnected) {
        try {
          prevFocus.focus();
        } catch {
          // ignore
        }
      }
    };
    const cancelBtn = mkEl(actions, "button", {
      text: opts.cancelLabel,
      attr: { type: "button", "data-pf-testid": "org-delete-cancel-btn" },
    });
    cancelBtn.addEventListener("click", close);
    const confirmBtn = mkEl(actions, "button", {
      cls: "mod-warning",
      text: opts.confirmLabel,
      attr: { type: "button", "data-pf-testid": "org-delete-confirm-btn" },
    });
    confirmBtn.addEventListener("click", () => {
      close();
      opts.onConfirm();
    });
    backdrop.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close();
        return;
      }
      trapModalFocus(dialog, ev);
    });
    this.plugin.layerStack?.register("pf-org-delete-confirm", close, {
      priority: LAYER_PRIORITY.modal,
      element: backdrop,
    });
    cancelBtn.focus();
  }

  private async _deleteOrgFolder(folder: OrgFolderDto): Promise<void> {
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const client = this.plugin.getClient?.() as
      | { orgFolderDelete?: PaperForgeClient["orgFolderDelete"] }
      | undefined;
    const gone = this._descendantFolderIds(folder.id);
    if (typeof client?.orgFolderDelete !== "function") {
      this._notifyToast(
        isZh
          ? `无法删除项目「${folder.name}」：后台服务暂不可用`
          : `Could not delete project "${folder.name}": backend service unavailable`,
        "danger"
      );
      return;
    }
    try {
      const res = await client.orgFolderDelete(folder.id);
      if (!res) {
        this._notifyToast(
          isZh
            ? `删除项目「${folder.name}」失败，请稍后重试`
            : `Failed to delete project "${folder.name}"`,
          "danger",
          {
            undoLabel: isZh ? "重试" : "Retry",
            onUndo: () => {
              void this._deleteOrgFolder(folder);
            },
          }
        );
        return;
      }
      if (res.tree) {
        this._orgTree = res.tree;
      } else if (this._orgTree) {
        this._orgTree.folders = this._orgTree.folders.filter(
          (f) => !gone.has(f.id)
        );
        for (const [k, ids] of Object.entries(this._orgTree.memberships)) {
          this._orgTree.memberships[k] = ids.filter((x) => !gone.has(x));
        }
      }
    } catch (err) {
      const detail = formatHumanError(err);
      this._notifyToast(
        isZh
          ? `删除项目「${folder.name}」失败：${detail}`
          : `Failed to delete project "${folder.name}": ${detail}`,
        "danger",
        {
          undoLabel: isZh ? "重试" : "Retry",
          onUndo: () => {
            void this._deleteOrgFolder(folder);
          },
        }
      );
      return;
    }
    // GAP-BASE-02: Immediately patch cached snapshot rows so stale projects/org_folder_ids never leave ghost pills.
    this._syncSnapshotRowsWithOrgTree();
    for (const id of gone) {
      this._collapsedOrgFolders.delete(id);
    }
    const activeFolderId = this._getFilters().orgFolderId;
    if (activeFolderId && gone.has(activeFolderId)) {
      this._updateFilters({ orgFolderId: "" });
    }
    this._notifyToast(
      isZh
        ? `已删除项目「${folder.name}」（论文笔记不受影响）`
        : `Deleted project "${folder.name}" (notes preserved)`,
      "info"
    );
    this._sidebarSig = "";
    this.render();
    this._refreshOpenSidePeek();
  }

  private async _assignPapersToFolder(
    folderId: string,
    addKeys: string[],
    removeKeys: string[],
    opts?: { fromUndo?: boolean }
  ): Promise<void> {
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const tr = (key: string, fallback: string): string => {
      const val = t(key);
      return val && val !== key ? val : fallback;
    };
    const client = this.plugin.getClient?.() as
      | { orgAssign?: PaperForgeClient["orgAssign"] }
      | undefined;
    if (typeof client?.orgAssign !== "function") {
      this._notifyToast(
        isZh
          ? "无法更新项目归属：后台服务暂不可用"
          : "Could not update project assignments: backend service unavailable",
        "danger"
      );
      return;
    }
    const prevInFolder = new Set<string>();
    if (this._orgTree) {
      for (const k of addKeys) {
        if ((this._orgTree.memberships?.[k] ?? []).includes(folderId)) {
          prevInFolder.add(k);
        }
      }
    }
    const newlyAddedKeys = addKeys.filter((k) => !prevInFolder.has(k));
    let appliedTree: OrgTreeDto | undefined;
    let resAdded: number | undefined;
    let resRemoved: number | undefined;
    try {
      const res = await client.orgAssign({
        folder_id: folderId,
        add_keys: addKeys,
        remove_keys: removeKeys,
      });
      if (!res) {
        this._notifyToast(
          isZh
            ? "更新项目归属失败，请稍后重试"
            : "Failed to update project assignments",
          "danger",
          {
            undoLabel: isZh ? "重试" : "Retry",
            onUndo: () => {
              void this._assignPapersToFolder(folderId, addKeys, removeKeys);
            },
          }
        );
        return;
      }
      if (res.tree) appliedTree = res.tree;
      if (typeof res.added === "number") resAdded = res.added;
      if (typeof res.removed === "number") resRemoved = res.removed;
    } catch (err) {
      const detail = formatHumanError(err);
      this._notifyToast(
        isZh
          ? `更新项目归属失败：${detail}`
          : `Failed to update project assignments: ${detail}`,
        "danger",
        {
          undoLabel: isZh ? "重试" : "Retry",
          onUndo: () => {
            void this._assignPapersToFolder(folderId, addKeys, removeKeys);
          },
        }
      );
      return;
    }
    if (appliedTree) {
      this._orgTree = appliedTree;
    } else if (this._orgTree) {
      for (const k of addKeys) {
        const cur = new Set(this._orgTree.memberships[k] ?? []);
        cur.add(folderId);
        this._orgTree.memberships[k] = Array.from(cur);
      }
      for (const k of removeKeys) {
        const cur = new Set(this._orgTree.memberships[k] ?? []);
        cur.delete(folderId);
        this._orgTree.memberships[k] = Array.from(cur);
      }
      for (const f of this._orgTree.folders) {
        let cnt = 0;
        for (const ids of Object.values(this._orgTree.memberships)) {
          if (ids.includes(f.id)) cnt += 1;
        }
        f.count = cnt;
      }
    }
    // GAP-BASE-02: Immediately sync cached snapshot rows so removing the last folder clears row.projects & row.org_folder_ids.
    this._syncSnapshotRowsWithOrgTree([...addKeys, ...removeKeys]);
    const folderName =
      this._orgTree?.folders.find((f) => f.id === folderId)?.name || folderId;
    const undoLabel = tr("org_assign_undo", isZh ? "撤回" : "Undo");
    if (addKeys.length > 0) {
      const actualAdded =
        resAdded !== undefined ? resAdded : newlyAddedKeys.length;
      if (actualAdded === 0) {
        const alreadyMsg = tr(
          "org_assign_already_in_folder",
          isZh ? "已在目标项目中" : "Already in target project"
        );
        this._notifyToast(
          isZh
            ? `${alreadyMsg}（「${folderName}」）`
            : `${alreadyMsg} ("${folderName}")`,
          "info"
        );
      } else {
        const undoKeys =
          newlyAddedKeys.length > 0 ? newlyAddedKeys : [...addKeys];
        if (!opts?.fromUndo) {
          this._pushUndoEntry({
            kind: "assign",
            folderId,
            folderName,
            keys: undoKeys,
          });
        }
        this._notifyToast(
          isZh
            ? `已将 ${actualAdded} 篇文献加入「${folderName}」`
            : `Added ${actualAdded} papers to "${folderName}"`,
          "success",
          {
            undoLabel,
            onUndo: () => {
              void this._assignPapersToFolder(folderId, [], undoKeys, {
                fromUndo: true,
              });
            },
          }
        );
      }
    } else if (removeKeys.length > 0) {
      const actualRemoved =
        resRemoved !== undefined ? resRemoved : removeKeys.length;
      const undoKeys = [...removeKeys];
      if (!opts?.fromUndo && actualRemoved > 0) {
        this._pushUndoEntry({
          kind: "unassign",
          folderId,
          folderName,
          keys: undoKeys,
        });
      }
      this._notifyToast(
        isZh
          ? `已从「${folderName}」移出 ${actualRemoved} 篇文献`
          : `Removed ${actualRemoved} papers from "${folderName}"`,
        "info",
        actualRemoved > 0
          ? {
              undoLabel,
              onUndo: () => {
                void this._assignPapersToFolder(folderId, undoKeys, [], {
                  fromUndo: true,
                });
              },
            }
          : undefined
      );
    }
    this._sidebarSig = "";
    this.render();
    this._refreshOpenSidePeek();
  }

  private _clearDragState(): void {
    this._dragPaperKeys = [];
    this._dragHoverFolderId = null;
    if (this._dragExpandTimer !== null) {
      clearTimeout(this._dragExpandTimer);
      this._dragExpandTimer = null;
    }
    if (this._dragCardExpandTimer !== null) {
      clearTimeout(this._dragCardExpandTimer);
      this._dragCardExpandTimer = null;
    }
    this._sidebarEl?.classList.remove("is-paper-dragging");
    this.containerEl
      ?.querySelectorAll(".is-dragging, .is-drop-target, .is-drag-over-card")
      .forEach((el) => {
        el.classList.remove(
          "is-dragging",
          "is-drop-target",
          "is-drag-over-card"
        );
      });
  }

  private _bindPaperDragSource(
    el: HTMLElement,
    rowOrGetter: BasePaperRowDto | (() => BasePaperRowDto)
  ): void {
    const mime = "application/x-paperforge-papers";
    el.addEventListener("dragstart", (ev: DragEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest("input, button, select, textarea")) {
        ev.preventDefault();
        return;
      }
      const row =
        typeof rowOrGetter === "function" ? rowOrGetter() : rowOrGetter;
      const curKey = row.zotero_key;
      const keys =
        this._selectedKeys.has(curKey) && this._selectedKeys.size > 1
          ? Array.from(this._selectedKeys)
          : [curKey];
      this._dragPaperKeys = keys;
      this._dragDropped = false;
      this._dragAutoExpandedSidebar = false;
      el.classList.add("is-dragging");
      this._sidebarEl?.classList.add("is-paper-dragging");
      if (this._sidebarCollapsed) {
        this._dragAutoExpandedSidebar = true;
        this._setSidebarCollapsed(false);
      }
      if (ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = "copy";
        try {
          ev.dataTransfer.setData(mime, JSON.stringify(keys));
          ev.dataTransfer.setData("text/plain", keys.join(","));
        } catch {
          // ignore restricted synthetic DataTransfer
        }
        const doc = el.ownerDocument || document;
        const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
        const rawPrefix = t("org_drag_add_to_project");
        const addPrefix =
          rawPrefix && rawPrefix !== "org_drag_add_to_project"
            ? rawPrefix
            : isZh
              ? "加入项目"
              : "Add to project";
        const ghost = doc.createElement("div");
        ghost.className = "pf-drag-ghost-pill";
        const shortTitle = (row.title || row.zotero_key).slice(0, 26);
        ghost.textContent =
          keys.length > 1
            ? isZh
              ? `${addPrefix} · 已选 ${keys.length} 篇文献`
              : `${addPrefix} · ${keys.length} papers`
            : `${addPrefix} · ${shortTitle}`;
        doc.body.appendChild(ghost);
        try {
          ev.dataTransfer.setDragImage?.(ghost, 14, 14);
        } catch {
          // ignore
        }
        const raf = doc.defaultView?.requestAnimationFrame;
        if (typeof raf === "function") {
          raf(() => ghost.remove());
        } else {
          setTimeout(() => ghost.remove(), 0);
        }
      }
    });
    el.addEventListener("dragend", () => {
      if (this._dragAutoExpandedSidebar && !this._dragDropped) {
        this._setSidebarCollapsed(true);
      }
      this._dragAutoExpandedSidebar = false;
      this._dragDropped = false;
      this._clearDragState();
    });
  }

  private _bindFolderDropTarget(
    rowEl: HTMLElement,
    folder: OrgFolderDto,
    hasKids: boolean,
    collapsed: boolean
  ): void {
    const mime = "application/x-paperforge-papers";
    const hasPaperPayload = (ev: DragEvent): boolean => {
      if (this._dragPaperKeys.length > 0) return true;
      const types = ev.dataTransfer?.types;
      return Boolean(types && Array.from(types).includes(mime));
    };
    rowEl.addEventListener("dragenter", (ev: DragEvent) => {
      if (!hasPaperPayload(ev)) return;
      ev.preventDefault();
      rowEl.classList.add("is-drop-target");
      if (hasKids && collapsed && this._dragHoverFolderId !== folder.id) {
        if (this._dragExpandTimer !== null) clearTimeout(this._dragExpandTimer);
        this._dragHoverFolderId = folder.id;
        this._dragExpandTimer = setTimeout(() => {
          this._dragExpandTimer = null;
          this._collapsedOrgFolders.delete(folder.id);
          this._sidebarSig = "";
          this._renderSidebar(this._lastRawItems, this._getFilters());
        }, 480);
      }
    });
    rowEl.addEventListener("dragover", (ev: DragEvent) => {
      if (!hasPaperPayload(ev)) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
      rowEl.classList.add("is-drop-target");
    });
    rowEl.addEventListener("dragleave", (ev: DragEvent) => {
      const related = ev.relatedTarget as Node | null;
      if (related && rowEl.contains(related)) return;
      rowEl.classList.remove("is-drop-target");
      if (this._dragHoverFolderId === folder.id) {
        this._dragHoverFolderId = null;
        if (this._dragExpandTimer !== null) {
          clearTimeout(this._dragExpandTimer);
          this._dragExpandTimer = null;
        }
      }
    });
    rowEl.addEventListener("drop", (ev: DragEvent) => {
      if (!hasPaperPayload(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
      this._dragDropped = true;
      this._dragAutoExpandedSidebar = false;
      let keys = [...this._dragPaperKeys];
      if (keys.length === 0) {
        try {
          const raw = ev.dataTransfer?.getData(mime);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              keys = parsed.map((k) => String(k || "").trim()).filter(Boolean);
            }
          }
        } catch {
          // ignore malformed drag payload
        }
      }
      this._clearDragState();
      if (keys.length === 0) return;
      void this._assignPapersToFolder(folder.id, keys, []);
    });
  }

  private _openFolderMenu(ev: MouseEvent, folder: OrgFolderDto): void {
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const MenuCtor = (obsidian as unknown as Record<string, unknown>).Menu as
      | (new () => {
          addItem: (
            cb: (item: {
              setTitle: (s: string) => unknown;
              setIcon?: (i: string) => unknown;
              onClick: (fn: () => void) => unknown;
            }) => void
          ) => void;
          addSeparator?: () => void;
          showAtMouseEvent: (e: MouseEvent) => void;
        })
      | undefined;
    if (typeof MenuCtor !== "function") return;
    ev.preventDefault();
    ev.stopPropagation();
    const menu = new MenuCtor();
    menu.addItem((item) => {
      item.setTitle(isZh ? "重命名" : "Rename");
      item.setIcon?.("pencil");
      item.onClick(() => {
        this._inlineFolderAction = {
          kind: "rename",
          folderId: folder.id,
          currentName: folder.name,
        };
        this._sidebarSig = "";
        this._renderSidebar(this._lastRawItems, this._getFilters());
      });
    });
    menu.addItem((item) => {
      item.setTitle(isZh ? "新建子文件夹" : "New Subfolder");
      item.setIcon?.("folder");
      item.onClick(() => {
        this._collapsedOrgFolders.delete(folder.id);
        this._inlineFolderAction = { kind: "create", parentId: folder.id };
        this._sidebarSig = "";
        this._renderSidebar(this._lastRawItems, this._getFilters());
      });
    });
    menu.addSeparator?.();
    menu.addItem((item) => {
      item.setTitle(isZh ? "删除文件夹" : "Delete Folder");
      item.setIcon?.("trash-2");
      item.onClick(() => {
        this._requestDeleteOrgFolder(folder);
      });
    });
    menu.showAtMouseEvent(ev);
  }

  private _renderInlineFolderInput(
    parent: HTMLElement,
    placeholder: string,
    initialValue: string,
    onCommit: (val: string) => void
  ): void {
    const form = mkEl(parent, "div", { cls: "pf-org-inline-form" });
    const input = mkEl(form, "input", {
      cls: "pf-org-inline-input",
      attr: {
        type: "text",
        placeholder,
        "data-pf-testid": "org-inline-folder-input",
      },
    }) as HTMLInputElement;
    input.value = initialValue;
    let settled = false;
    const cancel = () => {
      if (settled) return;
      settled = true;
      this.plugin.layerStack?.unregister("pf-org-inline-folder");
      this._inlineFolderAction = null;
      this._sidebarSig = "";
      this._renderSidebar(this._lastRawItems, this._getFilters());
    };
    const commit = () => {
      if (settled) return;
      settled = true;
      this.plugin.layerStack?.unregister("pf-org-inline-folder");
      const v = input.value.trim();
      this._inlineFolderAction = null;
      if (v) onCommit(v);
      else {
        this._sidebarSig = "";
        this._renderSidebar(this._lastRawItems, this._getFilters());
      }
    };
    this.plugin.layerStack?.register("pf-org-inline-folder", cancel, {
      priority: LAYER_PRIORITY.popover,
      element: input,
    });
    input.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      }
    });
    input.addEventListener("blur", cancel);
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }

  private _renderSidebar(
    rawItems: RenderItem[],
    filters: BaseFilterState
  ): void {
    const host = this._sidebarEl;
    if (!host) return;
    host.classList.toggle("is-collapsed", this._sidebarCollapsed);

    // GAP-BASE-13: Cancel any pending scroll restore rAF from an earlier rebuild
    if (
      this._sidebarScrollRafId !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(this._sidebarScrollRafId);
      this._sidebarScrollRafId = null;
    }

    // Always snapshot independent scroll positions & active tree focus BEFORE any DOM rebuild,
    // guarding against transient layout clamping to 0 during restore.
    const prevProjScroll = host.querySelector(
      ".pf-org-projects-scroll"
    ) as HTMLElement | null;
    if (
      prevProjScroll &&
      !this._restoringSidebarScroll &&
      (prevProjScroll.scrollTop > 0 ||
        prevProjScroll.scrollHeight > prevProjScroll.clientHeight ||
        this._projectsScrollTop === 0)
    ) {
      this._projectsScrollTop = prevProjScroll.scrollTop;
    }
    const prevZotScroll = host.querySelector(
      ".pf-org-zotero-scroll"
    ) as HTMLElement | null;
    if (
      prevZotScroll &&
      !this._restoringSidebarScroll &&
      (prevZotScroll.scrollTop > 0 ||
        prevZotScroll.scrollHeight > prevZotScroll.clientHeight ||
        this._zoteroScrollTop === 0)
    ) {
      this._zoteroScrollTop = prevZotScroll.scrollTop;
    }

    const doc = host.ownerDocument || document;
    const activeBefore = doc.activeElement as HTMLElement | null;
    let restoreFocusTree: { tree: "projects" | "zotero"; id: string } | null =
      this._pendingTreeFocusRestore ? this._focusedTreeItem : null;
    this._pendingTreeFocusRestore = false;
    if (activeBefore && host.contains(activeBefore)) {
      const projRow = activeBefore.closest<HTMLElement>("[data-pf-org-folder]");
      const zotRow = activeBefore.closest<HTMLElement>("[data-pf-zotero-col]");
      if (projRow) {
        const fid = projRow.getAttribute("data-pf-org-folder") || "";
        if (fid) {
          this._focusedTreeItem = { tree: "projects", id: fid };
          restoreFocusTree = this._focusedTreeItem;
        }
      } else if (zotRow) {
        const zpath = zotRow.getAttribute("data-pf-zotero-col") || "";
        if (zpath) {
          this._focusedTreeItem = { tree: "zotero", id: zpath };
          restoreFocusTree = this._focusedTreeItem;
        }
      }
    }

    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const folders = this._orgTree?.folders ?? [];
    const totalCount = rawItems.length;
    const inboxPool = this._getManagedInboxPoolName();
    let inboxCount = 0;
    let missingPdfCount = 0;
    let uncategorizedCount = 0;
    const zoteroCountMap = new Map<string, number>();
    const seenColsPerPaper = new Set<string>();
    for (const it of rawItems) {
      const row = it.row;
      if (this._isPaperInManagedInbox(row)) inboxCount += 1;
      if (this._isRowMissingPdf(row)) missingPdfCount += 1;
      if (this._isPaperUncategorized(row)) uncategorizedCount += 1;
      const cols = row.collections;
      if (cols && cols.length > 0) {
        seenColsPerPaper.clear();
        for (const rawCol of cols) {
          if (!rawCol) continue;
          const parts = String(rawCol)
            .split("/")
            .map((s) => s.trim())
            .filter(Boolean);
          let acc = "";
          for (const p of parts) {
            acc = acc ? `${acc}/${p}` : p;
            if (!seenColsPerPaper.has(acc)) {
              seenColsPerPaper.add(acc);
              zoteroCountMap.set(acc, (zoteroCountMap.get(acc) ?? 0) + 1);
            }
          }
        }
      }
    }
    // Lightweight adapter so downstream tree rendering reads sizes unchanged
    const zoteroSet = new Map<string, { size: number }>();
    for (const [k, v] of zoteroCountMap.entries()) {
      zoteroSet.set(k, { size: v });
    }

    // Build parent-child lookup for Zotero tree so we know expandable parents
    const allZotPaths = Array.from(zoteroSet.keys()).sort();
    const zotKids = new Map<string, string[]>();
    for (const p of allZotPaths) {
      const idx = p.lastIndexOf("/");
      const parent = idx >= 0 ? p.slice(0, idx) : "";
      if (!zotKids.has(parent)) zotKids.set(parent, []);
      zotKids.get(parent)!.push(p);
    }
    const zotExpandableParents = allZotPaths.filter(
      (p) => (zotKids.get(p)?.length ?? 0) > 0
    );
    this._lastZotExpandableParents = zotExpandableParents;
    if (
      !this._zotExpandedRestored &&
      this._savedBaseViewState &&
      this._savedBaseViewState.expandedZoteroPaths.length > 0 &&
      zotExpandableParents.length > 0
    ) {
      this._zotExpandedRestored = true;
      this._zoteroAutoCollapsedInit = true;
      const expandedSet = new Set(this._savedBaseViewState.expandedZoteroPaths);
      this._collapsedZoteroNodes.clear();
      for (const p of zotExpandableParents) {
        if (!expandedSet.has(p)) {
          this._collapsedZoteroNodes.add(p);
        }
      }
    }
    // On first load with large Zotero trees, collapse nested parents so top-level roots stay crisp.
    if (!this._zoteroAutoCollapsedInit && zotExpandableParents.length > 0) {
      this._zoteroAutoCollapsedInit = true;
      if (allZotPaths.length > 8) {
        for (const p of zotExpandableParents) {
          if (p.includes("/")) {
            this._collapsedZoteroNodes.add(p);
          }
        }
      }
    }

    const sig = [
      isZh ? "zh" : "en",
      totalCount,
      inboxPool,
      inboxCount,
      missingPdfCount,
      uncategorizedCount,
      filters.orgFolderId || "",
      filters.collection || "",
      filters.smartView || "all",
      this._projectsCardCollapsed ? "p0" : "p1",
      this._zoteroCardCollapsed ? "z0" : "z1",
      folders
        .map(
          (f) =>
            `${f.id}:${f.name}:${this._computeFolderSubtreeCount(f, rawItems)}`
        )
        .join(","),
      Array.from(zoteroSet.entries())
        .map(([k, s]) => `${k}:${s.size}`)
        .join(","),
      Array.from(this._collapsedOrgFolders).join("|"),
      Array.from(this._collapsedZoteroNodes).join("|"),
      this._inlineFolderAction ? JSON.stringify(this._inlineFolderAction) : "",
    ].join("::");

    if (sig === this._sidebarSig && host.childNodes.length > 0) return;
    this._sidebarSig = sig;
    host.textContent = "";

    // Top minimal header
    const head = mkEl(host, "div", { cls: "pf-org-sidebar-header" });
    const titleWrap = mkEl(head, "div", { cls: "pf-org-sidebar-title" });
    const titleIco = mkEl(titleWrap, "span");
    setPfIcon(titleIco, "book-open", 14);
    mkEl(titleWrap, "span", { text: isZh ? "文献整理" : "Organizer" });
    const collapseBtn = createPfIconBtn(head, {
      icon: "panel-left",
      label: isZh ? "收起侧栏" : "Collapse Sidebar",
      size: 14,
      cls: "pf-org-card-action",
      testid: "org-sidebar-collapse",
    });
    collapseBtn.addEventListener("click", () =>
      this._setSidebarCollapsed(true)
    );

    const cardsStack = mkEl(host, "div", { cls: "pf-org-cards-stack" });

    // Card 0: Quick Smart Views (pinned top floating card: All / Inbox (pf-inbox) / Unassigned / Missing PDF)
    const viewsCard = mkEl(cardsStack, "section", {
      cls: "pf-org-card pf-org-card--views",
      attr: { "data-pf-testid": "org-card-views" },
    });
    const addSmart = (
      id: "all" | "inbox" | "uncategorized" | "missing_pdf",
      label: string,
      count: number,
      iconName: "layers" | "inbox" | "folder" | "alert-triangle",
      tooltip?: string,
      tooltipPos: "top" | "bottom" = "bottom"
    ) => {
      const isAllActive =
        id === "all" &&
        !filters.orgFolderId &&
        !filters.collection &&
        (!filters.smartView || filters.smartView === "all");
      const active = isAllActive || (id !== "all" && filters.smartView === id);
      const amber = iconName === "alert-triangle" && count > 0;
      const btnAttr: Record<string, string> = {
        type: "button",
        "data-pf-smart": id,
        "data-pf-testid": `org-smart-${id}`,
        "aria-pressed": String(active),
      };
      if (tooltip) {
        btnAttr["aria-label"] = tooltip;
        btnAttr["data-tooltip-position"] = tooltipPos;
        btnAttr["data-tooltip-delay"] = "500";
      }
      const btn = mkEl(viewsCard, "button", {
        cls: `pf-org-smart-row${active ? " is-active" : ""}`,
        attr: btnAttr,
      });
      const ico = mkEl(btn, "span", {
        cls: `pf-org-tree-ico${amber ? " is-amber" : ""}`,
        attr: { "aria-hidden": "true" },
      });
      setPfIcon(ico, iconName, 13);
      mkEl(btn, "span", { cls: "pf-org-tree-label", text: label });
      if (count > 0) {
        mkEl(btn, "span", {
          cls: `pf-org-tree-count pf-tnum${amber ? " is-amber" : ""}`,
          text: String(count),
        });
      }
      btn.addEventListener("click", () => {
        if (active) return;
        this._updateFilters({
          smartView: id,
          orgFolderId: "",
          collection: "",
        });
      });
    };
    addSmart("all", isZh ? "全部文献" : "All Papers", totalCount, "layers");
    addSmart(
      "inbox",
      isZh ? `收件箱 (${inboxPool})` : `Inbox (${inboxPool})`,
      inboxCount,
      "inbox",
      isZh
        ? `仅显示 Zotero「${inboxPool}」中的待分拣文献`
        : `Papers in Zotero "${inboxPool}" awaiting triage`
    );
    addSmart(
      "uncategorized",
      isZh ? "未归入项目" : "Unassigned",
      uncategorizedCount,
      "folder",
      isZh
        ? "全库中尚未归入任何项目文件夹的文献"
        : "Papers not yet assigned to any project folder",
      "top"
    );
    addSmart(
      "missing_pdf",
      isZh ? "无 PDF" : "No PDF",
      missingPdfCount,
      "alert-triangle"
    );

    // Card 1: Floating Project Tree Card (independent scroll + click title to collapse + expand/collapse all)
    const childrenByParent = new Map<string | null, OrgFolderDto[]>();
    for (const f of folders) {
      const pid = f.parent_id || null;
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid)!.push(f);
    }
    for (const list of childrenByParent.values()) {
      list.sort(
        (a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)
      );
    }
    const orgExpandableIds = folders
      .filter((f) => (childrenByParent.get(f.id)?.length ?? 0) > 0)
      .map((f) => f.id);
    this._lastOrgExpandableIds = orgExpandableIds;
    if (
      !this._orgExpandedRestored &&
      this._savedBaseViewState &&
      this._savedBaseViewState.expandedProjectIds.length > 0 &&
      orgExpandableIds.length > 0
    ) {
      this._orgExpandedRestored = true;
      const expandedSet = new Set(this._savedBaseViewState.expandedProjectIds);
      this._collapsedOrgFolders.clear();
      for (const id of orgExpandableIds) {
        if (!expandedSet.has(id)) {
          this._collapsedOrgFolders.add(id);
        }
      }
    }
    const orgAllExpanded =
      orgExpandableIds.length > 0 &&
      orgExpandableIds.every((id) => !this._collapsedOrgFolders.has(id));

    let projScrollEl: HTMLElement | null = null;
    let zotScrollEl: HTMLElement | null = null;

    const projCard = mkEl(cardsStack, "section", {
      cls: `pf-org-card pf-org-card--projects${this._projectsCardCollapsed ? " is-panel-collapsed" : ""}`,
      attr: { "data-pf-testid": "org-card-projects" },
    });
    // Auto-expand collapsed Project Tree card when dragging papers over it
    const dragMime = "application/x-paperforge-papers";
    const hasDraggedPapers = (ev: DragEvent): boolean => {
      if (this._dragPaperKeys.length > 0) return true;
      const types = ev.dataTransfer?.types;
      return Boolean(types && Array.from(types).includes(dragMime));
    };
    projCard.addEventListener("dragenter", (ev: DragEvent) => {
      if (!this._projectsCardCollapsed || !hasDraggedPapers(ev)) return;
      ev.preventDefault();
      projCard.classList.add("is-drag-over-card");
      if (this._dragCardExpandTimer === null) {
        this._dragCardExpandTimer = setTimeout(() => {
          this._dragCardExpandTimer = null;
          if (!this._projectsCardCollapsed) return;
          this._projectsCardCollapsed = false;
          this._sidebarSig = "";
          this._renderSidebar(this._lastRawItems, this._getFilters());
        }, 320);
      }
    });
    projCard.addEventListener("dragover", (ev: DragEvent) => {
      if (!this._projectsCardCollapsed || !hasDraggedPapers(ev)) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
      projCard.classList.add("is-drag-over-card");
    });
    projCard.addEventListener("dragleave", (ev: DragEvent) => {
      const related = ev.relatedTarget as Node | null;
      if (related && projCard.contains(related)) return;
      projCard.classList.remove("is-drag-over-card");
      if (this._dragCardExpandTimer !== null) {
        clearTimeout(this._dragCardExpandTimer);
        this._dragCardExpandTimer = null;
      }
    });

    const projHead = mkEl(projCard, "div", { cls: "pf-org-card-head" });
    const projTitleBtn = mkEl(projHead, "button", {
      cls: "pf-org-card-toggle",
      attr: {
        type: "button",
        "aria-expanded": String(!this._projectsCardCollapsed),
        "data-pf-testid": "org-projects-panel-toggle",
        title: isZh
          ? "点击收缩/展开项目文件树（项目归属自动同步至笔记属性）"
          : "Click to collapse/expand Project Tree (synced to note properties)",
      },
    });
    const projPanelChev = mkEl(projTitleBtn, "span", {
      cls: "pf-org-panel-chev",
    });
    setPfIcon(
      projPanelChev,
      this._projectsCardCollapsed ? "chevron-right" : "chevron-down",
      12
    );
    mkEl(projTitleBtn, "span", {
      cls: "pf-org-section-label",
      text: isZh ? "项目文件树" : "Project Tree",
    });
    if (folders.length > 0) {
      mkEl(projTitleBtn, "span", {
        cls: "pf-org-card-count pf-tnum",
        text: String(folders.length),
      });
    }
    projTitleBtn.addEventListener("click", () => {
      this._projectsCardCollapsed = !this._projectsCardCollapsed;
      this._sidebarSig = "";
      this._renderSidebar(this._lastRawItems, this._getFilters());
    });

    const projActions = mkEl(projHead, "div", { cls: "pf-org-card-actions" });
    if (orgExpandableIds.length > 0 && !this._projectsCardCollapsed) {
      const toggleAllOrgBtn = createPfIconBtn(projActions, {
        icon: orgAllExpanded ? "chevrons-down-up" : "chevrons-up-down",
        label: orgAllExpanded
          ? isZh
            ? "收起全部子项目"
            : "Collapse all project folders"
          : isZh
            ? "展开全部子项目"
            : "Expand all project folders",
        size: 13,
        cls: "pf-org-card-action",
        testid: "org-projects-toggle-all",
      });
      toggleAllOrgBtn.setAttribute("aria-expanded", String(orgAllExpanded));
      toggleAllOrgBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (orgAllExpanded) {
          for (const id of orgExpandableIds) this._collapsedOrgFolders.add(id);
        } else {
          this._collapsedOrgFolders.clear();
        }
        this._scheduleSaveBaseViewState();
        this._sidebarSig = "";
        this._renderSidebar(this._lastRawItems, this._getFilters());
      });
    }
    const addFolderBtn = createPfIconBtn(projActions, {
      icon: "plus",
      label: isZh ? "新建项目文件夹" : "New Project Folder",
      size: 13,
      cls: "pf-org-card-action",
      testid: "org-create-folder-btn",
    });
    addFolderBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this._projectsCardCollapsed = false;
      this._inlineFolderAction = { kind: "create", parentId: null };
      this._sidebarSig = "";
      this._renderSidebar(this._lastRawItems, this._getFilters());
    });

    const folderCount = (f: OrgFolderDto): number =>
      this._computeFolderSubtreeCount(f, rawItems);

    const moveTreeFocus = (
      treeRoot: HTMLElement,
      targetRow: HTMLElement | null,
      treeKind: "projects" | "zotero",
      idAttr: string
    ) => {
      if (!targetRow) return;
      const allRows = Array.from(
        treeRoot.querySelectorAll<HTMLElement>('[role="treeitem"]')
      );
      for (const r of allRows) {
        r.tabIndex = r === targetRow ? 0 : -1;
      }
      const tid = targetRow.getAttribute(idAttr) || "";
      if (tid) this._focusedTreeItem = { tree: treeKind, id: tid };
      try {
        targetRow.focus({ preventScroll: false });
      } catch {
        targetRow.focus();
      }
    };

    if (!this._projectsCardCollapsed) {
      const projScroll = mkEl(projCard, "div", {
        cls: "pf-org-card-scroll pf-org-projects-scroll",
        attr: {
          role: "tree",
          "aria-label": isZh ? "项目文件树" : "Project Tree",
          "data-pf-testid": "org-projects-scroll",
        },
      });
      const projTreeRows: HTMLElement[] = [];

      const renderOrgNodes = (parentId: string | null, depth: number) => {
        const list = childrenByParent.get(parentId) ?? [];
        for (const f of list) {
          if (
            this._inlineFolderAction?.kind === "rename" &&
            this._inlineFolderAction.folderId === f.id
          ) {
            this._renderInlineFolderInput(
              projScroll,
              isZh ? "输入新名称…" : "Folder name…",
              this._inlineFolderAction.currentName,
              (val) => void this._renameOrgFolder(f.id, val)
            );
            continue;
          }
          const kids = childrenByParent.get(f.id) ?? [];
          const hasKids = kids.length > 0;
          const collapsed = this._collapsedOrgFolders.has(f.id);
          const cnt = folderCount(f);
          const active = filters.orgFolderId === f.id;
          const rowAttr: Record<string, string> = {
            role: "treeitem",
            tabindex: "-1",
            "aria-selected": String(active),
            "aria-level": String(depth + 1),
            "data-pf-org-folder": f.id,
            "data-pf-testid": `org-folder-${f.id}`,
          };
          if (hasKids) rowAttr["aria-expanded"] = String(!collapsed);
          const rowEl = mkEl(projScroll, "div", {
            cls: `pf-org-tree-row${active ? " is-active" : ""}${cnt === 0 ? " is-empty" : ""}${depth > 0 ? " is-nested" : ""}`,
            attr: rowAttr,
          });
          rowEl.style.paddingLeft = `${8 + depth * 14}px`;
          projTreeRows.push(rowEl);

          if (hasKids) {
            const chev = mkEl(rowEl, "button", {
              cls: "pf-org-tree-chev",
              attr: {
                type: "button",
                tabindex: "-1",
                "aria-label": collapsed
                  ? isZh
                    ? "展开"
                    : "Expand"
                  : isZh
                    ? "收起"
                    : "Collapse",
                "aria-expanded": String(!collapsed),
              },
            });
            setPfIcon(chev, collapsed ? "chevron-right" : "chevron-down", 12);
            chev.addEventListener("click", (e) => {
              e.stopPropagation();
              this._focusedTreeItem = { tree: "projects", id: f.id };
              this._pendingTreeFocusRestore = true;
              if (collapsed) this._collapsedOrgFolders.delete(f.id);
              else this._collapsedOrgFolders.add(f.id);
              this._scheduleSaveBaseViewState();
              this._sidebarSig = "";
              this._renderSidebar(this._lastRawItems, this._getFilters());
            });
          } else {
            mkEl(rowEl, "span", {
              cls: "pf-org-tree-dot",
              attr: { "aria-hidden": "true" },
            });
          }

          mkEl(rowEl, "span", {
            cls: "pf-org-tree-label",
            text: f.name,
            attr: { title: f.path || f.name },
          });
          if (cnt > 0) {
            mkEl(rowEl, "span", {
              cls: "pf-org-tree-count pf-tnum",
              text: String(cnt),
            });
          }

          const moreBtn = createPfIconBtn(rowEl, {
            icon: "more-horizontal",
            label: isZh ? "文件夹操作" : "Folder Actions",
            size: 12,
            cls: "pf-org-tree-more",
            testid: `org-folder-more-${f.id}`,
          });
          moreBtn.tabIndex = -1;
          moreBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            this._openFolderMenu(e, f);
          });

          const selectFolder = (preserveFocus: boolean) => {
            this._focusedTreeItem = { tree: "projects", id: f.id };
            if (preserveFocus) this._pendingTreeFocusRestore = true;
            const isCur = this._getFilters().orgFolderId === f.id;
            this._updateFilters({
              orgFolderId: isCur ? "" : f.id,
              collection: "",
              smartView: "all",
            });
          };

          rowEl.addEventListener("focus", () => {
            const allRows = Array.from(
              projScroll.querySelectorAll<HTMLElement>('[role="treeitem"]')
            );
            for (const r of allRows) r.tabIndex = r === rowEl ? 0 : -1;
            this._focusedTreeItem = { tree: "projects", id: f.id };
          });
          rowEl.addEventListener("click", () => selectFolder(true));
          rowEl.addEventListener("keydown", (e: KeyboardEvent) => {
            if (e.isComposing || e.keyCode === 229) return;
            const visibleRows = Array.from(
              projScroll.querySelectorAll<HTMLElement>('[role="treeitem"]')
            );
            const curIdx = visibleRows.indexOf(rowEl);
            if (e.key === "ArrowDown") {
              e.preventDefault();
              e.stopPropagation();
              if (curIdx >= 0 && curIdx + 1 < visibleRows.length) {
                moveTreeFocus(
                  projScroll,
                  visibleRows[curIdx + 1],
                  "projects",
                  "data-pf-org-folder"
                );
              }
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              e.stopPropagation();
              if (curIdx > 0) {
                moveTreeFocus(
                  projScroll,
                  visibleRows[curIdx - 1],
                  "projects",
                  "data-pf-org-folder"
                );
              }
            } else if (e.key === "Home") {
              e.preventDefault();
              e.stopPropagation();
              moveTreeFocus(
                projScroll,
                visibleRows[0] ?? null,
                "projects",
                "data-pf-org-folder"
              );
            } else if (e.key === "End") {
              e.preventDefault();
              e.stopPropagation();
              moveTreeFocus(
                projScroll,
                visibleRows[visibleRows.length - 1] ?? null,
                "projects",
                "data-pf-org-folder"
              );
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              e.stopPropagation();
              if (hasKids && collapsed) {
                this._focusedTreeItem = { tree: "projects", id: f.id };
                this._pendingTreeFocusRestore = true;
                this._collapsedOrgFolders.delete(f.id);
                this._scheduleSaveBaseViewState();
                this._sidebarSig = "";
                this._renderSidebar(this._lastRawItems, this._getFilters());
              } else if (
                hasKids &&
                !collapsed &&
                curIdx >= 0 &&
                curIdx + 1 < visibleRows.length
              ) {
                moveTreeFocus(
                  projScroll,
                  visibleRows[curIdx + 1],
                  "projects",
                  "data-pf-org-folder"
                );
              }
            } else if (e.key === "ArrowLeft") {
              e.preventDefault();
              e.stopPropagation();
              if (hasKids && !collapsed) {
                this._focusedTreeItem = { tree: "projects", id: f.id };
                this._pendingTreeFocusRestore = true;
                this._collapsedOrgFolders.add(f.id);
                this._scheduleSaveBaseViewState();
                this._sidebarSig = "";
                this._renderSidebar(this._lastRawItems, this._getFilters());
              } else if (f.parent_id) {
                const parentRow = visibleRows.find(
                  (r) => r.getAttribute("data-pf-org-folder") === f.parent_id
                );
                moveTreeFocus(
                  projScroll,
                  parentRow ?? null,
                  "projects",
                  "data-pf-org-folder"
                );
              }
            } else if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              selectFolder(true);
            } else if (e.key === "F2") {
              e.preventDefault();
              e.stopPropagation();
              this._inlineFolderAction = {
                kind: "rename",
                folderId: f.id,
                currentName: f.name,
              };
              this._sidebarSig = "";
              this._renderSidebar(this._lastRawItems, this._getFilters());
            } else if (e.key === "Delete" || e.key === "Backspace") {
              e.preventDefault();
              e.stopPropagation();
              this._requestDeleteOrgFolder(f);
            }
          });
          rowEl.addEventListener("contextmenu", (e) =>
            this._openFolderMenu(e, f)
          );
          this._bindFolderDropTarget(rowEl, f, hasKids, collapsed);

          if (!collapsed) {
            renderOrgNodes(f.id, depth + 1);
            if (
              this._inlineFolderAction?.kind === "create" &&
              this._inlineFolderAction.parentId === f.id
            ) {
              this._renderInlineFolderInput(
                projScroll,
                isZh ? "子文件夹名称…" : "Subfolder name…",
                "",
                (val) => void this._createOrgFolder(val, f.id)
              );
            }
          }
        }
      };

      renderOrgNodes(null, 0);
      // Set roving tabindex=0 on the focused/active/first project tree item
      if (projTreeRows.length > 0) {
        const preferredId =
          this._focusedTreeItem?.tree === "projects"
            ? this._focusedTreeItem.id
            : filters.orgFolderId || "";
        const rovingTarget =
          (preferredId
            ? projTreeRows.find(
                (r) => r.getAttribute("data-pf-org-folder") === preferredId
              )
            : null) ?? projTreeRows[0];
        rovingTarget.tabIndex = 0;
      }

      if (
        this._inlineFolderAction?.kind === "create" &&
        this._inlineFolderAction.parentId === null
      ) {
        this._renderInlineFolderInput(
          projScroll,
          isZh ? "新建项目文件夹…" : "New project folder…",
          "",
          (val) => void this._createOrgFolder(val, null)
        );
      }
      if (folders.length === 0 && !this._inlineFolderAction) {
        mkEl(projScroll, "div", {
          cls: "pf-org-empty-guide",
          text: isZh
            ? "点右上角 + 新建课题 · 拖入文献或按 G 归类（独立于下方 Zotero 只读目录）"
            : "Click + to create a project · drag papers or press G (separate from Zotero)",
          attr: { "data-pf-testid": "org-empty-guide" },
        });
      } else {
        const hasAnyAssigned =
          Object.values(this._orgTree?.memberships ?? {}).some(
            (ids) => Array.isArray(ids) && ids.length > 0
          ) || folders.some((f) => (f.count ?? 0) > 0);
        if (!hasAnyAssigned && !this._inlineFolderAction) {
          mkEl(projScroll, "div", {
            cls: "pf-org-empty-guide",
            text: isZh
              ? "拖入文献或按 G 归入课题 · 独立于下方 Zotero 只读目录"
              : "Drag papers or press G to organize · separate from Zotero",
            attr: { "data-pf-testid": "org-empty-guide" },
          });
        }
      }

      projScrollEl = projScroll;
    }

    // Card 2: Disconnected Floating Zotero Collections Card (independent scroll + click title to collapse + expand/collapse all)
    if (zoteroSet.size > 0) {
      const zotAllExpanded =
        zotExpandableParents.length > 0 &&
        zotExpandableParents.every((p) => !this._collapsedZoteroNodes.has(p));

      const zotCard = mkEl(cardsStack, "section", {
        cls: `pf-org-card pf-org-card--zotero${this._zoteroCardCollapsed ? " is-panel-collapsed" : ""}`,
        attr: { "data-pf-testid": "org-card-zotero" },
      });
      const zotHead = mkEl(zotCard, "div", { cls: "pf-org-card-head" });
      const zotTitleBtn = mkEl(zotHead, "button", {
        cls: "pf-org-card-toggle",
        attr: {
          type: "button",
          "aria-expanded": String(!this._zoteroCardCollapsed),
          "data-pf-testid": "org-zotero-panel-toggle",
          title: isZh
            ? "点击收缩/展开 Zotero 集合面板"
            : "Click to collapse/expand Zotero Collections panel",
        },
      });
      const zotPanelChev = mkEl(zotTitleBtn, "span", {
        cls: "pf-org-panel-chev",
      });
      setPfIcon(
        zotPanelChev,
        this._zoteroCardCollapsed ? "chevron-right" : "chevron-down",
        12
      );
      mkEl(zotTitleBtn, "span", {
        cls: "pf-org-section-label",
        text: isZh ? "Zotero 集合" : "Zotero Collections",
      });
      mkEl(zotTitleBtn, "span", {
        cls: "pf-org-readonly-badge",
        text: isZh ? "只读" : "Read-only",
      });
      zotTitleBtn.addEventListener("click", () => {
        this._zoteroCardCollapsed = !this._zoteroCardCollapsed;
        this._sidebarSig = "";
        this._renderSidebar(this._lastRawItems, this._getFilters());
      });

      const zotActions = mkEl(zotHead, "div", { cls: "pf-org-card-actions" });
      if (zotExpandableParents.length > 0 && !this._zoteroCardCollapsed) {
        const toggleAllZotBtn = createPfIconBtn(zotActions, {
          icon: zotAllExpanded ? "chevrons-down-up" : "chevrons-up-down",
          label: zotAllExpanded
            ? isZh
              ? "收起全部 Zotero 子集合"
              : "Collapse all Zotero subcollections"
            : isZh
              ? "展开全部 Zotero 子集合"
              : "Expand all Zotero subcollections",
          size: 13,
          cls: "pf-org-card-action",
          testid: "org-zotero-toggle-all",
        });
        toggleAllZotBtn.setAttribute("aria-expanded", String(zotAllExpanded));
        toggleAllZotBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (zotAllExpanded) {
            for (const p of zotExpandableParents) {
              this._collapsedZoteroNodes.add(p);
            }
          } else {
            this._collapsedZoteroNodes.clear();
          }
          this._scheduleSaveBaseViewState();
          this._sidebarSig = "";
          this._renderSidebar(this._lastRawItems, this._getFilters());
        });
      }

      if (!this._zoteroCardCollapsed) {
        const zotScroll = mkEl(zotCard, "div", {
          cls: "pf-org-card-scroll pf-org-zotero-scroll",
          attr: {
            role: "tree",
            "aria-label": isZh ? "Zotero 集合" : "Zotero Collections",
            "data-pf-testid": "org-zotero-scroll",
          },
        });
        const zotTreeRows: HTMLElement[] = [];

        const renderZotNodes = (parent: string, depth: number) => {
          for (const fullPath of zotKids.get(parent) ?? []) {
            const kids = zotKids.get(fullPath) ?? [];
            const hasKids = kids.length > 0;
            const collapsed = this._collapsedZoteroNodes.has(fullPath);
            const name = fullPath.split("/").pop() || fullPath;
            const cnt = zoteroSet.get(fullPath)?.size ?? 0;
            const active = filters.collection === fullPath;
            const rowAttr: Record<string, string> = {
              role: "treeitem",
              tabindex: "-1",
              "aria-selected": String(active),
              "aria-level": String(depth + 1),
              "data-pf-zotero-col": fullPath,
            };
            if (hasKids) rowAttr["aria-expanded"] = String(!collapsed);
            const rowEl = mkEl(zotScroll, "div", {
              cls: `pf-org-tree-row${active ? " is-active" : ""}${depth > 0 ? " is-nested" : ""}`,
              attr: rowAttr,
            });
            rowEl.style.paddingLeft = `${8 + depth * 14}px`;
            zotTreeRows.push(rowEl);
            if (hasKids) {
              const chev = mkEl(rowEl, "button", {
                cls: "pf-org-tree-chev",
                attr: {
                  type: "button",
                  tabindex: "-1",
                  "aria-label": collapsed
                    ? isZh
                      ? "展开"
                      : "Expand"
                    : isZh
                      ? "收起"
                      : "Collapse",
                  "aria-expanded": String(!collapsed),
                },
              });
              setPfIcon(chev, collapsed ? "chevron-right" : "chevron-down", 12);
              chev.addEventListener("click", (e) => {
                e.stopPropagation();
                this._focusedTreeItem = { tree: "zotero", id: fullPath };
                this._pendingTreeFocusRestore = true;
                if (collapsed) this._collapsedZoteroNodes.delete(fullPath);
                else this._collapsedZoteroNodes.add(fullPath);
                this._scheduleSaveBaseViewState();
                this._sidebarSig = "";
                this._renderSidebar(this._lastRawItems, this._getFilters());
              });
            } else {
              const fIco = mkEl(rowEl, "span", {
                cls: "pf-org-tree-ico",
                attr: { "aria-hidden": "true" },
              });
              setPfIcon(fIco, "folder", 12);
            }
            mkEl(rowEl, "span", {
              cls: "pf-org-tree-label",
              text: name,
              attr: { title: fullPath },
            });
            if (cnt > 0) {
              mkEl(rowEl, "span", {
                cls: "pf-org-tree-count pf-tnum",
                text: String(cnt),
              });
            }
            const selectCollection = (preserveFocus: boolean) => {
              this._focusedTreeItem = { tree: "zotero", id: fullPath };
              if (preserveFocus) this._pendingTreeFocusRestore = true;
              const isCur = this._getFilters().collection === fullPath;
              this._updateFilters({
                collection: isCur ? "" : fullPath,
                orgFolderId: "",
                smartView: "all",
              });
            };
            rowEl.addEventListener("focus", () => {
              const allRows = Array.from(
                zotScroll.querySelectorAll<HTMLElement>('[role="treeitem"]')
              );
              for (const r of allRows) r.tabIndex = r === rowEl ? 0 : -1;
              this._focusedTreeItem = { tree: "zotero", id: fullPath };
            });
            rowEl.addEventListener("click", () => selectCollection(true));
            rowEl.addEventListener("keydown", (e: KeyboardEvent) => {
              if (e.isComposing || e.keyCode === 229) return;
              const visibleRows = Array.from(
                zotScroll.querySelectorAll<HTMLElement>('[role="treeitem"]')
              );
              const curIdx = visibleRows.indexOf(rowEl);
              if (e.key === "ArrowDown") {
                e.preventDefault();
                e.stopPropagation();
                if (curIdx >= 0 && curIdx + 1 < visibleRows.length) {
                  moveTreeFocus(
                    zotScroll,
                    visibleRows[curIdx + 1],
                    "zotero",
                    "data-pf-zotero-col"
                  );
                }
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                e.stopPropagation();
                if (curIdx > 0) {
                  moveTreeFocus(
                    zotScroll,
                    visibleRows[curIdx - 1],
                    "zotero",
                    "data-pf-zotero-col"
                  );
                }
              } else if (e.key === "Home") {
                e.preventDefault();
                e.stopPropagation();
                moveTreeFocus(
                  zotScroll,
                  visibleRows[0] ?? null,
                  "zotero",
                  "data-pf-zotero-col"
                );
              } else if (e.key === "End") {
                e.preventDefault();
                e.stopPropagation();
                moveTreeFocus(
                  zotScroll,
                  visibleRows[visibleRows.length - 1] ?? null,
                  "zotero",
                  "data-pf-zotero-col"
                );
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                e.stopPropagation();
                if (hasKids && collapsed) {
                  this._focusedTreeItem = { tree: "zotero", id: fullPath };
                  this._pendingTreeFocusRestore = true;
                  this._collapsedZoteroNodes.delete(fullPath);
                  this._scheduleSaveBaseViewState();
                  this._sidebarSig = "";
                  this._renderSidebar(this._lastRawItems, this._getFilters());
                } else if (
                  hasKids &&
                  !collapsed &&
                  curIdx >= 0 &&
                  curIdx + 1 < visibleRows.length
                ) {
                  moveTreeFocus(
                    zotScroll,
                    visibleRows[curIdx + 1],
                    "zotero",
                    "data-pf-zotero-col"
                  );
                }
              } else if (e.key === "ArrowLeft") {
                e.preventDefault();
                e.stopPropagation();
                if (hasKids && !collapsed) {
                  this._focusedTreeItem = { tree: "zotero", id: fullPath };
                  this._pendingTreeFocusRestore = true;
                  this._collapsedZoteroNodes.add(fullPath);
                  this._scheduleSaveBaseViewState();
                  this._sidebarSig = "";
                  this._renderSidebar(this._lastRawItems, this._getFilters());
                } else if (parent) {
                  const parentRow = visibleRows.find(
                    (r) => r.getAttribute("data-pf-zotero-col") === parent
                  );
                  moveTreeFocus(
                    zotScroll,
                    parentRow ?? null,
                    "zotero",
                    "data-pf-zotero-col"
                  );
                }
              } else if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                selectCollection(true);
              }
            });
            if (!collapsed) renderZotNodes(fullPath, depth + 1);
          }
        };
        renderZotNodes("", 0);

        if (zotTreeRows.length > 0) {
          const preferredPath =
            this._focusedTreeItem?.tree === "zotero"
              ? this._focusedTreeItem.id
              : filters.collection || "";
          const rovingTarget =
            (preferredPath
              ? zotTreeRows.find(
                  (r) => r.getAttribute("data-pf-zotero-col") === preferredPath
                )
              : null) ?? zotTreeRows[0];
          rovingTarget.tabIndex = 0;
        }

        zotScrollEl = zotScroll;
      }
    }

    // Restore keyboard focus to the previously focused tree node across sidebar rebuilds
    if (restoreFocusTree && !this._inlineFolderAction) {
      const targetTree =
        restoreFocusTree.tree === "projects" ? projScrollEl : zotScrollEl;
      const attrName =
        restoreFocusTree.tree === "projects"
          ? "data-pf-org-folder"
          : "data-pf-zotero-col";
      if (targetTree) {
        const allItems = Array.from(
          targetTree.querySelectorAll<HTMLElement>('[role="treeitem"]')
        );
        const match =
          allItems.find(
            (r) => r.getAttribute(attrName) === restoreFocusTree!.id
          ) ??
          allItems[0] ??
          null;
        if (match) {
          for (const r of allItems) r.tabIndex = r === match ? 0 : -1;
          try {
            match.focus({ preventScroll: true });
          } catch {
            match.focus();
          }
        }
      }
    }

    // Restore independent card scroll positions AFTER all flex cards are appended
    // so flex heights are final and Chromium never clamps scrollTop down to 0.
    // GAP-BASE-13: Store & cancel rAF handle and guard scroll listeners against transient clamp to 0.
    const targetProjScroll = this._projectsScrollTop;
    const targetZotScroll = this._zoteroScrollTop;
    const restoreCardScrolls = () => {
      this._restoringSidebarScroll = true;
      try {
        if (projScrollEl && projScrollEl.isConnected) {
          projScrollEl.scrollTop = targetProjScroll;
        }
        if (zotScrollEl && zotScrollEl.isConnected) {
          zotScrollEl.scrollTop = targetZotScroll;
        }
      } finally {
        this._restoringSidebarScroll = false;
      }
    };
    restoreCardScrolls();
    if (typeof requestAnimationFrame === "function") {
      this._sidebarScrollRafId = requestAnimationFrame(() => {
        this._sidebarScrollRafId = null;
        restoreCardScrolls();
      });
    }
    if (projScrollEl) {
      const el = projScrollEl;
      el.addEventListener(
        "scroll",
        () => {
          if (this._restoringSidebarScroll) return;
          if (
            el.scrollTop === 0 &&
            this._projectsScrollTop > 0 &&
            (this._sidebarScrollRafId !== null ||
              el.scrollHeight <= el.clientHeight)
          ) {
            return;
          }
          if (
            el.scrollTop > 0 &&
            this._sidebarScrollRafId !== null &&
            typeof cancelAnimationFrame === "function"
          ) {
            cancelAnimationFrame(this._sidebarScrollRafId);
            this._sidebarScrollRafId = null;
          }
          this._projectsScrollTop = el.scrollTop;
        },
        { passive: true }
      );
    }
    if (zotScrollEl) {
      const el = zotScrollEl;
      el.addEventListener(
        "scroll",
        () => {
          if (this._restoringSidebarScroll) return;
          if (
            el.scrollTop === 0 &&
            this._zoteroScrollTop > 0 &&
            (this._sidebarScrollRafId !== null ||
              el.scrollHeight <= el.clientHeight)
          ) {
            return;
          }
          if (
            el.scrollTop > 0 &&
            this._sidebarScrollRafId !== null &&
            typeof cancelAnimationFrame === "function"
          ) {
            cancelAnimationFrame(this._sidebarScrollRafId);
            this._sidebarScrollRafId = null;
          }
          this._zoteroScrollTop = el.scrollTop;
        },
        { passive: true }
      );
    }
  }

  private _closeDockPopover(): void {
    if (!this._openDockPopover) return;
    const prev = this._openDockPopover;
    this._openDockPopover = null;
    if (prev === "move") {
      this._dockMoveSearchQuery = "";
    }
    this.plugin.layerStack?.unregister(`pf-base-dock-${prev}`);
    if (this._selectionSlotEl) {
      this._renderSelectionBar(this._selectionSlotEl, this._currentFlatItems);
    }
  }

  private _toggleDockPopover(kind: "move" | "export"): void {
    const prev = this._openDockPopover;
    if (prev) this.plugin.layerStack?.unregister(`pf-base-dock-${prev}`);
    if (prev === kind) {
      this._openDockPopover = null;
      if (kind === "move") this._dockMoveSearchQuery = "";
    } else {
      this._openDockPopover = kind;
      if (kind !== "move") this._dockMoveSearchQuery = "";
      this.plugin.layerStack?.register(
        `pf-base-dock-${kind}`,
        () => {
          this._closeDockPopover();
        },
        {
          priority: LAYER_PRIORITY.popover,
          element: this._selectionSlotEl ?? this.containerEl,
        }
      );
    }
    if (this._selectionSlotEl) {
      this._renderSelectionBar(this._selectionSlotEl, this._currentFlatItems);
    }
  }

  private async _copyToClipboard(text: string, okMsg: string): Promise<void> {
    try {
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.writeText === "function"
      ) {
        await navigator.clipboard.writeText(text);
      }
      this._notifyToast(okMsg, "success");
    } catch {
      this._notifyToast(okMsg, "info");
    }
  }

  private async _hydrateMemoryForRows(
    rows: BasePaperRowDto[]
  ): Promise<Record<string, PaperMemoryCardDto | null>> {
    const out: Record<string, PaperMemoryCardDto | null> = {};
    const client = this.plugin.getClient?.() as
      | { getMemoryCard?: (k: string) => Promise<PaperMemoryCardDto | null> }
      | undefined;
    const missing: BasePaperRowDto[] = [];
    for (const r of rows) {
      if (this._memoryCache.has(r.zotero_key)) {
        out[r.zotero_key] = this._memoryCache.get(r.zotero_key) ?? null;
      } else if (typeof client?.getMemoryCard === "function") {
        missing.push(r);
      }
    }
    if (missing.length > 0 && typeof client?.getMemoryCard === "function") {
      await Promise.all(
        missing.slice(0, 20).map(async (r) => {
          try {
            const card = await client.getMemoryCard!(r.zotero_key);
            this._memoryCache.set(r.zotero_key, card ?? null);
            out[r.zotero_key] = card ?? null;
          } catch {
            out[r.zotero_key] = null;
          }
        })
      );
    }
    return out;
  }

  private async _exportReviewMatrix(
    rows: BasePaperRowDto[],
    createNote: boolean
  ): Promise<void> {
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const memMap = await this._hydrateMemoryForRows(rows);
    const md = buildReviewEvidenceMatrixMarkdown(rows, memMap);
    if (createNote) {
      const vault = (this.app ?? this.plugin.app)?.vault as
        | { create?: (p: string, data: string) => Promise<obsidian.TFile> }
        | undefined;
      const stamp = new Date().toISOString().slice(0, 10);
      const filePath = `Review-Evidence-Matrix-${stamp}.md`;
      if (typeof vault?.create === "function") {
        try {
          const title = isZh
            ? `# 综述证据矩阵 (${rows.length} 篇)\n\n`
            : `# Review Evidence Matrix (${rows.length} papers)\n\n`;
          const file = await vault.create(filePath, `${title}${md}\n`);
          void openVaultFileSafely(this.app ?? this.plugin.app, {
            filePath: file?.path || filePath,
            preferRootLeaf: true,
          });
          this._notifyToast(
            isZh ? `已生成笔记 ${filePath}` : `Created ${filePath}`,
            "success"
          );
          return;
        } catch {
          // Fall back to clipboard copy if file exists or vault mock lacks create
        }
      }
    }
    await this._copyToClipboard(
      md,
      isZh
        ? `已复制 ${rows.length} 篇综述证据矩阵 (Markdown)`
        : `Copied Review Evidence Matrix (${rows.length} papers)`
    );
  }

  private _downloadCsv(rows: BasePaperRowDto[]): void {
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const foldersByKey: Record<string, string[]> = {};
    for (const r of rows) {
      foldersByKey[r.zotero_key] = this._folderNamesForPaper(r);
    }
    const csv = buildPapersCsv(rows, foldersByKey);
    try {
      if (
        typeof Blob !== "undefined" &&
        typeof URL?.createObjectURL === "function"
      ) {
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const doc = this.containerEl?.ownerDocument || document;
        const a = doc.createElement("a");
        a.href = url;
        a.download = `paperforge-export-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      // Fallback for JSDOM
    }
    this._notifyToast(
      isZh
        ? `已导出 ${rows.length} 篇文献 (CSV)`
        : `Exported ${rows.length} papers (CSV)`,
      "success"
    );
  }

  private async _fillMissingPdfs(rows: BasePaperRowDto[]): Promise<void> {
    const targets = rows.filter((r) => this._isRowMissingPdf(r));
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    if (targets.length === 0 || this._fillPdfBusy) return;
    const client = this.plugin.getClient?.() as
      | {
          nativeFetchRun?: PaperForgeClient["nativeFetchRun"];
          nativeFetchUnlock?: PaperForgeClient["nativeFetchUnlock"];
          sync?: () => Promise<unknown>;
        }
      | undefined;
    if (typeof client?.nativeFetchRun !== "function") {
      this._notifyToast(
        isZh
          ? "当前引擎版本不支持自动补抓 PDF，请更新内核版本"
          : "PDF fetch unavailable on current engine version",
        "warning"
      );
      return;
    }
    const toastId = "pf-fill-pdf-progress";
    this._fillPdfBusy = true;
    this._fillPdfCancelled = false;
    this._fillPdfProgress = { current: 0, total: targets.length };
    this._syncSelectionUi();
    this.plugin.setLocalFetchTask?.({
      current: 0,
      total: targets.length,
      phase: isZh
        ? `准备补抓 ${targets.length} 篇缺失 PDF`
        : `Preparing ${targets.length} missing PDFs`,
    });
    this._notifyToast(
      isZh
        ? `正在补抓 PDF (0/${targets.length})…`
        : `Fetching PDFs (0/${targets.length})…`,
      "info",
      { id: toastId, durationMs: 60000 }
    );
    let okCount = 0;
    let localFallbackCount = 0;
    let emptyQueryCount = 0;
    let summaryShown = false;
    const failedRows: BasePaperRowDto[] = [];
    const failedReasons = new Map<string, string>();
    const loginWallRows: BasePaperRowDto[] = [];
    let firstLoginWallUrl = "";
    const attemptedKeys: string[] = [];
    const buildQueryForRow = (row: BasePaperRowDto): string => {
      const pmid = String((row as { pmid?: string }).pmid || "").trim();
      return (
        (row.doi || "").trim() ||
        (pmid ? `pmid:${pmid}` : "") ||
        (row.title || "").trim()
      );
    };
    const batchItemId = (row: BasePaperRowDto, idx: number) =>
      `refill:${row.zotero_key || idx}`;
    this.plugin.beginFetchBatch?.(
      targets.map((row, idx) => ({
        id: batchItemId(row, idx),
        query: buildQueryForRow(row) || row.zotero_key,
        title: row.title || row.doi || row.zotero_key,
        doi: row.doi || undefined,
        targetZoteroKey: row.zotero_key,
      })),
      { openDetails: true }
    );
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (this._fillPdfCancelled) {
          this.plugin.updateFetchBatchItem?.(batchItemId(targets[i], i), {
            stage: "failed",
            stepLabel: isZh ? "已取消" : "Cancelled",
            statusText: isZh ? "批次已停止" : "Batch stopped",
          });
          continue;
        }
        const row = targets[i];
        const bId = batchItemId(row, i);
        const step = i + 1;
        const shortTitle = (row.title || row.doi || row.zotero_key || "").slice(
          0,
          28
        );
        this._fillPdfProgress = { current: step, total: targets.length };
        this._syncSelectionUi();
        this.plugin.setLocalFetchTask?.({
          current: step,
          total: targets.length,
          key: row.zotero_key,
          phase: isZh
            ? `补抓第 ${step}/${targets.length} 篇 · ${shortTitle}`
            : `Fetching ${step}/${targets.length} · ${shortTitle}`,
        });
        this._notifyToast(
          isZh
            ? `正在补抓 PDF (${step}/${targets.length})：${shortTitle}`
            : `Fetching PDF (${step}/${targets.length}): ${shortTitle}`,
          "info",
          { id: toastId, durationMs: 60000 }
        );
        const query = buildQueryForRow(row);
        if (!query) {
          emptyQueryCount += 1;
          failedRows.push(row);
          const msg = isZh
            ? "缺少 DOI、PMID 和标题，无法自动定位"
            : "Missing DOI, PMID, and title";
          failedReasons.set(row.zotero_key, msg);
          this.plugin.updateFetchBatchItem?.(bId, {
            stage: "failed",
            stepLabel: isZh ? "无法定位" : "No metadata",
            statusText: msg,
            nextActionHint: isZh
              ? "请补充文献元数据，或直接将 PDF 拖入文献库。"
              : "Add DOI/PMID metadata or drag the PDF into the library.",
          });
          continue;
        }
        this.plugin.updateFetchBatchItem?.(bId, {
          stage: "downloading",
          stepLabel: isZh ? "2/3 下载中" : "2/3 Downloading",
          statusText: isZh
            ? "已定位检索词，正在尝试开放获取与校园网通道…"
            : "Attempting open-access and campus channels…",
        });
        attemptedKeys.push(row.zotero_key);
        try {
          const res = await client.nativeFetchRun(query, {
            autoSync: false,
            targetZoteroKey: row.zotero_key,
          });
          if (!res) {
            failedRows.push(row);
            this.plugin.updateFetchBatchItem?.(bId, {
              stage: "failed",
              stepLabel: isZh ? "抓取失败" : "Failed",
              statusText: isZh ? "未收到抓取引擎返回" : "Empty response",
              nextActionHint: isZh
                ? "可重试或手动下载 PDF 后拖入。"
                : "Retry or drag the PDF manually.",
            });
            continue;
          }
          const fetchObj = (res.fetch || {}) as Record<string, unknown>;
          const srcLabel = String(fetchObj.source || fetchObj.provider || "");
          const candidateUrl = String(
            fetchObj.manual_url || fetchObj.url || ""
          ).trim();
          const isOfflineStaged =
            res.zotero_offline === true ||
            String(fetchObj.zotero_status || "").toLowerCase() ===
              "staged_locally";
          if (checkCanonicalFetchSuccess(res)) {
            okCount += 1;
            if (isOfflineStaged) localFallbackCount += 1;
            this.plugin.updateFetchBatchItem?.(bId, {
              stage: "done",
              source: srcLabel || undefined,
              stepLabel: isZh ? "已完成" : "Done",
              statusText: isOfflineStaged
                ? isZh
                  ? "已下载并暂存本地（Zotero 启动后自动写回）"
                  : "Saved locally (will sync when Zotero starts)"
                : isZh
                  ? "已下载 PDF 并写回 Zotero"
                  : "Downloaded and saved to Zotero",
              resolvedKey: row.zotero_key,
              localPdfPath:
                typeof fetchObj.pdf_path === "string"
                  ? fetchObj.pdf_path
                  : undefined,
            });
          } else {
            failedRows.push(row);
            if (checkCanonicalFetchLoginWall(res)) {
              loginWallRows.push(row);
              if (!firstLoginWallUrl && candidateUrl) {
                firstLoginWallUrl = candidateUrl;
              }
              this.plugin.updateFetchBatchItem?.(bId, {
                stage: "needs_login",
                source: srcLabel || undefined,
                manualUrl: candidateUrl || undefined,
                stepLabel: isZh ? "需登录/验证" : "Needs login",
                statusText: isZh
                  ? "命中网站验证或需要学校 WebVPN 登录"
                  : "Hit anti-bot check or requires WebVPN login",
                nextActionHint: isZh
                  ? "请点「在 Chrome 打开」完成登录或验证后自动重试。"
                  : "Click 'Open in Chrome' to sign in, then retry.",
              });
            } else {
              const rawErr = String(
                fetchObj.error ||
                  fetchObj.message ||
                  (res as { error?: unknown }).error ||
                  ""
              ).trim();
              const plainErr = rawErr
                ? formatHumanError(rawErr)
                : isZh
                  ? "未找到可下载的免费全文"
                  : "No downloadable PDF found";
              this.plugin.updateFetchBatchItem?.(bId, {
                stage: "failed",
                source: srcLabel || undefined,
                manualUrl: candidateUrl || undefined,
                stepLabel: isZh ? "未能获取" : "Not found",
                statusText: plainErr,
                nextActionHint: isZh
                  ? "如校内有权限，请先登录 WebVPN 或手动下载后拖入。"
                  : "Try signing into WebVPN or drag the PDF manually.",
              });
            }
          }
        } catch (err) {
          failedRows.push(row);
          this.plugin.updateFetchBatchItem?.(bId, {
            stage: "failed",
            stepLabel: isZh ? "异常" : "Error",
            statusText: formatHumanError(err),
            nextActionHint: isZh
              ? "可点击重试，或检查网络 / 代理设置。"
              : "Retry or check network/proxy settings.",
          });
        }
      }
      if (okCount > 0 && typeof client.sync === "function") {
        this.plugin.setLocalFetchTask?.({
          current: targets.length,
          total: targets.length,
          phase: isZh ? "写回文献库与刷新索引…" : "Syncing fetched PDFs…",
        });
        try {
          await client.sync();
        } catch {
          // Zotero may be offline; local PDFs are already archived
        }
      }
      const triggerLoginWallUnlock = () => {
        const blocked = [...loginWallRows];
        const firstBlocked = blocked[0];
        if (typeof client.nativeFetchUnlock === "function") {
          void client
            .nativeFetchUnlock({
              url: firstLoginWallUrl || undefined,
              doi: firstBlocked?.doi?.trim() || undefined,
              wait: true,
            })
            .then((u) => {
              if (u?.unlocked || u?.completed) {
                void this._fillMissingPdfs(blocked);
              }
            })
            .catch(() => {
              // Fall back to opening Orb fetch drawer on unlock RPC error
              const ws = (this.app ?? this.plugin.app)
                ?.workspace as unknown as {
                trigger?: (name: string, payload?: unknown) => void;
              };
              ws?.trigger?.("paperforge:open-orb-tool", {
                tool: "fetch",
                orgFolderId: this._getFilters().orgFolderId || null,
                prefillQueries: blocked
                  .map((r) => buildQueryForRow(r) || r.zotero_key)
                  .filter(Boolean),
                autoSubmit: false,
                targetZoteroKey: firstBlocked?.zotero_key,
              });
            });
          return;
        }
        const ws = (this.app ?? this.plugin.app)?.workspace as unknown as {
          trigger?: (name: string, payload?: unknown) => void;
        };
        ws?.trigger?.("paperforge:open-orb-tool", {
          tool: "fetch",
          orgFolderId: this._getFilters().orgFolderId || null,
          prefillQueries: blocked
            .map((r) => buildQueryForRow(r) || r.zotero_key)
            .filter(Boolean),
          autoSubmit: false,
          targetZoteroKey: firstBlocked?.zotero_key,
        });
      };
      const emptyQueryNote =
        emptyQueryCount > 0
          ? isZh
            ? `（含 ${emptyQueryCount} 篇缺少标题/DOI 无法检索）`
            : ` (${emptyQueryCount} missing title/DOI)`
          : "";
      const actionOpts =
        loginWallRows.length > 0
          ? {
              undoLabel: isZh ? "打开 Chrome 解锁" : "Unlock in Chrome",
              onUndo: triggerLoginWallUnlock,
            }
          : failedRows.length > 0
            ? {
                undoLabel: isZh ? "重试失败项" : "Retry Failed",
                onUndo: () => {
                  const retryList = [...failedRows];
                  void this._fillMissingPdfs(retryList);
                },
              }
            : {};
      if (this._fillPdfCancelled) {
        this._notifyToast(
          isZh
            ? `已取消补抓：成功 ${okCount} 篇，失败 ${failedRows.length} 篇${emptyQueryNote}`
            : `PDF fetch cancelled: ${okCount} succeeded, ${failedRows.length} failed${emptyQueryNote}`,
          failedRows.length > 0 ? "warning" : "info",
          { id: toastId, durationMs: 7000, ...actionOpts }
        );
      } else if (loginWallRows.length > 0) {
        const prefixZh =
          okCount > 0
            ? `已成功补抓 ${okCount}/${targets.length} 篇 PDF，`
            : `未能自动获取这 ${targets.length} 篇 PDF，`;
        this._notifyToast(
          isZh
            ? `${prefixZh}${loginWallRows.length} 篇命中登录/验证墙，请打开 Chrome 解锁${emptyQueryNote}`
            : `Fetched ${okCount}/${targets.length} PDFs; ${loginWallRows.length} require Chrome login unlock${emptyQueryNote}`,
          "warning",
          { id: toastId, durationMs: 9000, ...actionOpts }
        );
      } else if (localFallbackCount > 0) {
        const failSuffix =
          failedRows.length > 0
            ? isZh
              ? `，${failedRows.length} 篇失败`
              : `, ${failedRows.length} failed`
            : "";
        this._notifyToast(
          isZh
            ? `已补抓 ${okCount}/${targets.length} 篇 PDF${failSuffix}${emptyQueryNote}（Zotero 离线，已保存至本地库，Zotero 启动后可同步写回）`
            : `Fetched ${okCount}/${targets.length} PDFs${failSuffix}${emptyQueryNote} (Zotero offline — saved to local vault fallback)`,
          "warning",
          { id: toastId, durationMs: 7000, ...actionOpts }
        );
      } else if (okCount > 0 && failedRows.length > 0) {
        this._notifyToast(
          isZh
            ? `已成功补抓 ${okCount}/${targets.length} 篇 PDF（${failedRows.length} 篇失败）${emptyQueryNote}`
            : `Fetched ${okCount}/${targets.length} PDFs (${failedRows.length} failed)${emptyQueryNote}`,
          "warning",
          { id: toastId, durationMs: 7000, ...actionOpts }
        );
      } else if (okCount > 0) {
        this._notifyToast(
          isZh
            ? `已成功补抓 ${okCount}/${targets.length} 篇 PDF`
            : `Fetched ${okCount}/${targets.length} missing PDFs`,
          "success",
          { id: toastId, durationMs: 5500 }
        );
      } else {
        this._notifyToast(
          isZh
            ? `未能自动获取这 ${targets.length} 篇 PDF（失败 ${failedRows.length || targets.length} 篇${emptyQueryNote || "，可能需要机构 VPN 或手动下载"}）`
            : `Could not auto-fetch ${targets.length} PDFs (${failedRows.length || targets.length} failed${emptyQueryNote})`,
          "warning",
          { id: toastId, durationMs: 7000, ...actionOpts }
        );
      }
      void failedReasons;
      this.plugin.finishFetchBatch?.({
        total: targets.length,
        ok: okCount,
        needsLogin: loginWallRows.length,
        failed: Math.max(0, failedRows.length - loginWallRows.length),
        onUnlockChrome:
          loginWallRows.length > 0 ? triggerLoginWallUnlock : undefined,
        onRetryFailed:
          failedRows.length > 0
            ? () => {
                const retryList = [...failedRows];
                void this._fillMissingPdfs(retryList);
              }
            : undefined,
      });
      summaryShown = true;
      if (attemptedKeys.length > 0) {
        try {
          await this.plugin.refreshBaseSnapshot(
            targets.map((r) => r.zotero_key)
          );
        } catch {
          // Non-fatal: summary toast has already been surfaced
        }
      }
    } finally {
      if (!summaryShown) {
        this.plugin.toastQueue?.dismiss(toastId);
      }
      this._fillPdfBusy = false;
      this._fillPdfCancelled = false;
      this._fillPdfProgress = null;
      this.plugin.setLocalFetchTask?.(null);
      this._syncSelectionUi();
    }
  }

  /** Surgical selection update: O(1) delta update on affected row/checkbox nodes only (<0.05ms). */
  private _syncSelectionUi(changedKeys?: Iterable<string>): void {
    const flatItems = this._currentFlatItems;
    if (this._selectedKeys.size === 0 && this._openDockPopover) {
      const prev = this._openDockPopover;
      this._openDockPopover = null;
      this.plugin.layerStack?.unregister(`pf-base-dock-${prev}`);
    }
    if (this._tbodyEl) {
      const syncKey = (key: string) => {
        const sel = this._selectedKeys.has(key);
        const tr = this._rowElByKey.get(key);
        if (tr) tr.classList.toggle("is-selected", sel);
        const cb = this._rowCbByKey.get(key);
        if (cb && cb.checked !== sel) cb.checked = sel;
        if (sel && tr) this._renderedSelectedKeys.add(key);
        else this._renderedSelectedKeys.delete(key);
      };
      if (changedKeys) {
        for (const k of changedKeys) syncKey(k);
      } else {
        for (const k of Array.from(this._renderedSelectedKeys)) {
          if (!this._selectedKeys.has(k)) syncKey(k);
        }
        for (const k of this._selectedKeys) {
          if (!this._renderedSelectedKeys.has(k)) syncKey(k);
        }
      }
    }
    if (this._viewMode === "cards" && this._cardsWrapEl) {
      const cards =
        this._cardsWrapEl.querySelectorAll<HTMLElement>(".pf-paper-card");
      for (const card of Array.from(cards)) {
        const key = card.getAttribute("data-paper-key") || "";
        const sel = this._selectedKeys.has(key);
        card.classList.toggle("is-selected", sel);
        const cb = card.querySelector<HTMLInputElement>(
          "input[data-pf-select-key]"
        );
        if (cb && cb.checked !== sel) cb.checked = sel;
      }
    }
    if (this._selectAllCbEl) {
      const count = this._selectedKeys.size;
      this._selectAllCbEl.checked =
        flatItems.length > 0 && count === flatItems.length;
      this._selectAllCbEl.indeterminate = count > 0 && count < flatItems.length;
    }
    if (this._selectionSlotEl) {
      this._renderSelectionBar(this._selectionSlotEl, flatItems);
    }
  }

  private _renderSelectionBar(
    slot: HTMLElement,
    flatItems: RenderItem[]
  ): void {
    let selectedItems: RenderItem[];
    if (
      this._flatItemByKey.size > 0 &&
      this._selectedKeys.size < flatItems.length / 4
    ) {
      selectedItems = [];
      for (const k of this._selectedKeys) {
        const it = this._flatItemByKey.get(k);
        if (it) selectedItems.push(it);
      }
    } else {
      selectedItems = flatItems.filter((it) =>
        this._selectedKeys.has(it.row.zotero_key)
      );
    }
    const selectedKeys = selectedItems.map((it) => it.row.zotero_key);
    this._dockSelectedItems = selectedItems;

    if (selectedKeys.length === 0) {
      this._tableWrapEl?.classList.remove("has-bulk-dock");
      this._cardsWrapEl?.classList.remove("has-bulk-dock");
      if (this._openDockPopover) {
        const prev = this._openDockPopover;
        this._openDockPopover = null;
        this.plugin.layerStack?.unregister(`pf-base-dock-${prev}`);
      }
      this._dockMoveSearchQuery = "";
      if (slot.childNodes.length > 0) {
        slot.textContent = "";
      }
      this._dockBarEl = null;
      this._dockCountTextEl = null;
      this._dockMoveBtnEl = null;
      this._dockExportBtnEl = null;
      this._dockFillBtnEl = null;
      this._dockFillCancelBtnEl = null;
      this._dockDiagBtnEl = null;
      this._dockParseBtnEl = null;
      this._dockPopoverEl = null;
      return;
    }
    this._tableWrapEl?.classList.add("has-bulk-dock");
    this._cardsWrapEl?.classList.add("has-bulk-dock");

    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const selectedRows = selectedItems.map((it) => it.row);
    const missingPdfRows = selectedRows.filter((r) => this._isRowMissingPdf(r));
    const allSelectedNoPdf =
      selectedRows.length > 0 && missingPdfRows.length === selectedRows.length;
    const diagTarget = selectedItems.find(
      (it) =>
        it.row.needs_diagnostic ||
        it.row.index_status === "needs_repair" ||
        it.row.ocr_status === "failed" ||
        it.row.ocr_status === "done_incomplete"
    );

    // Mount the Bottom-Center Floating Dock bar once (transition 0 -> N), then
    // update count & buttons in place so subsequent row toggles never wipe or bounce.
    const dockMounted =
      this._dockBarEl !== null &&
      this._dockBarEl.parentElement === slot &&
      this._dockCountTextEl !== null &&
      this._dockMoveBtnEl !== null &&
      this._dockExportBtnEl !== null &&
      this._dockParseBtnEl !== null;

    if (!dockMounted) {
      slot.textContent = "";
      this._dockPopoverEl = null;
      this._dockFillBtnEl = null;
      this._dockFillCancelBtnEl = null;
      this._dockDiagBtnEl = null;

      const bar = mkEl(slot, "div", {
        cls: "pf-base-selection-bar pf-floating-dock",
        attr: { "data-pf-testid": "base-selection-bar" },
      });
      this._dockBarEl = bar;

      const countWrap = mkEl(bar, "span", { cls: "pf-dock-count pf-tnum" });
      mkEl(countWrap, "span", { cls: "pf-dock-dot" });
      this._dockCountTextEl = mkEl(countWrap, "span");

      mkEl(bar, "span", { cls: "pf-dock-sep" });

      const moveBtn = mkEl(bar, "button", {
        cls: "pf-dock-btn",
        attr: { type: "button", "data-pf-testid": "dock-move-folder-btn" },
      }) as HTMLButtonElement;
      moveBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this._toggleDockPopover("move");
      });
      this._dockMoveBtnEl = moveBtn;

      const exportBtn = mkEl(bar, "button", {
        cls: "pf-dock-btn",
        attr: { type: "button", "data-pf-testid": "dock-export-btn" },
      }) as HTMLButtonElement;
      exportBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this._toggleDockPopover("export");
      });
      this._dockExportBtnEl = exportBtn;

      const parseBtn = mkEl(bar, "button", {
        cls: "pf-dock-btn",
        attr: { type: "button", "data-pf-testid": "base-run-selected-ocr" },
      }) as HTMLButtonElement;
      parseBtn.addEventListener("click", () => {
        if (parseBtn.disabled) return;
        const keys = this._dockSelectedItems
          .filter((it) => !this._isRowMissingPdf(it.row))
          .map((it) => it.row.zotero_key);
        if (keys.length === 0) return;
        const scope: ActionScope = { kind: "papers", keys };
        if (this.plugin.requestIndexRun) {
          void this.plugin.requestIndexRun(scope);
        } else {
          void this.plugin.requestOcrRun(scope);
        }
      });
      this._dockParseBtnEl = parseBtn;

      const clearBtn = createPfIconBtn(bar, {
        icon: "x",
        label: t("base_clear_selection"),
        size: 14,
        cls: "pf-dock-btn",
        testid: "base-clear-selection",
      });
      clearBtn.addEventListener("click", () => {
        this._selectedKeys.clear();
        this._lastSelectedIdx = null;
        this._syncSelectionUi();
      });
    }

    // In-place updates on the persistent dock bar
    const bar = this._dockBarEl!;
    const parseBtn = this._dockParseBtnEl!;
    const countLabel = t("base_selected_count").replace(
      "{n}",
      String(selectedKeys.length)
    );
    if (this._dockCountTextEl!.textContent !== countLabel) {
      this._dockCountTextEl!.textContent = countLabel;
    }
    const moveLabel = isZh ? "移入项目 ▾" : "Move to Project ▾";
    if (this._dockMoveBtnEl!.textContent !== moveLabel) {
      this._dockMoveBtnEl!.textContent = moveLabel;
    }
    this._dockMoveBtnEl!.classList.toggle(
      "is-active",
      this._openDockPopover === "move"
    );
    const exportLabel = isZh ? "导出 ▾" : "Export ▾";
    if (this._dockExportBtnEl!.textContent !== exportLabel) {
      this._dockExportBtnEl!.textContent = exportLabel;
    }
    this._dockExportBtnEl!.classList.toggle(
      "is-active",
      this._openDockPopover === "export"
    );
    const parseLabel =
      t("base_run_selected_index") || t("base_run_selected_ocr");
    if (parseBtn.textContent !== parseLabel) {
      parseBtn.textContent = parseLabel;
    }
    parseBtn.disabled = allSelectedNoPdf;
    parseBtn.classList.toggle("is-disabled", allSelectedNoPdf);
    parseBtn.setAttribute("aria-disabled", String(allSelectedNoPdf));
    if (allSelectedNoPdf) {
      parseBtn.title = isZh
        ? "所选文献均无 PDF，请先补抓 PDF"
        : "All selected papers have no PDF — fetch PDFs first";
    } else {
      parseBtn.removeAttribute("title");
    }

    if (missingPdfRows.length > 0 || this._fillPdfBusy) {
      const prog = this._fillPdfProgress;
      const fillLabel = this._fillPdfBusy
        ? isZh
          ? `正在补抓 (${prog?.current ?? 0}/${prog?.total ?? missingPdfRows.length})…`
          : `Fetching (${prog?.current ?? 0}/${prog?.total ?? missingPdfRows.length})…`
        : isZh
          ? `补抓 PDF (${missingPdfRows.length})`
          : `Fill PDFs (${missingPdfRows.length})`;
      if (!this._dockFillBtnEl || this._dockFillBtnEl.parentElement !== bar) {
        const fillDirectBtn = (bar.ownerDocument || document).createElement(
          "button"
        );
        fillDirectBtn.type = "button";
        fillDirectBtn.className = "pf-dock-btn is-amber";
        fillDirectBtn.setAttribute("data-pf-testid", "dock-fill-pdf-direct");
        fillDirectBtn.addEventListener("click", () => {
          if (this._fillPdfBusy) return;
          const curMissing = this._dockSelectedItems
            .map((it) => it.row)
            .filter((r) => this._isRowMissingPdf(r));
          void this._fillMissingPdfs(curMissing);
        });
        bar.insertBefore(
          fillDirectBtn,
          this._dockFillCancelBtnEl ?? this._dockDiagBtnEl ?? parseBtn
        );
        this._dockFillBtnEl = fillDirectBtn;
      }
      this._dockFillBtnEl.disabled = this._fillPdfBusy;
      this._dockFillBtnEl.classList.toggle("is-busy", this._fillPdfBusy);
      if (this._dockFillBtnEl.textContent !== fillLabel) {
        this._dockFillBtnEl.textContent = fillLabel;
      }
      if (this._fillPdfBusy) {
        const cancelLbl = isZh ? "取消" : "Cancel";
        if (
          !this._dockFillCancelBtnEl ||
          this._dockFillCancelBtnEl.parentElement !== bar
        ) {
          const cancelBtn = (bar.ownerDocument || document).createElement(
            "button"
          );
          cancelBtn.type = "button";
          cancelBtn.className = "pf-dock-btn is-cancel";
          cancelBtn.setAttribute("data-pf-testid", "dock-fill-pdf-cancel");
          cancelBtn.addEventListener("click", () => {
            this._fillPdfCancelled = true;
          });
          bar.insertBefore(cancelBtn, this._dockDiagBtnEl ?? parseBtn);
          this._dockFillCancelBtnEl = cancelBtn;
        }
        if (this._dockFillCancelBtnEl.textContent !== cancelLbl) {
          this._dockFillCancelBtnEl.textContent = cancelLbl;
        }
      } else if (this._dockFillCancelBtnEl) {
        this._dockFillCancelBtnEl.remove();
        this._dockFillCancelBtnEl = null;
      }
    } else {
      if (this._dockFillBtnEl) {
        this._dockFillBtnEl.remove();
        this._dockFillBtnEl = null;
      }
      if (this._dockFillCancelBtnEl) {
        this._dockFillCancelBtnEl.remove();
        this._dockFillCancelBtnEl = null;
      }
    }

    if (diagTarget) {
      const diagLabel = t("base_open_diag");
      if (!this._dockDiagBtnEl || this._dockDiagBtnEl.parentElement !== bar) {
        const diagBtn = (bar.ownerDocument || document).createElement("button");
        diagBtn.type = "button";
        diagBtn.className = "pf-dock-btn";
        diagBtn.setAttribute("data-pf-testid", "base-open-diag");
        diagBtn.addEventListener("click", () => {
          const curDiag = this._dockSelectedItems.find(
            (it) =>
              it.row.needs_diagnostic ||
              it.row.index_status === "needs_repair" ||
              it.row.ocr_status === "failed" ||
              it.row.ocr_status === "done_incomplete"
          );
          if (curDiag) {
            this.plugin.openOcrDiagnostic(curDiag.row.zotero_key);
          }
        });
        bar.insertBefore(diagBtn, parseBtn);
        this._dockDiagBtnEl = diagBtn;
      }
      if (this._dockDiagBtnEl.textContent !== diagLabel) {
        this._dockDiagBtnEl.textContent = diagLabel;
      }
    } else if (this._dockDiagBtnEl) {
      this._dockDiagBtnEl.remove();
      this._dockDiagBtnEl = null;
    }

    // Popover rendered directly above the persistent dock bar when active
    let prevSearchFocused = false;
    let prevSearchStart: number | null = null;
    let prevSearchEnd: number | null = null;
    if (this._dockPopoverEl) {
      const prevSearch = this._dockPopoverEl.querySelector<HTMLInputElement>(
        '[data-pf-testid="dock-move-folder-search"]'
      );
      if (prevSearch) {
        this._dockMoveSearchQuery = prevSearch.value;
        const activeEl = (prevSearch.ownerDocument || document).activeElement;
        if (activeEl === prevSearch) {
          prevSearchFocused = true;
          prevSearchStart = prevSearch.selectionStart;
          prevSearchEnd = prevSearch.selectionEnd;
        }
      }
      this._dockPopoverEl.remove();
      this._dockPopoverEl = null;
    }
    if (this._openDockPopover === "move") {
      const pop = (slot.ownerDocument || document).createElement("div");
      pop.className = "pf-dock-popover";
      pop.setAttribute("data-pf-testid", "dock-move-popover");
      slot.insertBefore(pop, bar);
      this._dockPopoverEl = pop;
      const head = mkEl(pop, "div", { cls: "pf-dock-pop-head" });
      mkEl(head, "span", {
        text: isZh ? "归属项目文件夹" : "Assign to Project Folder",
      });
      mkEl(head, "span", {
        cls: "pf-tnum",
        text: isZh
          ? `已选 ${selectedKeys.length} 篇`
          : `${selectedKeys.length}`,
      });

      const folders = this._orgTree?.folders ?? [];
      let searchInput: HTMLInputElement | null = null;
      if (folders.length > 10) {
        searchInput = mkEl(pop, "input", {
          cls: "pf-dock-pop-search",
          attr: {
            type: "search",
            placeholder: isZh ? "筛选项目文件夹…" : "Filter project folders…",
            "aria-label": isZh ? "筛选项目文件夹" : "Filter project folders",
            "data-pf-testid": "dock-move-folder-search",
          },
        }) as HTMLInputElement;
        searchInput.value = this._dockMoveSearchQuery;
      }

      const list = mkEl(pop, "div", { cls: "pf-dock-pop-list" });
      if (folders.length === 0) {
        mkEl(list, "div", {
          cls: "pf-dock-pop-hint",
          text: isZh
            ? "尚无项目文件夹，可在下方新建"
            : "No project folders yet — create one below",
        });
      }
      const folderRows: Array<{ el: HTMLElement; hay: string }> = [];
      for (const f of folders) {
        const depth = Math.max(0, (f.path || f.name).split("/").length - 1);
        const inCount = selectedKeys.filter((k) =>
          (this._orgTree?.memberships?.[k] ?? []).includes(f.id)
        ).length;
        const allIn =
          inCount === selectedKeys.length && selectedKeys.length > 0;
        const someIn = inCount > 0 && inCount < selectedKeys.length;
        const itemBtn = mkEl(list, "label", {
          cls: "pf-dock-pop-item",
          attr: { "data-pf-testid": `dock-move-folder-${f.id}` },
        });
        itemBtn.style.paddingLeft = `${8 + depth * 12}px`;
        const cb = mkEl(itemBtn, "input", {
          attr: { type: "checkbox" },
        }) as HTMLInputElement;
        cb.checked = allIn;
        cb.indeterminate = someIn;
        cb.addEventListener("change", () => {
          if (searchInput) {
            this._dockMoveSearchQuery = searchInput.value;
          }
          if (cb.checked) {
            void this._assignPapersToFolder(f.id, selectedKeys, []);
          } else {
            void this._assignPapersToFolder(f.id, [], selectedKeys);
          }
        });
        mkEl(itemBtn, "span", {
          cls: "pf-dock-pop-label",
          text: f.name,
          attr: { title: f.path || f.name },
        });
        mkEl(itemBtn, "span", {
          cls: "pf-dock-pop-count pf-tnum",
          text: String(this._computeFolderSubtreeCount(f)),
        });
        folderRows.push({
          el: itemBtn,
          hay: `${f.name} ${f.path || ""}`.toLowerCase(),
        });
      }
      if (searchInput) {
        const applySearchFilter = () => {
          const q = searchInput!.value.trim().toLowerCase();
          for (const fr of folderRows) {
            fr.el.hidden = Boolean(q && !fr.hay.includes(q));
          }
        };
        if (this._dockMoveSearchQuery) {
          applySearchFilter();
        }
        searchInput.addEventListener("input", () => {
          this._dockMoveSearchQuery = searchInput!.value;
          applySearchFilter();
        });
        searchInput.addEventListener("keydown", (e) => {
          if (e.isComposing || e.keyCode === 229) return;
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            if (searchInput!.value) {
              searchInput!.value = "";
              this._dockMoveSearchQuery = "";
              for (const fr of folderRows) fr.el.hidden = false;
            } else {
              this._closeDockPopover();
            }
          }
        });
        if (prevSearchFocused) {
          try {
            searchInput.focus({ preventScroll: true });
            if (prevSearchStart !== null && prevSearchEnd !== null) {
              searchInput.setSelectionRange(prevSearchStart, prevSearchEnd);
            }
          } catch {
            // ignore in headless DOM
          }
        }
      }

      const createWrap = mkEl(pop, "div", { cls: "pf-dock-pop-create" });
      const createInput = mkEl(createWrap, "input", {
        attr: {
          type: "text",
          placeholder: isZh ? "+ 新建项目文件夹…" : "+ New project folder…",
          "data-pf-testid": "dock-create-folder-input",
        },
      }) as HTMLInputElement;
      const createBtn = mkEl(createWrap, "button", {
        cls: "pf-btn pf-btn-sm",
        text: isZh ? "创建" : "Add",
        attr: { type: "button", "data-pf-testid": "dock-create-folder-submit" },
      });
      const submitNewFolder = () => {
        const name = createInput.value.trim();
        if (!name) return;
        createInput.value = "";
        void this._createOrgFolder(name, null, selectedKeys);
      };
      createBtn.addEventListener("click", submitNewFolder);
      createInput.addEventListener("keydown", (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          submitNewFolder();
        } else if (e.key === "Escape") {
          e.preventDefault();
          this._closeDockPopover();
        }
      });

      mkEl(pop, "div", {
        cls: "pf-dock-pop-hint",
        text: isZh
          ? "项目归属会自动同步到文献笔记，不影响已建索引"
          : "Project assignments sync to notes without re-indexing",
      });
    } else if (this._openDockPopover === "export") {
      const pop = (slot.ownerDocument || document).createElement("div");
      pop.className = "pf-dock-popover";
      pop.setAttribute("data-pf-testid", "dock-export-popover");
      slot.insertBefore(pop, bar);
      this._dockPopoverEl = pop;
      const head = mkEl(pop, "div", { cls: "pf-dock-pop-head" });
      mkEl(head, "span", {
        text: isZh ? "导出与综述工具" : "Export & Review Tools",
      });
      mkEl(head, "span", {
        cls: "pf-tnum",
        text: isZh ? `${selectedKeys.length} 篇` : `${selectedKeys.length}`,
      });

      const addExportItem = (
        label: string,
        testid: string,
        onClick: () => void
      ) => {
        const btn = mkEl(pop, "button", {
          cls: "pf-dock-pop-item",
          text: label,
          attr: { type: "button", "data-pf-testid": testid },
        });
        btn.addEventListener("click", () => {
          this._closeDockPopover();
          onClick();
        });
      };
      addExportItem(
        isZh
          ? "生成综述证据矩阵 (复制 Markdown)"
          : "Review Evidence Matrix (Copy MD)",
        "export-review-matrix",
        () => void this._exportReviewMatrix(selectedRows, false)
      );
      addExportItem(
        isZh
          ? "生成综述证据矩阵 (新建 .md 笔记)"
          : "Review Evidence Matrix (New .md Note)",
        "export-review-matrix-note",
        () => void this._exportReviewMatrix(selectedRows, true)
      );
      addExportItem(
        isZh ? "导出表格 (CSV · Excel 兼容)" : "Export Table (CSV)",
        "export-csv",
        () => this._downloadCsv(selectedRows)
      );
      addExportItem(
        isZh ? "复制 BibTeX" : "Copy BibTeX",
        "export-bibtex",
        () =>
          void this._copyToClipboard(
            buildPapersBibtex(selectedRows),
            isZh
              ? `已复制 ${selectedRows.length} 条 BibTeX`
              : `Copied ${selectedRows.length} BibTeX entries`
          )
      );
      addExportItem(
        isZh ? "复制 [@citekey]" : "Copy [@citekey]",
        "export-citekeys",
        () =>
          void this._copyToClipboard(
            buildPapersCitekeys(selectedRows),
            isZh
              ? `已复制 ${selectedRows.length} 个引用键`
              : `Copied ${selectedRows.length} citekeys`
          )
      );
    }
  }

  private _isViewingInbox(): boolean {
    const sv = this._getFilters().smartView;
    return sv === "inbox" || (this._isInboxBaseFileSync() && !sv);
  }

  private _classifyZoteroCollectionPills(row: BasePaperRowDto): Array<{
    fullName: string;
    label: string;
    tone: "synced" | "inbox" | "out-of-scope";
  }> {
    const snapshot = this.plugin.getBaseSnapshotCache();
    const inboxPool = String(
      snapshot?.inbox_state?.zotero_name ||
        row.inbox_collection ||
        snapshot?.inbox_collection ||
        "pf-inbox"
    ).trim();
    const selectedCols = Array.isArray(snapshot?.selected_zotero_collections)
      ? snapshot!.selected_zotero_collections
          .map((c) => String(c || "").trim())
          .filter(Boolean)
      : [];
    const outSet = new Set(
      (Array.isArray(row.out_of_scope_collections)
        ? row.out_of_scope_collections
        : []
      )
        .map((c) => String(c || "").trim())
        .filter(Boolean)
    );
    const seen = new Set<string>();
    const combined: string[] = [];
    for (const c of [
      ...(Array.isArray(row.collections) ? row.collections : []),
      ...Array.from(outSet),
    ]) {
      const clean = String(c || "").trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      combined.push(clean);
    }
    return combined.map((fullName) => {
      // Strictly case-sensitive so escalated `PF-INBOX` NEVER matches an unmanaged user `pf-inbox`!
      const isInbox =
        Boolean(inboxPool) &&
        (fullName === inboxPool || fullName.startsWith(`${inboxPool}/`));
      const inSelected =
        selectedCols.length === 0 ||
        selectedCols.some(
          (sel) => fullName === sel || fullName.startsWith(`${sel}/`)
        );
      let tone: "synced" | "inbox" | "out-of-scope";
      if (
        outSet.has(fullName) ||
        (row.zotero_out_of_scope === true && !isInbox && !inSelected) ||
        (row.zotero_out_of_scope === true &&
          !isInbox &&
          outSet.size === 0 &&
          selectedCols.length === 0)
      ) {
        tone = "out-of-scope";
      } else if (isInbox) {
        tone = "inbox";
      } else {
        tone = "synced";
      }
      const label = fullName.split("/").pop() || fullName;
      return { fullName, label, tone };
    });
  }

  private _closeZcolPopover(): void {
    if (this._zcolPopoverEl) {
      this._zcolPopoverEl.remove();
      this._zcolPopoverEl = null;
    }
    if (this._zcolPopoverOutsideHandler) {
      const doc = this.containerEl?.ownerDocument || document;
      doc.removeEventListener(
        "mousedown",
        this._zcolPopoverOutsideHandler,
        true
      );
      this._zcolPopoverOutsideHandler = null;
    }
    this.plugin.layerStack?.unregister("pf-base-zcol-popover");
  }

  private _openZcolOutOfScopePopover(
    wrapEl: HTMLElement,
    row: BasePaperRowDto,
    colName: string
  ): void {
    this._closeZcolPopover();
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const doc = wrapEl.ownerDocument || document;
    const pop = mkEl(doc.body, "div", {
      cls: "pf-zcol-popover",
      attr: {
        role: "menu",
        "data-pf-testid": "zcol-out-of-scope-popover",
      },
    });
    mkEl(pop, "div", {
      cls: "pf-zcol-popover-head",
      text: isZh
        ? `Zotero 未同步分类「${colName}」`
        : `Unimported Zotero "${colName}"`,
    });

    const addScopeBtn = mkEl(pop, "button", {
      cls: "pf-zcol-popover-item",
      text: isZh ? "将该分类加入同步范围" : "Add collection to sync scope",
      attr: { type: "button", "data-pf-testid": "zcol-add-sync-scope" },
    });
    addScopeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this._closeZcolPopover();
      const host = this.plugin as PaperForgeBasesHost;
      if (typeof host.addZoteroCollectionToSyncScope === "function") {
        void host.addZoteroCollectionToSyncScope(colName);
      } else {
        this._notifyToast(
          isZh
            ? `请在设置中将「${colName}」加入 Zotero 同步范围`
            : `Add "${colName}" to Zotero sync scope in Settings`,
          "info"
        );
      }
    });

    const assignBtn = mkEl(pop, "button", {
      cls: "pf-zcol-popover-item",
      text: isZh ? "归入本地项目…" : "Assign to local project…",
      attr: { type: "button", "data-pf-testid": "zcol-assign-project" },
    });
    assignBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this._closeZcolPopover();
      this._selectedKeys.add(row.zotero_key);
      this._openDockPopover = "move";
      this.plugin.layerStack?.register(
        "pf-base-dock-move",
        () => {
          this._closeDockPopover();
        },
        {
          priority: LAYER_PRIORITY.popover,
          element: this._selectionSlotEl ?? this.containerEl,
        }
      );
      this._syncSelectionUi();
    });

    // Anchor as a viewport-clamped fixed portal immune to table cell overflow:hidden
    const anchorRect = wrapEl.getBoundingClientRect();
    const vw = doc.defaultView?.innerWidth || 1280;
    const vh = doc.defaultView?.innerHeight || 800;
    const popRect = pop.getBoundingClientRect();
    const popW = popRect.width || 220;
    const popH = popRect.height || 104;
    let left = Math.round(anchorRect.left);
    if (left + popW > vw - 12) {
      left = Math.max(12, Math.round(vw - popW - 12));
    }
    let top = Math.round(anchorRect.bottom + 4);
    if (top + popH > vh - 12 && anchorRect.top - popH - 4 > 12) {
      top = Math.round(anchorRect.top - popH - 4);
    }
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    this._zcolPopoverEl = pop;
    this.plugin.layerStack?.register(
      "pf-base-zcol-popover",
      () => {
        this._closeZcolPopover();
      },
      {
        priority: LAYER_PRIORITY.popover,
        element: pop,
      }
    );
    const onOutside = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (target && (pop.contains(target) || wrapEl.contains(target))) return;
      this._closeZcolPopover();
    };
    this._zcolPopoverOutsideHandler = onOutside;
    doc.addEventListener("mousedown", onOutside, true);
  }

  private _renderZoteroSourcePills(
    host: HTMLElement,
    row: BasePaperRowDto,
    inline: boolean,
    onlyOutOfScope = false
  ): boolean {
    const allPills = this._classifyZoteroCollectionPills(row);
    const pills = onlyOutOfScope
      ? allPills.filter((p) => p.tone === "out-of-scope")
      : allPills;
    if (pills.length === 0) return false;
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const wrap = onlyOutOfScope
      ? host
      : mkEl(host, "div", {
          cls: `pf-zcol-pills${inline ? " pf-zcol-pills-inline" : ""}`,
          attr: { "data-pf-testid": "zcol-source-pills" },
        });
    const maxPills = onlyOutOfScope ? 1 : 3;
    for (const pill of pills.slice(0, maxPills)) {
      if (pill.tone === "out-of-scope") {
        const anchorWrap = mkEl(wrap, "span", { cls: "pf-zcol-pill-wrap" });
        const tip = isZh
          ? `已在 Zotero 移至未导入同步的分类「${pill.fullName}」· 点击可归入项目或加入同步`
          : `Moved in Zotero to unimported collection "${pill.fullName}" · Click to assign project or add to sync`;
        const btn = mkEl(anchorWrap, "button", {
          cls: "pf-zcol-pill is-out-of-scope",
          attr: {
            type: "button",
            title: tip,
            "data-pf-zcol-tone": "out-of-scope",
            "data-pf-zcol-name": pill.fullName,
            "data-pf-testid": "zcol-out-of-scope-pill",
          },
        });
        appendPfIcon(btn, "alert-triangle", 11, "pf-zcol-ico");
        btn.appendChild(
          (btn.ownerDocument || document).createTextNode(pill.label)
        );
        btn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this._openZcolOutOfScopePopover(anchorWrap, row, pill.fullName);
        });
      } else {
        const inboxSt = this.plugin.getBaseSnapshotCache()?.inbox_state;
        const collisionNote =
          pill.tone === "inbox" && inboxSt?.collision_from
            ? isZh
              ? `（已自动避让同名「${inboxSt.collision_from}」）`
              : ` (auto-escalated from "${inboxSt.collision_from}")`
            : "";
        const tip =
          pill.tone === "inbox"
            ? isZh
              ? `PaperForge 托管收件夹「${pill.fullName}」${collisionNote}`
              : `PaperForge managed inbox "${pill.fullName}"${collisionNote}`
            : isZh
              ? `已同步 Zotero 集合「${pill.fullName}」`
              : `Synced Zotero collection "${pill.fullName}"`;
        const pillEl = mkEl(wrap, "span", {
          cls: `pf-zcol-pill is-${pill.tone}`,
          attr: {
            title: tip,
            "data-pf-zcol-tone": pill.tone,
            "data-pf-zcol-name": pill.fullName,
            ...(pill.tone === "inbox"
              ? {
                  "data-pf-managed":
                    inboxSt?.managed_marker || "__pf_managed_inbox_v1__",
                }
              : {}),
          },
        });
        appendPfIcon(
          pillEl,
          pill.tone === "inbox" ? "inbox" : "folder",
          11,
          "pf-zcol-ico"
        );
        pillEl.appendChild(
          (pillEl.ownerDocument || document).createTextNode(pill.label)
        );
      }
    }
    if (pills.length > maxPills) {
      mkEl(wrap, "span", {
        cls: `pf-zcol-pill ${onlyOutOfScope ? "is-out-of-scope" : "is-synced"} pf-tnum`,
        text: `+${pills.length - maxPills}`,
        attr: { "data-pf-testid": "zcol-overflow-pill" },
      });
    }
    return true;
  }

  private _renderCell(
    tr: HTMLElement,
    col: ColumnSpec,
    item: RenderItem
  ): void {
    const { row, entry } = item;
    const td = mkEl(tr, "td", {
      cls: [
        `pf-base-cell-${col.key.replace(/[^a-z0-9_-]/gi, "-")}`,
        col.key === "title" || col.key === "file.name" ? "pf-col-sticky" : "",
        col.numeric ? "pf-tnum is-num" : "",
      ]
        .filter(Boolean)
        .join(" "),
    });

    switch (col.key) {
      case "title":
      case "file.name": {
        const titleWrap = mkEl(td, "div", { cls: "pf-base-title-cell" });
        if (row.has_pdf) {
          const pdfBtn = createPfIconBtn(titleWrap, {
            icon: "file-text",
            label: t("base_open_pdf"),
            size: 14,
            cls: "pf-base-pdf-trigger",
            testid: "base-open-pdf",
          });
          pdfBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void this.plugin.openPaperPdf(row.zotero_key);
          });
        } else {
          mkEl(titleWrap, "span", {
            cls: "pf-base-no-pdf-slot",
            attr: { "aria-hidden": "true" },
          });
        }
        // Semantic <a> link (never <button>) so Obsidian never paints boxed button chrome around titles
        const titleLink = mkEl(titleWrap, "a", {
          cls: "pf-base-title-link",
          text: row.title || row.zotero_key,
          attr: {
            href: "#",
            role: "link",
            "data-pf-testid": "base-open-note",
            title: row.title || row.zotero_key,
          },
        });
        titleLink.addEventListener("click", (e) => {
          this._handleTitleClick(e, row);
        });
        titleLink.addEventListener("auxclick", (e) => {
          if (e.button !== 1) return;
          e.preventDefault();
          e.stopPropagation();
          this._openNote(row.main_note_path, e, row.zotero_key);
        });
        bindObsidianHoverPreview(
          this.app ?? this.plugin.app,
          titleLink,
          "paperforge",
          row.main_note_path
        );
        const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
        if (isSuspiciousGarbledTitle(row.title)) {
          mkEl(titleWrap, "span", {
            cls: "pf-base-meta-warn",
            text: isZh ? "元信息待核对" : "Check metadata",
            attr: {
              title: isZh
                ? "标题可能存在编码/字体映射异常，请核对文献元信息"
                : "Title may have corrupted encoding or font mapping; check metadata",
              "data-pf-testid": "base-meta-warn",
            },
          });
        }
        this._renderReadingProgressPill(titleWrap, row.zotero_key, isZh);
        const rowActions = mkEl(titleWrap, "div", {
          cls: "pf-base-row-actions pf-base-row-actions--floating",
        });
        const peekBtn = createPfIconBtn(rowActions, {
          icon: "eye",
          label: isZh ? "侧滑预览 (Space)" : "Quick Peek (Space)",
          size: 13,
          cls: "pf-base-row-action-btn",
          testid: "base-row-peek",
        });
        peekBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this._toggleSidePeekForRow(row);
        });
        if (row.has_pdf && this.plugin.openPaperSplitReading) {
          const splitBtn = createPfIconBtn(rowActions, {
            icon: "columns-2",
            label: t("ctx_split_reading"),
            size: 13,
            cls: "pf-base-row-action-btn",
            testid: "base-row-split",
          });
          splitBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            void this.plugin.openPaperSplitReading?.(
              row.zotero_key,
              row.main_note_path
            );
          });
        }
        const assignRowBtn = createPfIconBtn(rowActions, {
          icon: "folder-plus",
          label: isZh ? "归入项目" : "Assign to project",
          size: 13,
          cls: "pf-base-row-action-btn",
          testid: "base-row-assign-project",
        });
        assignRowBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this._selectedKeys.add(row.zotero_key);
          this._openDockPopover = "move";
          this.plugin.layerStack?.register(
            "pf-base-dock-move",
            () => {
              this._closeDockPopover();
            },
            {
              priority: LAYER_PRIORITY.popover,
              element: this._selectionSlotEl ?? this.containerEl,
            }
          );
          this._syncSelectionUi();
        });
        const moreBtn = createPfIconBtn(rowActions, {
          icon: "more-horizontal",
          label: t("base_row_more_actions"),
          size: 13,
          cls: "pf-base-row-action-btn",
          testid: "base-row-more",
        });
        moreBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this._openRowContextMenu(e, row);
        });
        // Project folder tags & Zotero source pills live in the dedicated `projects` column so title rows stay strictly single-line.
        // Compact 2-line metadata subline revealed strictly at <=540px narrow split-pane (GAP-BASE-14: include project & out-of-scope tags)
        const compactMeta = [
          formatDisplayAuthor(row.first_author),
          row.journal,
          row.year,
          row.impact_factor ? `IF ${row.impact_factor}` : "",
          parsePartitionParts(row.journal_partition).display,
        ]
          .filter(Boolean)
          .join(" · ");
        const compactProjects = this._folderNamesForPaper(row);
        const compactOutOfScope = row.zotero_out_of_scope === true;
        if (compactMeta || compactProjects.length > 0 || compactOutOfScope) {
          const subEl = mkEl(td, "div", {
            cls: "pf-base-compact-sub pf-tnum",
          });
          if (compactMeta) {
            mkEl(subEl, "span", {
              cls: "pf-base-compact-sub-meta",
              text: compactMeta,
            });
          }
          if (compactProjects.length > 0) {
            mkEl(subEl, "span", {
              cls: "pf-proj-tag pf-base-compact-proj",
              text:
                compactProjects.length > 1
                  ? `${compactProjects[0]} +${compactProjects.length - 1}`
                  : compactProjects[0],
              attr: {
                title: compactProjects.join(" · "),
                "data-pf-testid": "base-compact-proj-tag",
              },
            });
          }
          if (compactOutOfScope) {
            this._renderZoteroSourcePills(subEl, row, true, true);
          }
        }
        break;
      }
      case "first_author": {
        const displayAuthor = formatDisplayAuthor(row.first_author);
        mkEl(td, "span", {
          cls: "pf-base-text-ellipsis",
          text: displayAuthor || "—",
          attr: row.first_author ? { title: row.first_author } : undefined,
        });
        break;
      }
      case "year":
        td.textContent = row.year || "—";
        break;
      case "journal":
        mkEl(td, "span", {
          cls: "pf-base-text-ellipsis pf-base-muted",
          text: row.journal || "—",
          attr: row.journal ? { title: row.journal } : undefined,
        });
        break;
      case "impact_factor": {
        const val = row.impact_factor || "";
        const src = row.impact_factor_source || "";
        const parsedPart = parsePartitionParts(row.journal_partition);
        if (!val && !parsedPart.display) {
          td.textContent = "—";
          td.classList.add("pf-base-muted");
        } else {
          const wrap = mkEl(td, "span", {
            cls: `pf-base-if-cell pf-if-pill${parsedPart.isTop ? " is-top" : ""}`,
          });
          if (val) {
            const numSpan = mkEl(wrap, "span", {
              cls: "pf-base-if-num pf-tnum",
            });
            mkEl(numSpan, "span", { text: val });
            if (src === "openalex_2yr") {
              mkEl(numSpan, "span", { cls: "pf-if-approx", text: "≈" });
            }
          }
          if (val && parsedPart.display) {
            mkEl(wrap, "span", { cls: "pf-if-sep", text: "·" });
          }
          if (parsedPart.display) {
            mkEl(wrap, "span", {
              cls: `pf-base-quartile-pill${parsedPart.isTop ? " is-q1" : ""}`,
              text: parsedPart.display,
              attr: { "data-pf-testid": "base-quartile-pill" },
            });
          }
          const tipParts: string[] = [];
          if (src === "openalex_2yr") tipParts.push(t("base_if_tip_openalex"));
          else if (src === "jcr") tipParts.push(t("base_if_tip_jcr"));
          else if (src === "zotero_plugin")
            tipParts.push(t("base_if_tip_zotero"));
          else if (src === "extra") tipParts.push("Zotero Extra");
          if (parsedPart.display) tipParts.push(parsedPart.display);
          if (tipParts.length > 0) {
            td.setAttribute("title", tipParts.join(" · "));
          }
        }
        break;
      }
      case "projects": {
        const names = this._folderNamesForPaper(row);
        if (names.length === 0) {
          const renderedPills =
            (this._isViewingInbox() || row.zotero_out_of_scope === true) &&
            this._renderZoteroSourcePills(td, row, false);
          if (!renderedPills) {
            mkEl(td, "span", { cls: "pf-base-muted", text: "—" });
          }
        } else {
          const wrap = mkEl(td, "div", { cls: "pf-proj-pills" });
          const primary = names[0];
          const primaryId =
            this._folderIdsForPaper(row)[0] ||
            this._orgTree?.folders.find(
              (f) => f.name === primary || f.path === primary
            )?.id ||
            "";
          if (primaryId) {
            const tagBtn = mkEl(wrap, "button", {
              cls: "pf-proj-tag is-clickable",
              text: primary,
              attr: {
                type: "button",
                title: names.join(" · "),
                "data-pf-folder-id": primaryId,
                "data-pf-testid": "proj-tag-jump",
              },
            });
            tagBtn.addEventListener("click", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              this._updateFilters({
                orgFolderId: primaryId,
                smartView: "all",
                collection: "",
              });
              this.plugin.setActiveOrgFolderId?.(primaryId);
            });
          } else {
            mkEl(wrap, "span", {
              cls: "pf-proj-tag",
              text: primary,
              attr: { title: names.join(" · ") },
            });
          }
          if (names.length > 1) {
            mkEl(wrap, "span", {
              cls: "pf-proj-tag pf-proj-tag--more pf-tnum",
              text: `+${names.length - 1}`,
              attr: { title: names.join(" · ") },
            });
          }
          if (row.zotero_out_of_scope === true) {
            this._renderZoteroSourcePills(wrap, row, false, true);
          }
        }
        break;
      }
      case "domain": {
        if (!row.domain) {
          mkEl(td, "span", { cls: "pf-base-muted", text: "—" });
        } else {
          const domWrap = mkEl(td, "span", {
            cls: "pf-base-domain-chip",
            attr: { title: row.domain },
          });
          mkEl(domWrap, "span", {
            cls: "pf-base-domain-label",
            text: row.domain,
          });
        }
        break;
      }
      case "annotations": {
        const totalAnns =
          (row.user_ann_count || 0) + (row.agent_ann_count || 0);
        const memCount = row.memory_facet_count || 0;
        const parts: string[] = [];
        if (totalAnns > 0)
          parts.push(
            t("base_count_annotations").replace("{n}", String(totalAnns))
          );
        if (memCount > 0)
          parts.push(t("base_count_memory").replace("{n}", String(memCount)));
        td.textContent = parts.length > 0 ? parts.join(" · ") : "—";
        if (parts.length === 0) td.classList.add("pf-base-muted");
        break;
      }
      case "ocr_status":
        this._renderStatusBadge(td, row);
        break;
      case "has_pdf":
        mkEl(td, "span", {
          cls: "pf-base-muted",
          text: row.has_pdf ? "PDF" : "—",
        });
        break;
      case "deep_reading_status":
        mkEl(td, "span", {
          cls: "pf-base-muted",
          text:
            row.deep_reading_status === "done"
              ? t("base_status_deep_done")
              : "—",
        });
        break;
      default: {
        const rawVal = entry?.getValue?.(col.id);
        const renderCtx = (
          this.app as unknown as { renderContext?: unknown } | undefined
        )?.renderContext;
        if (
          rawVal &&
          typeof (rawVal as { renderTo?: unknown }).renderTo === "function" &&
          renderCtx
        ) {
          const valHost = mkEl(td, "div", { cls: "pf-base-native-val" });
          try {
            (
              rawVal as {
                renderTo: (el: HTMLElement, ctx: unknown) => void;
              }
            ).renderTo(valHost, renderCtx);
            if (valHost.childNodes.length > 0 || valHost.textContent) {
              break;
            }
          } catch {
            valHost.remove();
          }
        }
        const val = readValueString(rawVal);
        const spanEl = mkEl(td, "span", {
          cls: val ? "pf-base-text-ellipsis" : "pf-base-muted",
          text: val || "—",
          attr: val ? { title: val } : undefined,
        });
        if (col.id.startsWith("note.") && entry?.file) {
          td.classList.add("pf-base-cell-editable");
          td.title = t("base_inline_edit_hint") || "Double-click to edit";
          const startInline = (ev: Event) => {
            ev.stopPropagation();
            const curVal = spanEl.classList.contains("pf-base-muted")
              ? ""
              : spanEl.textContent || "";
            this._beginInlineEdit(td, spanEl, col, item, curVal);
          };
          td.addEventListener("dblclick", startInline);
          const editBtn = mkEl(td, "button", {
            cls: "pf-base-inline-edit-btn",
            attr: {
              type: "button",
              "aria-label":
                t("base_inline_edit_hint") || "Double-click to edit",
              "data-pf-testid": "base-inline-edit-btn",
            },
          });
          setPfIcon(editBtn, "pencil", 12);
          editBtn.addEventListener("click", startInline);
        }
        break;
      }
    }
  }

  private _beginInlineEdit(
    td: HTMLElement,
    spanEl: HTMLElement,
    col: ColumnSpec,
    item: RenderItem,
    initialVal: string
  ): void {
    if (td.querySelector(".pf-base-inline-input")) return;
    const propName = col.id.startsWith("note.")
      ? col.id.slice("note.".length)
      : col.key;
    const file = item.entry?.file;
    if (!propName || !file) return;

    spanEl.classList.add("pf-is-hidden");
    const editBtn = td.querySelector(
      ".pf-base-inline-edit-btn"
    ) as HTMLElement | null;
    if (editBtn) editBtn.classList.add("pf-is-hidden");

    const doc = td.ownerDocument || document;
    const input = doc.createElement("input");
    input.type = "text";
    input.className = "pf-base-inline-input";
    input.value = initialVal;
    input.setAttribute("data-pf-testid", "base-inline-input");
    td.appendChild(input);
    input.focus();
    input.select();

    let done = false;
    const restore = (nextText: string) => {
      if (done) return;
      done = true;
      input.remove();
      spanEl.classList.remove("pf-is-hidden");
      spanEl.textContent = nextText || "—";
      spanEl.className = nextText ? "pf-base-text-ellipsis" : "pf-base-muted";
      if (nextText) spanEl.setAttribute("title", nextText);
      else spanEl.removeAttribute("title");
      if (editBtn) editBtn.classList.remove("pf-is-hidden");
    };

    const commit = async () => {
      if (done) return;
      const nextVal = input.value.trim();
      restore(nextVal);
      if (nextVal === initialVal) return;
      if (typeof this.plugin.updateNoteProperty === "function") {
        try {
          await this.plugin.updateNoteProperty(file, propName, nextVal);
          pfNotify(this.plugin, {
            message: t("base_inline_edit_saved") || "Property updated",
            tone: "success",
            durationMs: 2000,
          });
        } catch (err) {
          spanEl.textContent = initialVal || "—";
          spanEl.className = initialVal
            ? "pf-base-text-ellipsis"
            : "pf-base-muted";
          if (initialVal) spanEl.setAttribute("title", initialVal);
          else spanEl.removeAttribute("title");
          const detail =
            err instanceof Error ? err.message : String(err || "Unknown error");
          pfNotify(this.plugin, {
            message: `${t("settings_save_failed") || "Save failed"}: ${detail}`,
            tone: "danger",
            durationMs: 4000,
          });
        }
      }
    };

    input.addEventListener("keydown", (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      ev.stopPropagation();
      if (ev.key === "Enter") {
        ev.preventDefault();
        void commit();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        restore(initialVal);
      }
    });
    input.addEventListener("blur", () => {
      void commit();
    });
  }

  private _renderSlotIntoFragment(
    frag: DocumentFragment,
    slot: RenderSlot,
    columns: ColumnSpec[],
    showCheckboxes: boolean,
    totalColSpan: number,
    slotIdx?: number
  ): void {
    if (slot.kind === "group") {
      const isCollapsed = this._collapsedGroups.has(slot.label);
      const gTr = mkEl(frag, "tr", {
        cls: `pf-base-group-row${isCollapsed ? " is-collapsed" : ""}`,
        attr: {
          "data-pf-group": slot.label,
          "aria-expanded": String(!isCollapsed),
          title: t("base_group_toggle_tip"),
          ...(slotIdx !== undefined
            ? { "data-virtual-slot": String(slotIdx) }
            : {}),
        },
      });
      gTr.addEventListener("click", () => {
        this._toggleGroupCollapse(slot.label);
      });
      const gTd = mkEl(gTr, "td", {
        attr: { colspan: String(totalColSpan) },
      });
      const gWrap = mkEl(gTd, "div", { cls: "pf-base-group-head" });
      const chev = mkEl(gWrap, "span", { cls: "pf-base-group-chevron" });
      setPfIcon(chev, isCollapsed ? "chevron-right" : "chevron-down", 12);
      const gDot = mkEl(gWrap, "span", { cls: "pf-base-dot" });
      gDot.style.background = categoricalColor(slot.label);
      mkEl(gWrap, "span", {
        cls: "pf-base-group-name",
        text: slot.label,
      });
      mkEl(gWrap, "span", {
        cls: "pf-base-group-count pf-tnum",
        text: t("base_group_count").replace("{n}", String(slot.count)),
      });
      return;
    }

    const { item, flatIndex } = slot;
    const row = item.row;
    const isSelected = this._selectedKeys.has(row.zotero_key);
    const isKbActive = this._focusedRowIdx === flatIndex;
    const tr = mkEl(frag, "tr", {
      cls: `pf-base-row${isSelected ? " is-selected" : ""}${isKbActive ? " is-kb-active" : ""}`,
      attr: {
        "data-paper-key": row.zotero_key,
        "data-flat-idx": String(flatIndex),
        draggable: "true",
        ...(slotIdx !== undefined
          ? { "data-virtual-slot": String(slotIdx) }
          : {}),
      },
    });
    tr.addEventListener("click", () => {
      this._focusedRowIdx = flatIndex;
      this._syncFocusedRowUi(false);
    });
    tr.addEventListener("contextmenu", (e) => this._openRowContextMenu(e, row));
    this._bindPaperDragSource(tr, row);

    let rowCbRef: HTMLInputElement | null = null;
    if (showCheckboxes) {
      const checkTd = mkEl(tr, "td", {
        cls: "pf-base-cell-check pf-col-sticky",
      });
      const rowCb = mkEl(checkTd, "input", {
        attr: {
          type: "checkbox",
          "data-pf-select-key": row.zotero_key,
          "aria-label": row.title || row.zotero_key,
        },
      }) as HTMLInputElement;
      rowCbRef = rowCb;
      rowCb.checked = isSelected;
      rowCb.addEventListener("click", (e) => {
        this._pendingShiftKey = e.shiftKey;
      });
      rowCb.addEventListener("change", () => {
        const checked = rowCb.checked;
        let changed: string[] | undefined;
        if (this._pendingShiftKey && this._lastSelectedIdx !== null) {
          const start = Math.min(this._lastSelectedIdx, flatIndex);
          const end = Math.max(this._lastSelectedIdx, flatIndex);
          changed = [];
          // Iterate visible row slots only so collapsed-group hidden papers are never selected
          for (const s of this._currentSlots) {
            if (s.kind !== "row") continue;
            if (s.flatIndex < start || s.flatIndex > end) continue;
            const targetKey = s.item.row.zotero_key;
            if (!targetKey) continue;
            if (checked) this._selectedKeys.add(targetKey);
            else this._selectedKeys.delete(targetKey);
            changed.push(targetKey);
          }
        } else {
          if (checked) this._selectedKeys.add(row.zotero_key);
          else this._selectedKeys.delete(row.zotero_key);
          changed = [row.zotero_key];
        }
        this._pendingShiftKey = false;
        this._lastSelectedIdx = flatIndex;
        this._syncSelectionUi(changed);
      });
    }

    // Register O(1) DOM lookup maps for surgical selection/focus/status updates
    if (row.zotero_key) {
      this._rowElByKey.set(row.zotero_key, tr);
      this._rowIdxByKey.set(row.zotero_key, flatIndex);
      if (rowCbRef) this._rowCbByKey.set(row.zotero_key, rowCbRef);
      if (isSelected) this._renderedSelectedKeys.add(row.zotero_key);
      else this._renderedSelectedKeys.delete(row.zotero_key);
      if (isKbActive) this._lastFocusedRenderedKey = row.zotero_key;
    }

    for (const col of columns) {
      this._renderCell(tr, col, item);
    }
  }

  private _reuseOrCreateRow(
    frag: DocumentFragment,
    item: RenderItem,
    flatIndex: number,
    columns: ColumnSpec[],
    showCheckboxes: boolean,
    slotIdx: number
  ): void {
    const row = item.row;
    const isSelected = this._selectedKeys.has(row.zotero_key);
    const isKbActive = this._focusedRowIdx === flatIndex;
    const pooled = this._virtualRowPool.pop();
    if (pooled) {
      const meta = this._virtualRowMeta.get(pooled);
      if (meta) {
        meta.flatIndex = flatIndex;
        meta.row = row;
        pooled.className = `pf-base-row${isSelected ? " is-selected" : ""}${isKbActive ? " is-kb-active" : ""}`;
        pooled.setAttribute("data-paper-key", row.zotero_key);
        pooled.setAttribute("data-flat-idx", String(flatIndex));
        pooled.setAttribute("data-virtual-slot", String(slotIdx));
        if (showCheckboxes && meta.cb) {
          meta.cb.checked = isSelected;
          meta.cb.setAttribute("data-pf-select-key", row.zotero_key);
          meta.cb.setAttribute("aria-label", row.title || row.zotero_key);
        }
        const keepChildren = showCheckboxes ? 1 : 0;
        while (pooled.children.length > keepChildren) {
          pooled.lastElementChild?.remove();
        }
        if (row.zotero_key) {
          this._rowElByKey.set(row.zotero_key, pooled);
          this._rowIdxByKey.set(row.zotero_key, flatIndex);
          if (meta.cb) this._rowCbByKey.set(row.zotero_key, meta.cb);
          if (isSelected) this._renderedSelectedKeys.add(row.zotero_key);
          else this._renderedSelectedKeys.delete(row.zotero_key);
          if (isKbActive) this._lastFocusedRenderedKey = row.zotero_key;
        }
        for (const col of columns) {
          this._renderCell(pooled, col, item);
        }
        frag.appendChild(pooled);
        return;
      }
    }

    const tr = pooled ?? frag.ownerDocument.createElement("tr");
    tr.className = `pf-base-row${isSelected ? " is-selected" : ""}${isKbActive ? " is-kb-active" : ""}`;
    tr.setAttribute("data-paper-key", row.zotero_key);
    tr.setAttribute("data-flat-idx", String(flatIndex));
    tr.setAttribute("draggable", "true");
    tr.setAttribute("data-virtual-slot", String(slotIdx));
    const meta: {
      flatIndex: number;
      row: BasePaperRowDto;
      cb: HTMLInputElement | null;
    } = { flatIndex, row, cb: null };
    this._virtualRowMeta.set(tr, meta);

    tr.addEventListener("click", () => {
      this._focusedRowIdx = meta.flatIndex;
      this._syncFocusedRowUi(false);
    });
    tr.addEventListener("contextmenu", (e) =>
      this._openRowContextMenu(e, meta.row)
    );
    this._bindPaperDragSource(tr, () => meta.row);

    if (showCheckboxes) {
      const checkTd = mkEl(tr, "td", {
        cls: "pf-base-cell-check pf-col-sticky",
      });
      const rowCb = mkEl(checkTd, "input", {
        attr: {
          type: "checkbox",
          "data-pf-select-key": row.zotero_key,
          "aria-label": row.title || row.zotero_key,
        },
      }) as HTMLInputElement;
      meta.cb = rowCb;
      rowCb.checked = isSelected;
      rowCb.addEventListener("click", (e) => {
        this._pendingShiftKey = e.shiftKey;
      });
      rowCb.addEventListener("change", () => {
        const curRow = meta.row;
        const curIdx = meta.flatIndex;
        const checked = rowCb.checked;
        let changed: string[] | undefined;
        if (this._pendingShiftKey && this._lastSelectedIdx !== null) {
          const start = Math.min(this._lastSelectedIdx, curIdx);
          const end = Math.max(this._lastSelectedIdx, curIdx);
          changed = [];
          for (const s of this._currentSlots) {
            if (s.kind !== "row") continue;
            if (s.flatIndex < start || s.flatIndex > end) continue;
            const targetKey = s.item.row.zotero_key;
            if (!targetKey) continue;
            if (checked) this._selectedKeys.add(targetKey);
            else this._selectedKeys.delete(targetKey);
            changed.push(targetKey);
          }
        } else {
          if (checked) this._selectedKeys.add(curRow.zotero_key);
          else this._selectedKeys.delete(curRow.zotero_key);
          changed = [curRow.zotero_key];
        }
        this._pendingShiftKey = false;
        this._lastSelectedIdx = curIdx;
        this._syncSelectionUi(changed);
      });
    }

    if (row.zotero_key) {
      this._rowElByKey.set(row.zotero_key, tr);
      this._rowIdxByKey.set(row.zotero_key, flatIndex);
      if (meta.cb) this._rowCbByKey.set(row.zotero_key, meta.cb);
      if (isSelected) this._renderedSelectedKeys.add(row.zotero_key);
      else this._renderedSelectedKeys.delete(row.zotero_key);
      if (isKbActive) this._lastFocusedRenderedKey = row.zotero_key;
    }

    for (const col of columns) {
      this._renderCell(tr, col, item);
    }
    frag.appendChild(tr);
  }

  private _renderVirtualWindow(
    force = false,
    explicitScrollTop?: number
  ): void {
    const tbody = this._tbodyEl;
    const wrap = this._tableWrapEl;
    if (!tbody || !wrap || !this._virtualActive) return;

    const total = this._currentSlots.length;
    if (total === 0) {
      tbody.textContent = "";
      this._resetRenderedRowMaps();
      this._virtualRange = { start: -1, end: -1 };
      return;
    }

    // Hoist row height measurement: only measure when forced or uncached
    if (force || !this._virtualRowHeight) {
      const sampleRow = tbody.querySelector<HTMLElement>("tr.pf-base-row");
      if (sampleRow) {
        const measured = sampleRow.offsetHeight;
        if (measured >= 24 && measured <= 72) {
          this._virtualRowHeight = measured;
        }
      }
    }
    const rowH = this._virtualRowHeight || 32;
    const VIRTUAL_OVERSCAN = 16;
    const VIRTUAL_HYSTERESIS = 12;

    const viewportH = Math.max(320, wrap.clientHeight || 600);
    const scrollTop = Math.max(
      0,
      explicitScrollTop !== undefined ? explicitScrollTop : wrap.scrollTop || 0
    );
    const visStart = Math.max(0, Math.floor(scrollTop / rowH));
    const visEnd = Math.min(total, Math.ceil((scrollTop + viewportH) / rowH));

    const prev = this._virtualRange;
    if (
      !force &&
      prev.start >= 0 &&
      prev.end > prev.start &&
      (prev.start === 0 || visStart >= prev.start + VIRTUAL_HYSTERESIS) &&
      (prev.end === total || visEnd <= prev.end - VIRTUAL_HYSTERESIS)
    ) {
      return;
    }

    const start = Math.max(0, visStart - VIRTUAL_OVERSCAN);
    const end = Math.min(total, visEnd + VIRTUAL_OVERSCAN);

    if (!force && start === prev.start && end === prev.end) {
      return;
    }
    this._virtualRange = { start, end };

    const doc = tbody.ownerDocument || document;
    const columns = this._currentColumns;
    const showCheckboxes = this.config?.get?.("show_checkboxes") !== false;
    const totalColSpan = columns.length + (showCheckboxes ? 1 : 0);
    const colSig = `${showCheckboxes ? 1 : 0}:${columns.map((c) => c.key).join(",")}`;
    if (this._virtualPoolColSig !== colSig) {
      this._virtualRowPool.length = 0;
      this._virtualPoolColSig = colSig;
    }

    // Collect existing rendered rows by slot index; recycle exited rows into pool
    const existingBySlot = new Map<number, HTMLElement>();
    if (!force && prev.start >= 0 && prev.end > prev.start) {
      const children = Array.from(tbody.children) as HTMLElement[];
      for (const ch of children) {
        const slotAttr = ch.getAttribute("data-virtual-slot");
        if (slotAttr !== null) {
          const idx = Number(slotAttr);
          if (idx >= start && idx < end) {
            existingBySlot.set(idx, ch);
          } else {
            const pKey = ch.getAttribute("data-paper-key");
            if (pKey) {
              this._rowElByKey.delete(pKey);
              this._rowCbByKey.delete(pKey);
              this._rowIdxByKey.delete(pKey);
              this._renderedSelectedKeys.delete(pKey);
              if (this._lastFocusedRenderedKey === pKey) {
                this._lastFocusedRenderedKey = null;
              }
            }
            if (
              ch.tagName === "TR" &&
              this._virtualRowMeta.has(ch as HTMLTableRowElement) &&
              this._virtualRowPool.length < 120
            ) {
              this._virtualRowPool.push(ch as HTMLTableRowElement);
            }
            ch.remove();
          }
        }
      }
    } else {
      tbody.textContent = "";
      this._resetRenderedRowMaps();
      this._virtualRowPool.length = 0;
    }

    const isFreshWindow = existingBySlot.size === 0;
    const ensureSpacer = (
      cls: "top" | "bottom",
      heightPx: number
    ): HTMLElement | null => {
      let sp = isFreshWindow
        ? null
        : tbody.querySelector<HTMLElement>(
            `tr.pf-base-virtual-spacer[data-spacer="${cls}"]`
          );
      if (heightPx <= 0) {
        sp?.remove();
        return null;
      }
      if (!sp) {
        sp = doc.createElement("tr");
        sp.className = "pf-base-virtual-spacer";
        sp.setAttribute("data-spacer", cls);
        const td = doc.createElement("td");
        td.setAttribute("colspan", String(totalColSpan));
        sp.appendChild(td);
      }
      const td = sp.firstElementChild as HTMLElement | null;
      if (td) {
        const hStr = `${Math.round(heightPx)}px`;
        if (td.style.height !== hStr) td.style.height = hStr;
      }
      return sp;
    };

    const topSpacer = ensureSpacer("top", start * rowH);
    const botSpacer = ensureSpacer("bottom", (total - end) * rowH);

    if (isFreshWindow) {
      // Reuse pooled <tr> elements across huge scroll jumps (avoids full DOM teardown!)
      const frag = doc.createDocumentFragment();
      if (topSpacer) frag.appendChild(topSpacer);
      for (let idx = start; idx < end; idx += 1) {
        const slot = this._currentSlots[idx];
        if (slot.kind === "row") {
          this._reuseOrCreateRow(
            frag,
            slot.item,
            slot.flatIndex,
            columns,
            showCheckboxes,
            idx
          );
        } else {
          this._renderSlotIntoFragment(
            frag,
            slot,
            columns,
            showCheckboxes,
            totalColSpan,
            idx
          );
        }
      }
      if (botSpacer) frag.appendChild(botSpacer);
      tbody.textContent = "";
      tbody.appendChild(frag);
      return;
    }

    // Incremental patch: keep every overlapping visible TR untouched in DOM!
    if (topSpacer && tbody.firstElementChild !== topSpacer) {
      tbody.insertBefore(topSpacer, tbody.firstElementChild);
    }

    // Prepend newly entered leading rows before the first surviving row
    const firstSurvivingIdx = Math.min(...existingBySlot.keys());
    const firstSurvivingEl = existingBySlot.get(firstSurvivingIdx) ?? null;
    if (start < firstSurvivingIdx) {
      const leadFrag = doc.createDocumentFragment();
      for (let idx = start; idx < firstSurvivingIdx; idx += 1) {
        const slot = this._currentSlots[idx];
        if (slot.kind === "row") {
          this._reuseOrCreateRow(
            leadFrag,
            slot.item,
            slot.flatIndex,
            columns,
            showCheckboxes,
            idx
          );
        } else {
          this._renderSlotIntoFragment(
            leadFrag,
            slot,
            columns,
            showCheckboxes,
            totalColSpan,
            idx
          );
        }
      }
      tbody.insertBefore(leadFrag, firstSurvivingEl);
    }

    // Append newly entered trailing rows before the bottom spacer
    const lastSurvivingIdx = Math.max(...existingBySlot.keys());
    if (lastSurvivingIdx + 1 < end) {
      const trailFrag = doc.createDocumentFragment();
      for (let idx = lastSurvivingIdx + 1; idx < end; idx += 1) {
        const slot = this._currentSlots[idx];
        if (slot.kind === "row") {
          this._reuseOrCreateRow(
            trailFrag,
            slot.item,
            slot.flatIndex,
            columns,
            showCheckboxes,
            idx
          );
        } else {
          this._renderSlotIntoFragment(
            trailFrag,
            slot,
            columns,
            showCheckboxes,
            totalColSpan,
            idx
          );
        }
      }
      const existingBot = tbody.querySelector<HTMLElement>(
        'tr.pf-base-virtual-spacer[data-spacer="bottom"]'
      );
      tbody.insertBefore(trailFrag, existingBot);
    }

    if (botSpacer && tbody.lastElementChild !== botSpacer) {
      tbody.appendChild(botSpacer);
    }
  }

  /** Append the next chunk of rows in a single DocumentFragment for silky 60fps scrolling. */
  private _appendNextChunk(chunkSize: number): void {
    const tbody = this._tbodyEl;
    if (!tbody) return;
    this._disconnectLoadMoreObserver();
    const existingSentinel = tbody.querySelector("tr.pf-base-load-more-row");
    if (existingSentinel) existingSentinel.remove();

    const doc = tbody.ownerDocument || document;
    const frag = doc.createDocumentFragment();
    const columns = this._currentColumns;
    const showCheckboxes = this.config?.get?.("show_checkboxes") !== false;
    const totalColSpan = columns.length + (showCheckboxes ? 1 : 0);
    let papersAppended = 0;

    while (
      this._renderedSlotCount < this._currentSlots.length &&
      papersAppended < chunkSize
    ) {
      const slot = this._currentSlots[this._renderedSlotCount++];
      if (slot.kind === "row") {
        papersAppended += 1;
        this._renderedPaperCount += 1;
      }
      this._renderSlotIntoFragment(
        frag,
        slot,
        columns,
        showCheckboxes,
        totalColSpan
      );
    }

    const remainingPapers =
      this._currentFlatItems.length - this._renderedPaperCount;
    if (remainingPapers > 0) {
      const sentinelTr = mkEl(frag, "tr", { cls: "pf-base-load-more-row" });
      const sentinelTd = mkEl(sentinelTr, "td", {
        attr: { colspan: String(totalColSpan) },
      });
      const moreBtn = mkEl(sentinelTd, "button", {
        cls: "pf-base-load-more-btn",
        text: t("base_load_more").replace(
          "{remaining}",
          String(remainingPapers)
        ),
        attr: { type: "button", "data-pf-testid": "base-load-more" },
      });
      moreBtn.addEventListener("click", () => {
        this._appendNextChunk(LOAD_MORE_CHUNK_SIZE);
      });
      tbody.appendChild(frag);

      if (typeof IntersectionObserver !== "undefined") {
        this._loadMoreObserver = new IntersectionObserver(
          (entries) => {
            if (entries.some((e) => e.isIntersecting)) {
              this._appendNextChunk(LOAD_MORE_CHUNK_SIZE);
            }
          },
          { rootMargin: "420px 0px" }
        );
        this._loadMoreObserver.observe(sentinelTr);
      }
    } else {
      tbody.appendChild(frag);
    }
  }

  private _openNote(
    notePath: string,
    evt?: MouseEvent | KeyboardEvent,
    zoteroKey?: string
  ): void {
    const app = this.app ?? this.plugin.app;
    const mod = resolveModEvent(evt);
    const auxTab =
      evt instanceof MouseEvent && evt.button === 1 ? ("tab" as const) : mod;
    void openVaultFileSafely(app, {
      filePath: notePath,
      zoteroKey,
      mod: auxTab || undefined,
    });
  }

  private _handleTitleClick(e: MouseEvent, row: BasePaperRowDto): void {
    e.preventDefault();
    e.stopPropagation();
    const clickAction = String(
      this.config?.get?.("row_click_action") ?? "open_note"
    );
    const mod = resolveModEvent(e);
    if (!mod && clickAction === "open_pdf" && row.has_pdf) {
      void this.plugin.openPaperPdf(row.zotero_key);
      return;
    }
    if (
      !mod &&
      clickAction === "open_split" &&
      row.has_pdf &&
      this.plugin.openPaperSplitReading
    ) {
      void this.plugin.openPaperSplitReading(
        row.zotero_key,
        row.main_note_path
      );
      return;
    }
    this._openNote(row.main_note_path, e, row.zotero_key);
  }

  private _openRowContextMenu(event: MouseEvent, row: BasePaperRowDto): void {
    const derived = this._deriveIndexStatus(row) as
      | "no_pdf"
      | "indexed"
      | "indexed_text_only"
      | "indexing"
      | "pdf_only"
      | "needs_repair";
    openUnifiedPaperContextMenu(event, {
      host: this.plugin,
      key: row.zotero_key,
      title: row.title,
      notePath: row.main_note_path,
      hasPdf: row.has_pdf,
      indexStatus: derived,
      needsDiagnostic:
        derived === "needs_repair" ||
        row.needs_diagnostic ||
        row.ocr_status === "failed" ||
        row.ocr_status === "done_incomplete",
      onOpenNote: () =>
        this._openNote(row.main_note_path, event, row.zotero_key),
      onOpenPdf: () => void this.plugin.openPaperPdf(row.zotero_key),
      onOpenSplit: this.plugin.openPaperSplitReading
        ? () =>
            void this.plugin.openPaperSplitReading!(
              row.zotero_key,
              row.main_note_path
            )
        : undefined,
      onRunOcr: () => {
        if (this.plugin.requestIndexRun) {
          void this.plugin.requestIndexRun({
            kind: "papers",
            keys: [row.zotero_key],
            force: true,
          });
          return;
        }
        void this.plugin.requestOcrRun({
          kind: "papers",
          keys: [row.zotero_key],
          force: true,
        });
      },
      onEmbedPaper: () => {
        if (this.plugin.requestIndexRun) {
          void this.plugin.requestIndexRun({
            kind: "papers",
            keys: [row.zotero_key],
          });
          return;
        }
        void this.plugin.getClient().daemonTriggerAutoEmbed?.();
      },
      onAssignProject: () => {
        // Preserve existing multi-selection when assigning via context menu
        if (!this._selectedKeys.has(row.zotero_key)) {
          this._selectedKeys.add(row.zotero_key);
        }
        this._openDockPopover = "move";
        this.plugin.layerStack?.register(
          "pf-base-dock-move",
          () => {
            this._closeDockPopover();
          },
          {
            priority: LAYER_PRIORITY.popover,
            element: this._selectionSlotEl ?? this.containerEl,
          }
        );
        this._syncSelectionUi();
      },
      onFetchPdf: () => {
        this._triggerFetchPdfForRow(row);
      },
      onOpenDiagnostic: () => this.plugin.openOcrDiagnostic(row.zotero_key),
    });
  }

  private _ensureCollapsedGroupsLoaded(): void {
    if (this._collapsedGroupsLoaded) return;
    this._collapsedGroupsLoaded = true;
    const raw = this.config?.get?.("collapsed_groups");
    if (Array.isArray(raw)) {
      for (const g of raw) {
        if (typeof g === "string" && g) this._collapsedGroups.add(g);
      }
    }
  }

  private _toggleGroupCollapse(label: string): void {
    if (this._collapsedGroups.has(label)) {
      this._collapsedGroups.delete(label);
    } else {
      this._collapsedGroups.add(label);
    }
    try {
      this.config?.set?.("collapsed_groups", Array.from(this._collapsedGroups));
    } catch {
      // Optional in minimal mock configs
    }
    this._renderBodyOnly();
  }

  private _getActiveSort(): { key: string; dir: "ASC" | "DESC" } | null {
    if (this._localSort) return this._localSort;
    try {
      const cfgSort = this.config?.getSort?.();
      if (
        Array.isArray(cfgSort) &&
        cfgSort.length > 0 &&
        cfgSort[0]?.property
      ) {
        const clean = String(cfgSort[0].property).replace(
          /^(note|file|formula)\./,
          ""
        );
        return {
          key: clean === "file.name" ? "title" : clean,
          dir: cfgSort[0].direction === "DESC" ? "DESC" : "ASC",
        };
      }
    } catch {
      // ignore
    }
    return null;
  }

  private _buildPaperCard(
    row: BasePaperRowDto,
    cardIdx: number,
    flatItems: RenderItem[],
    showCheckboxes: boolean,
    isZh: boolean
  ): HTMLElement {
    const doc = this._cardsWrapEl?.ownerDocument || document;
    const lang = isZh ? "zh" : "en";
    const isSelected = this._selectedKeys.has(row.zotero_key);
    const isKbActive = this._focusedRowIdx === cardIdx;
    const card = doc.createElement("article");
    card.className = `pf-paper-card${isSelected ? " is-selected" : ""}${isKbActive ? " is-kb-active" : ""}`;
    card.setAttribute("role", "listitem");
    card.setAttribute("tabindex", isKbActive ? "0" : "-1");
    card.setAttribute("data-paper-key", row.zotero_key);
    card.setAttribute("data-flat-idx", String(cardIdx));
    card.setAttribute("data-pf-testid", "base-paper-card");
    card.setAttribute("draggable", "true");

    card.addEventListener("click", () => {
      this._focusedRowIdx = cardIdx;
      this._syncFocusedRowUi(false);
    });
    card.addEventListener("contextmenu", (e) =>
      this._openRowContextMenu(e, row)
    );
    this._bindPaperDragSource(card, row);

    const top = mkEl(card, "div", { cls: "pf-card-top" });
    const topLeft = mkEl(top, "div", { cls: "pf-card-top-left" });
    if (showCheckboxes) {
      const cb = mkEl(topLeft, "input", {
        attr: {
          type: "checkbox",
          "data-pf-select-key": row.zotero_key,
          "aria-label": row.title || row.zotero_key,
        },
      }) as HTMLInputElement;
      cb.checked = isSelected;
      cb.addEventListener("click", (e) => {
        this._pendingShiftKey = e.shiftKey;
      });
      cb.addEventListener("change", () => {
        const checked = cb.checked;
        if (this._pendingShiftKey && this._lastSelectedIdx !== null) {
          const start = Math.min(this._lastSelectedIdx, cardIdx);
          const end = Math.max(this._lastSelectedIdx, cardIdx);
          for (let i = start; i <= end && i < flatItems.length; i += 1) {
            const targetKey = flatItems[i]?.row.zotero_key;
            if (!targetKey) continue;
            if (checked) this._selectedKeys.add(targetKey);
            else this._selectedKeys.delete(targetKey);
          }
        } else {
          if (checked) this._selectedKeys.add(row.zotero_key);
          else this._selectedKeys.delete(row.zotero_key);
        }
        this._pendingShiftKey = false;
        this._lastSelectedIdx = cardIdx;
        this._syncSelectionUi();
      });
    }
    const metaStr = [
      formatDisplayAuthor(row.first_author),
      row.journal,
      row.year,
    ]
      .filter(Boolean)
      .join(" · ");
    const rawMetaTip = [row.first_author, row.journal, row.year]
      .filter(Boolean)
      .join(" · ");
    mkEl(topLeft, "div", {
      cls: "pf-card-meta-line pf-tnum",
      text: metaStr || row.zotero_key,
      attr: rawMetaTip ? { title: rawMetaTip } : undefined,
    });

    const parsedPart = parsePartitionParts(row.journal_partition);
    if (row.impact_factor || parsedPart.display) {
      const pill = mkEl(top, "span", {
        cls: `pf-if-pill pf-tnum${parsedPart.isTop ? " is-top" : ""}`,
      });
      if (row.impact_factor) {
        mkEl(pill, "span", { text: row.impact_factor });
      }
      if (row.impact_factor && parsedPart.display) {
        mkEl(pill, "span", { cls: "pf-if-sep", text: "·" });
      }
      if (parsedPart.display) {
        mkEl(pill, "span", {
          cls: `pf-base-quartile-pill${parsedPart.isTop ? " is-q1" : ""}`,
          text: parsedPart.display,
          attr: { "data-pf-testid": "base-quartile-pill" },
        });
      }
    }

    const titleLink = mkEl(card, "a", {
      cls: "pf-card-title",
      text: row.title || row.zotero_key,
      attr: {
        href: "#",
        role: "link",
        "data-pf-testid": "base-open-note",
        title: row.title || row.zotero_key,
      },
    });
    titleLink.addEventListener("click", (e) => {
      this._handleTitleClick(e, row);
    });
    titleLink.addEventListener("auxclick", (e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      this._openNote(row.main_note_path, e, row.zotero_key);
    });
    bindObsidianHoverPreview(
      this.app ?? this.plugin.app,
      titleLink,
      "paperforge",
      row.main_note_path
    );
    if (isSuspiciousGarbledTitle(row.title)) {
      mkEl(card, "span", {
        cls: "pf-base-meta-warn",
        text: isZh ? "元信息待核对" : "Check metadata",
        attr: {
          title: isZh
            ? "标题可能存在编码/字体映射异常，请核对文献元信息"
            : "Title may have corrupted encoding or font mapping; check metadata",
          "data-pf-testid": "base-meta-warn",
        },
      });
    }

    const cachedMem = this._memoryCache.get(row.zotero_key);
    const memSnippet = cachedMem?.facets?.[0]?.content || "";
    const snippetText =
      row.abstract ||
      this._abstractCache.get(row.zotero_key) ||
      memSnippet ||
      [row.journal, row.domain].filter(Boolean).join(" · ") ||
      (isZh
        ? "点击预览查看摘要与研究记忆…"
        : "Click preview for abstract & memory…");
    mkEl(card, "div", { cls: "pf-card-snippet", text: snippetText });

    const footer = mkEl(card, "div", { cls: "pf-card-footer" });
    const footerLeft = mkEl(footer, "div", { cls: "pf-card-footer-left" });
    this._renderReadingProgressPill(footerLeft, row.zotero_key, isZh);
    for (const n of this._folderNamesForPaper(row).slice(0, 2)) {
      mkEl(footerLeft, "span", { cls: "pf-proj-tag", text: n });
    }
    if (this._isViewingInbox() || row.zotero_out_of_scope === true) {
      this._renderZoteroSourcePills(footerLeft, row, true);
    }
    const rawOcr = row.ocr_status || "pending";
    const isRunning = Boolean(this.plugin.isOcrRunningForKey?.(row.zotero_key));
    const derived = isRunning ? "indexing" : this._deriveIndexStatus(row);
    const needsRepair =
      !isRunning &&
      (derived === "needs_repair" ||
        rawOcr === "failed" ||
        rawOcr === "done_incomplete");
    const isMissingPdf = this._isRowMissingPdf(row);
    const statusActionKey = needsRepair
      ? "needs_repair"
      : derived === "indexing"
        ? "indexing"
        : isMissingPdf || derived === "no_pdf"
          ? "no_pdf"
          : derived === "indexed"
            ? "indexed"
            : derived === "indexed_text_only"
              ? "indexed_text_only"
              : "pdf_only";
    const statusToneCls =
      statusActionKey === "needs_repair"
        ? rawOcr === "failed"
          ? " is-amber is-fail"
          : " is-amber"
        : statusActionKey === "no_pdf"
          ? " is-amber is-muted"
          : statusActionKey === "indexing"
            ? " is-running"
            : statusActionKey === "indexed_text_only"
              ? " is-info"
              : statusActionKey === "indexed"
                ? " is-done"
                : " is-muted";
    const statusIcon: PfIconName =
      statusActionKey === "needs_repair" || statusActionKey === "no_pdf"
        ? "alert-triangle"
        : statusActionKey === "indexing"
          ? "refresh-cw"
          : statusActionKey === "indexed"
            ? "check-circle"
            : statusActionKey === "indexed_text_only"
              ? "check"
              : "file-text";
    const statusTip =
      statusActionKey === "no_pdf"
        ? isZh
          ? "点击抓取原文 PDF"
          : "Click to fetch PDF"
        : statusActionKey === "pdf_only"
          ? isZh
            ? "点击解析全文"
            : "Click to parse full text"
          : statusActionKey === "needs_repair"
            ? t("base_status_diag_tip")
            : statusActionKey === "indexed_text_only"
              ? isZh
                ? "点击补全语义向量"
                : "Click to build semantic vectors"
              : statusActionKey === "indexing"
                ? isZh
                  ? "点击查看任务队列"
                  : "Click to open activity queue"
                : isZh
                  ? "点击查看解析诊断"
                  : "Click to view parse diagnostics";
    const statusTestId =
      statusActionKey === "needs_repair"
        ? "base-status-diag"
        : `card-status-${statusActionKey.replace(/_/g, "-")}`;
    const statusBtn = mkEl(footerLeft, "button", {
      cls: `pf-card-status is-clickable${statusToneCls}`,
      attr: {
        type: "button",
        title: statusTip,
        "data-pf-status-action": statusActionKey,
        "data-pf-testid": statusTestId,
      },
    });
    const statusIco = mkEl(statusBtn, "span", {
      cls: "pf-badge-ico",
      attr: { "aria-hidden": "true" },
    });
    setPfIcon(statusIco, statusIcon, 12);
    // GAP-OCR-14: Use canonical 6-state label matching Table, Companion, Orb & Quick Switcher
    const statusLabel = formatBaseCanonicalStatusLabel(statusActionKey, lang);
    mkEl(statusBtn, "span", {
      text: statusLabel,
    });
    statusBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this._triggerStatusNextAction(row, statusActionKey);
    });

    const endSlot = mkEl(footer, "div", { cls: "pf-card-end-slot" });
    const totalAnns = (row.user_ann_count || 0) + (row.agent_ann_count || 0);
    const endRestBtn = mkEl(endSlot, "button", {
      cls: "pf-card-end-rest pf-card-hover-cta pf-tnum is-clickable",
      attr: {
        type: "button",
        "data-pf-testid": "card-quick-preview",
        title: isZh ? "打开侧滑预览与快捷操作" : "Open preview & quick actions",
      },
      text:
        totalAnns > 0
          ? isZh
            ? `${totalAnns} 条批注`
            : `${totalAnns} notes`
          : isZh
            ? "预览 / 操作"
            : "Quick actions",
    });
    endRestBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this._toggleSidePeekForRow(row);
    });

    const acts = mkEl(endSlot, "div", { cls: "pf-card-hover-actions" });
    if (!isMissingPdf) {
      const readPdfBtn = mkEl(acts, "button", {
        cls: "pf-card-act-btn is-primary",
        text: isZh ? "读 PDF" : "PDF",
        attr: { type: "button", "data-pf-testid": "card-open-pdf" },
      });
      readPdfBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.plugin.openPaperPdf(row.zotero_key);
      });
    } else {
      const fetchPdfBtn = mkEl(acts, "button", {
        cls: "pf-card-act-btn is-amber",
        text: isZh ? "抓取 PDF" : "Fetch PDF",
        attr: { type: "button", "data-pf-testid": "card-fetch-pdf" },
      });
      fetchPdfBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this._triggerFetchPdfForRow(row);
      });
    }
    if (!isMissingPdf && this.plugin.openPaperSplitReading) {
      const splitBtn = mkEl(acts, "button", {
        cls: "pf-card-act-btn",
        text: isZh ? "分栏" : "Split",
        attr: { type: "button", "data-pf-testid": "card-open-split" },
      });
      splitBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.plugin.openPaperSplitReading?.(
          row.zotero_key,
          row.main_note_path
        );
      });
    }
    const moveCardBtn = mkEl(acts, "button", {
      cls: "pf-card-act-btn",
      text: isZh ? "移入项目" : "Project",
      attr: { type: "button", "data-pf-testid": "card-move-folder" },
    });
    moveCardBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this._selectedKeys.add(row.zotero_key);
      this._openDockPopover = "move";
      this.plugin.layerStack?.register(
        "pf-base-dock-move",
        () => {
          this._closeDockPopover();
        },
        {
          priority: LAYER_PRIORITY.popover,
          element: this._selectionSlotEl ?? this.containerEl,
        }
      );
      this._syncSelectionUi();
    });
    const peekCardBtn = createPfIconBtn(acts, {
      icon: "eye",
      label: isZh ? "侧滑预览" : "Peek",
      size: 13,
      cls: "pf-card-act-btn",
      testid: "base-row-peek",
    });
    peekCardBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this._toggleSidePeekForRow(row);
    });
    const moreCardBtn = createPfIconBtn(acts, {
      icon: "more-horizontal",
      label: t("base_row_more_actions"),
      size: 13,
      cls: "pf-card-act-btn",
      testid: "card-more",
    });
    moreCardBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this._openRowContextMenu(e, row);
    });

    return card;
  }

  private _renderCards(flatItems: RenderItem[], reset = true): void {
    const host = this._cardsWrapEl;
    if (!host) return;
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    const showCheckboxes = this.config?.get?.("show_checkboxes") !== false;
    let grid: HTMLElement;
    if (reset) {
      host.textContent = "";
      this._renderedCardCount = 0;

      // GAP-BASE-15: Cards parity toolbar (Select All + Sort dropdown + direction indicator)
      const toolbar = mkEl(host, "div", {
        cls: "pf-cards-toolbar",
        attr: { "data-pf-testid": "base-cards-toolbar" },
      });
      this._selectAllCbEl = null;
      if (showCheckboxes) {
        const selectAllLabel = mkEl(toolbar, "label", {
          cls: "pf-cards-select-all pf-tnum",
        });
        const selectAllCb = mkEl(selectAllLabel, "input", {
          attr: {
            type: "checkbox",
            "aria-label": t("base_select_all_aria"),
            "data-pf-testid": "cards-select-all",
          },
        }) as HTMLInputElement;
        this._selectAllCbEl = selectAllCb;
        selectAllCb.checked =
          flatItems.length > 0 && this._selectedKeys.size === flatItems.length;
        selectAllCb.indeterminate =
          this._selectedKeys.size > 0 &&
          this._selectedKeys.size < flatItems.length;
        selectAllCb.addEventListener("change", () => {
          if (selectAllCb.checked) {
            for (const it of flatItems)
              this._selectedKeys.add(it.row.zotero_key);
          } else {
            this._selectedKeys.clear();
          }
          this._lastSelectedIdx = null;
          this._syncSelectionUi();
        });
        mkEl(selectAllLabel, "span", {
          text: isZh
            ? `全选 (${flatItems.length})`
            : `Select all (${flatItems.length})`,
        });
      }

      const sortWrap = mkEl(toolbar, "div", { cls: "pf-cards-sort-wrap" });
      const activeSort = this._getActiveSort();
      const sortSel = mkEl(sortWrap, "select", {
        cls: "pf-cards-sort-select",
        attr: {
          "aria-label": isZh ? "卡片排序字段" : "Sort cards by",
          "data-pf-testid": "cards-sort-select",
        },
      }) as HTMLSelectElement;
      const sortChoices: Array<{ value: string; label: string }> = [
        { value: "", label: isZh ? "默认排序" : "Default order" },
        { value: "title", label: isZh ? "按标题" : "Title" },
        { value: "year", label: isZh ? "按年份" : "Year" },
        { value: "impact_factor", label: isZh ? "按影响因子" : "IF" },
        { value: "first_author", label: isZh ? "按作者" : "Author" },
        { value: "journal", label: isZh ? "按期刊" : "Journal" },
        { value: "ocr_status", label: isZh ? "按索引状态" : "Status" },
        { value: "projects", label: isZh ? "按项目" : "Projects" },
      ];
      for (const opt of sortChoices) {
        const optEl = mkEl(sortSel, "option", {
          text: opt.label,
          attr: { value: opt.value },
        }) as HTMLOptionElement;
        if ((activeSort?.key || "") === opt.value) optEl.selected = true;
      }
      sortSel.addEventListener("change", () => {
        const val = sortSel.value;
        if (!val) {
          this._localSort = null;
          try {
            this.config?.set?.("sort", []);
          } catch {
            // optional
          }
        } else {
          const dir: "ASC" | "DESC" =
            val === "impact_factor" || val === "year" ? "DESC" : "ASC";
          this._localSort = { key: val, dir };
          try {
            this.config?.set?.("sort", [
              {
                property: `note.${val}` as obsidian.BasesPropertyId,
                direction: dir,
              },
            ]);
          } catch {
            // optional
          }
        }
        this._renderBodyOnly();
      });

      if (activeSort) {
        const dirBtn = mkEl(sortWrap, "button", {
          cls: "pf-btn pf-btn-ghost pf-btn-sm pf-cards-sort-dir",
          text: activeSort.dir === "DESC" ? "↓" : "↑",
          attr: {
            type: "button",
            "data-pf-testid": "cards-sort-dir",
            "aria-label":
              activeSort.dir === "DESC"
                ? isZh
                  ? "降序（点击切换升序）"
                  : "Descending (click for ascending)"
                : isZh
                  ? "升序（点击切换降序）"
                  : "Ascending (click for descending)",
            title:
              activeSort.dir === "DESC"
                ? isZh
                  ? "当前降序"
                  : "Descending"
                : isZh
                  ? "当前升序"
                  : "Ascending",
          },
        });
        dirBtn.addEventListener("click", () => {
          const nextDir: "ASC" | "DESC" =
            activeSort.dir === "DESC" ? "ASC" : "DESC";
          this._localSort = { key: activeSort.key, dir: nextDir };
          try {
            this.config?.set?.("sort", [
              {
                property: `note.${activeSort.key}` as obsidian.BasesPropertyId,
                direction: nextDir,
              },
            ]);
          } catch {
            // optional
          }
          this._renderBodyOnly();
        });
      }

      grid = mkEl(host, "div", {
        cls: "pf-card-grid",
        attr: { role: "list", "data-pf-testid": "base-card-grid" },
      });
    } else {
      host.querySelector(".pf-cards-more-wrap")?.remove();
      grid =
        host.querySelector<HTMLElement>(".pf-card-grid") ??
        mkEl(host, "div", {
          cls: "pf-card-grid",
          attr: { role: "list", "data-pf-testid": "base-card-grid" },
        });
    }

    const doc = host.ownerDocument || document;
    const frag = doc.createDocumentFragment();
    const limit = Math.min(flatItems.length, this._renderedCardCount + 40);

    for (let idx = this._renderedCardCount; idx < limit; idx += 1) {
      const { row } = flatItems[idx];
      frag.appendChild(
        this._buildPaperCard(row, idx, flatItems, showCheckboxes, isZh)
      );
    }

    grid.appendChild(frag);
    this._renderedCardCount = limit;
    const rem = flatItems.length - this._renderedCardCount;
    if (rem > 0) {
      const moreWrap = mkEl(host, "div", { cls: "pf-cards-more-wrap" });
      const btn = mkEl(moreWrap, "button", {
        cls: "pf-base-load-more-btn",
        text: t("base_load_more").replace("{remaining}", String(rem)),
        attr: { type: "button", "data-pf-testid": "base-cards-load-more" },
      });
      btn.addEventListener("click", () => this._renderCards(flatItems, false));
    }
  }

  private _toggleColumnSort(col: ColumnSpec): void {
    const cur = this._getActiveSort();
    const descFirst = col.key === "impact_factor";
    let next: { key: string; dir: "ASC" | "DESC" } | null;
    if (!cur || cur.key !== col.key) {
      next = { key: col.key, dir: descFirst ? "DESC" : "ASC" };
    } else if (descFirst ? cur.dir === "DESC" : cur.dir === "ASC") {
      next = { key: col.key, dir: descFirst ? "ASC" : "DESC" };
    } else {
      next = null;
    }
    this._localSort = next;
    try {
      this.config?.set?.(
        "sort",
        next ? [{ property: col.id, direction: next.dir }] : []
      );
    } catch {
      // Optional in minimal mock configs
    }
    this._renderBodyOnly();
  }

  private _sortItems(
    items: RenderItem[],
    sort: { key: string; dir: "ASC" | "DESC" } | null
  ): RenderItem[] {
    if (!sort) return items;
    const { key, dir } = sort;
    const mul = dir === "DESC" ? -1 : 1;
    const readCellVal = (item: RenderItem): string | number | null => {
      const r = item.row;
      switch (key) {
        case "title":
        case "file.name":
          return (r.title || r.zotero_key || "").trim().toLowerCase();
        case "first_author":
          return (r.first_author || "").trim().toLowerCase();
        case "year": {
          const n = Number.parseFloat(String(r.year || ""));
          return Number.isFinite(n) ? n : null;
        }
        case "journal":
          return (r.journal || "").trim().toLowerCase();
        case "impact_factor": {
          const n = Number.parseFloat(String(r.impact_factor || ""));
          return Number.isFinite(n) ? n : null;
        }
        case "projects":
          return this._folderNamesForPaper(r).join(", ").trim().toLowerCase();
        case "domain":
          return (r.domain || "").trim().toLowerCase();
        case "annotations":
          return (
            (r.user_ann_count || 0) +
            (r.agent_ann_count || 0) +
            (r.memory_facet_count || 0)
          );
        case "ocr_status": {
          const rankMap: Record<string, number> = {
            indexed: 1,
            indexed_text_only: 2,
            indexing: 3,
            pdf_only: 4,
            needs_repair: 5,
            no_pdf: 6,
          };
          const derived =
            r.index_status ||
            (r.ocr_status === "done"
              ? (r.valid_vector_count ?? 0) > 0
                ? "indexed"
                : "indexed_text_only"
              : r.has_pdf
                ? "pdf_only"
                : "no_pdf");
          const deepBonus = r.deep_reading_status === "done" ? 0 : 0.5;
          return (rankMap[derived] ?? 9) + deepBonus;
        }
        default:
          return readValueString(
            item.entry?.getValue?.(key as obsidian.BasesPropertyId) ??
              item.entry?.getValue?.(`note.${key}` as obsidian.BasesPropertyId)
          )
            .trim()
            .toLowerCase();
      }
    };
    return [...items].sort((a, b) => {
      const va = readCellVal(a);
      const vb = readCellVal(b);
      if (va === null && vb === null) return 0;
      if (va === null) return 1;
      if (vb === null) return -1;
      if (typeof va === "number" && typeof vb === "number") {
        return (va - vb) * mul;
      }
      const sa = String(va).trim();
      const sb = String(vb).trim();
      if (!sa && !sb) return 0;
      if (!sa) return 1;
      if (!sb) return -1;
      return sa.localeCompare(sb) * mul;
    });
  }

  private _columnWidthsStorageKey(): string {
    const viewName = String(this.config?.name || "").trim();
    const basePath = this._resolveActiveBaseFile()?.path?.trim() || "";
    const scope = viewName || basePath || "default";
    return `pf-base-col-widths:${scope}`;
  }

  private _readSavedColumnSizes(): Record<string, number> {
    const out: Record<string, number> = {};
    const raw =
      (this.config?.get?.("columnSize") as
        | Record<string, unknown>
        | undefined) ??
      (this.config?.get?.("widths") as Record<string, unknown> | undefined);
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 40) out[k] = Math.round(n);
      }
    }
    try {
      const storedRaw = globalThis.localStorage?.getItem(
        this._columnWidthsStorageKey()
      );
      if (storedRaw) {
        const parsed = JSON.parse(storedRaw) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            const n = Number(v);
            if (Number.isFinite(n) && n >= 40) out[k] = Math.round(n);
          }
        }
      }
    } catch {
      // Ignore storage access errors in sandboxed/headless runtimes
    }
    for (const [k, v] of Object.entries(this._localColumnSizes)) {
      if (Number.isFinite(v) && v >= 40) out[k] = Math.round(v);
    }
    return out;
  }

  private _resolveActiveBaseFile(): obsidian.TFile | null {
    const self = this as unknown as {
      file?: { path?: string };
      controller?: { file?: { path?: string } };
    };
    const pathCandidates = [
      self.file?.path,
      self.controller?.file?.path,
      this.app?.workspace?.getActiveFile?.()?.path,
    ].filter(
      (p): p is string => typeof p === "string" && p.trim().endsWith(".base")
    );
    const vault = this.app?.vault as unknown as {
      getAbstractFileByPath?: (p: string) => unknown;
    };
    for (const p of pathCandidates) {
      const f = vault?.getAbstractFileByPath?.(p.trim());
      if (f) return f as obsidian.TFile;
    }
    return null;
  }

  private _persistColumnSizes(next: Record<string, number>): void {
    this._localColumnSizes = { ...next };
    try {
      this.config?.set?.("columnSize", next);
    } catch {
      // Optional in minimal mock configs
    }
    try {
      const storageKey = this._columnWidthsStorageKey();
      if (Object.keys(next).length > 0) {
        globalThis.localStorage?.setItem(storageKey, JSON.stringify(next));
      } else {
        globalThis.localStorage?.removeItem(storageKey);
      }
    } catch {
      // Ignore storage quota / access errors
    }
    const vault = this.app?.vault as unknown as {
      process?: (
        file: obsidian.TFile,
        fn: (data: string) => string
      ) => Promise<string>;
    };
    if (typeof vault?.process !== "function") return;
    const baseFile = this._resolveActiveBaseFile();
    if (!baseFile) return;
    const viewName = String(this.config?.name || "").trim();
    void vault
      .process(baseFile, (data: string) =>
        patchBaseColumnSizeYaml(data, viewName, next)
      )
      .catch(() => {
        // Non-fatal: in-memory BasesViewConfig & localStorage remain updated
      });
  }

  private _isNarrowMainPane(): boolean {
    const w =
      this._mainPaneEl?.clientWidth || this._tableWrapEl?.clientWidth || 0;
    return w > 0 && w <= 540;
  }

  private _syncTableWidthForViewport(): void {
    const narrow = this._isNarrowMainPane();
    if (this._tableEl) {
      if (narrow) {
        this._tableEl.style.removeProperty("width");
      } else if (this._lastExplicitTablePx && this._lastExplicitTablePx > 0) {
        this._tableEl.style.width = `${this._lastExplicitTablePx}px`;
      }
    }
    if (narrow !== this._lastNarrowMode) {
      this._lastNarrowMode = narrow;
      if (
        this._shellMounted &&
        this._viewMode === "table" &&
        this._currentSlots.length > 500
      ) {
        this._renderBodyOnly();
      }
    }
  }

  private _resetColumnWidth(
    col: ColumnSpec,
    allDataCols: ColumnSpec[],
    dataColEls: HTMLElement[]
  ): void {
    const prev = this._readSavedColumnSizes();
    const next: Record<string, number> = { ...prev };
    delete next[String(col.id)];
    delete next[col.key];
    this._persistColumnSizes(next);
    const defaults = computeColumnWidths(allDataCols);
    let allExplicitPx = true;
    let totalPx = 0;
    const checkCol = this._colgroupEl?.querySelector<HTMLElement>(
      ".pf-base-colgroup-check"
    );
    if (checkCol) {
      const checkW = parseFloat(checkCol.style.width);
      totalPx +=
        Number.isFinite(checkW) && checkW > 0 ? Math.round(checkW) : 34;
    }
    dataColEls.forEach((el, i) => {
      const c = allDataCols[i];
      const savedW = next[String(c.id)] ?? next[c.key];
      if (savedW) {
        el.style.width = `${savedW}px`;
        totalPx += savedW;
      } else {
        const defW = defaults[i];
        el.style.width = defW;
        if (defW.endsWith("px")) {
          totalPx += Math.round(parseFloat(defW) || 0);
        } else {
          allExplicitPx = false;
        }
      }
    });
    if (this._tableEl) {
      if (allExplicitPx && totalPx > 0) {
        this._lastExplicitTablePx = totalPx;
        if (this._isNarrowMainPane()) {
          this._tableEl.style.removeProperty("width");
        } else {
          this._tableEl.style.width = `${totalPx}px`;
        }
        this._tableEl.style.setProperty(
          "--pf-base-table-min-w",
          `${totalPx}px`
        );
      } else {
        this._lastExplicitTablePx = null;
        this._tableEl.style.removeProperty("width");
        const minTablePx = computeTableMinWidthPx(
          allDataCols,
          next,
          Boolean(checkCol)
        );
        this._tableEl.style.setProperty(
          "--pf-base-table-min-w",
          `${minTablePx}px`
        );
      }
    }
  }

  private _bindColumnResize(
    resizer: HTMLElement,
    th: HTMLElement,
    colEl: HTMLElement,
    col: ColumnSpec,
    allColEls?: HTMLElement[],
    allThEls?: HTMLElement[],
    allDataCols?: ColumnSpec[]
  ): void {
    resizer.addEventListener("click", (e) => e.stopPropagation());
    resizer.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const dataCols = allDataCols ?? this._currentColumns;
      const colEls =
        allColEls ??
        Array.from(
          this._colgroupEl?.querySelectorAll<HTMLElement>("col") ?? []
        );
      const dataColEls = colEls.filter(
        (el) => !el.classList.contains("pf-base-colgroup-check")
      );
      this._resetColumnWidth(col, dataCols, dataColEls);
    });
    resizer.addEventListener("pointerdown", (startEv: PointerEvent) => {
      startEv.preventDefault();
      startEv.stopPropagation();
      const doc = resizer.ownerDocument || document;
      const wrapEl = this._tableWrapEl;
      const tableEl = this._tableEl;
      const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
      const startX = startEv.clientX;

      const resolvedColEls =
        allColEls && allColEls.length > 0
          ? allColEls
          : Array.from(
              this._colgroupEl?.querySelectorAll<HTMLElement>("col") ?? [colEl]
            );
      const resolvedThEls =
        allThEls && allThEls.length > 0
          ? allThEls
          : Array.from(
              this._theadEl?.querySelectorAll<HTMLElement>("thead th") ?? [th]
            );
      const resolvedDataCols = allDataCols ?? this._currentColumns;

      // Save prior inline styles so pointercancel restores cleanly
      const prevColWidths = resolvedColEls.map((el) => el.style.width);
      const prevTableWidth = tableEl ? tableEl.style.width : "";
      const prevTableMinW = tableEl
        ? tableEl.style.getPropertyValue("--pf-base-table-min-w")
        : "";

      // Snapshot EVERY <col>'s actual rendered pixel width and freeze ALL simultaneously
      const targetIdx = resolvedColEls.indexOf(colEl);
      const frozenWidths: number[] = resolvedColEls.map((cEl, i) => {
        const isCheck = cEl.classList.contains("pf-base-colgroup-check");
        const headerEl = resolvedThEls[i];
        const rectW = headerEl ? headerEl.getBoundingClientRect().width : 0;
        const parsedStyleW =
          cEl.style.width && cEl.style.width.endsWith("px")
            ? parseFloat(cEl.style.width)
            : 0;
        const fallback = isCheck
          ? 34
          : Number.isFinite(parsedStyleW) && parsedStyleW >= 48
            ? parsedStyleW
            : 120;
        const minW = isCheck ? 34 : 48;
        const w = Math.max(minW, Math.round(rectW > 0 ? rectW : fallback));
        cEl.style.width = `${w}px`;
        return w;
      });

      const baseTableW = frozenWidths.reduce((sum, w) => sum + w, 0);
      if (tableEl) {
        tableEl.style.width = `${baseTableW}px`;
        tableEl.style.setProperty("--pf-base-table-min-w", `${baseTableW}px`);
      }

      const startW =
        targetIdx >= 0
          ? frozenWidths[targetIdx]
          : Math.max(48, Math.round(th.getBoundingClientRect().width || 120));
      let latestW = startW;

      resizer.classList.add("is-dragging");
      wrapEl?.classList.add("is-col-resizing");

      // Crisp 2px accent guide line + floating pixel pill positioned cleanly above header divider
      let guideEl: HTMLElement | null = null;
      let pillEl: HTMLElement | null = null;
      const updateOverlayPosition = (widthPx: number) => {
        if (!wrapEl) return;
        const wrapRect = wrapEl.getBoundingClientRect();
        const thRect = th.getBoundingClientRect();
        const scrollLeft = wrapEl.scrollLeft || 0;
        const guideLeft =
          wrapRect.width > 0 || thRect.width > 0
            ? Math.round(thRect.left - wrapRect.left + scrollLeft + widthPx)
            : Math.round(widthPx);
        const guideHeight = Math.max(
          tableEl?.scrollHeight || 0,
          wrapEl.clientHeight || 0,
          48
        );
        if (guideEl) {
          guideEl.style.left = `${guideLeft}px`;
          guideEl.style.height = `${guideHeight}px`;
        }
        if (pillEl) {
          const leftLockedLabel = (() => {
            const raw = t("base_resize_left_locked");
            if (raw && raw !== "base_resize_left_locked") return raw;
            return isZh ? "锁定左侧列宽" : "Left locked";
          })();
          pillEl.textContent = `${widthPx}px · ${leftLockedLabel}`;
          pillEl.style.left = `${Math.max(4, guideLeft)}px`;
        }
      };

      if (wrapEl) {
        guideEl = mkEl(wrapEl, "div", {
          cls: "pf-base-resize-guide",
          attr: {
            "aria-hidden": "true",
            "data-pf-testid": "base-resize-guide",
          },
        });
        pillEl = mkEl(wrapEl, "div", {
          cls: "pf-base-resize-pill pf-tnum",
          attr: {
            "aria-hidden": "true",
            "data-pf-testid": "base-resize-pill",
          },
        });
        updateOverlayPosition(latestW);
      }

      const onMove = (moveEv: PointerEvent) => {
        latestW = Math.max(48, Math.round(startW + (moveEv.clientX - startX)));
        const delta = latestW - startW;
        colEl.style.width = `${latestW}px`;
        if (tableEl) {
          const nextTableW = `${baseTableW + delta}px`;
          tableEl.style.width = nextTableW;
          tableEl.style.setProperty("--pf-base-table-min-w", nextTableW);
        }
        updateOverlayPosition(latestW);
      };
      const cleanup = () => {
        doc.removeEventListener("pointermove", onMove);
        doc.removeEventListener("pointerup", onUp);
        doc.removeEventListener("pointercancel", onCancel);
        resizer.classList.remove("is-dragging");
        wrapEl?.classList.remove("is-col-resizing");
        guideEl?.remove();
        pillEl?.remove();
        guideEl = null;
        pillEl = null;
        this._activeResizeCleanup = null;
      };
      const onCancel = () => {
        resolvedColEls.forEach((cEl, i) => {
          cEl.style.width = prevColWidths[i];
        });
        if (tableEl) {
          tableEl.style.width = prevTableWidth;
          if (prevTableMinW) {
            tableEl.style.setProperty("--pf-base-table-min-w", prevTableMinW);
          } else {
            tableEl.style.removeProperty("--pf-base-table-min-w");
          }
        }
        cleanup();
      };
      const onUp = () => {
        cleanup();
        const prev = this._readSavedColumnSizes();
        const next: Record<string, number> = { ...prev };
        // Persist frozen integer px widths for every column so layout stays locked
        let dataIdx = 0;
        resolvedColEls.forEach((cEl, i) => {
          if (cEl.classList.contains("pf-base-colgroup-check")) return;
          const dc = resolvedDataCols[dataIdx];
          dataIdx += 1;
          if (!dc) return;
          const w = cEl === colEl ? latestW : frozenWidths[i];
          next[String(dc.id)] = w;
        });
        next[String(col.id)] = latestW;
        this._persistColumnSizes(next);
      };
      this._activeResizeCleanup?.();
      this._activeResizeCleanup = cleanup;
      doc.addEventListener("pointermove", onMove);
      doc.addEventListener("pointerup", onUp);
      doc.addEventListener("pointercancel", onCancel);
    });
  }

  private _renderSummaryFooter(
    tfoot: HTMLElement,
    columns: ColumnSpec[],
    flatItems: RenderItem[],
    showCheckboxes: boolean
  ): void {
    tfoot.textContent = "";
    if (
      this.config?.get?.("show_summary_footer") !== true ||
      flatItems.length === 0
    ) {
      tfoot.classList.add("pf-is-hidden");
      return;
    }
    tfoot.classList.remove("pf-is-hidden");
    const tr = mkEl(tfoot, "tr", {
      cls: "pf-base-summary-row",
      attr: { "data-pf-testid": "base-summary-footer" },
    });
    if (showCheckboxes) {
      mkEl(tr, "td", { cls: "pf-base-cell-check" });
    }
    for (const col of columns) {
      const td = mkEl(tr, "td", {
        cls: col.numeric ? "pf-tnum is-num" : "",
      });
      if (col.key === "title" || col.key === "file.name") {
        td.textContent = t("base_summary_papers").replace(
          "{n}",
          String(flatItems.length)
        );
      } else if (col.key === "impact_factor") {
        const vals = flatItems
          .map((it) => Number.parseFloat(String(it.row.impact_factor || "")))
          .filter((n) => Number.isFinite(n));
        if (vals.length > 0) {
          const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
          td.textContent = t("base_summary_if_avg").replace(
            "{val}",
            avg.toFixed(1)
          );
        }
      } else if (col.key === "year") {
        const yrs = flatItems
          .map((it) => Number.parseInt(String(it.row.year || ""), 10))
          .filter((n) => Number.isFinite(n));
        if (yrs.length > 0) {
          const minY = Math.min(...yrs);
          const maxY = Math.max(...yrs);
          td.textContent = minY === maxY ? String(minY) : `${minY}–${maxY}`;
        }
      }
    }
  }

  private _renderActivityStrip(rawFlatItems: RenderItem[]): void {
    const slot = this._activitySlotEl;
    if (!slot) return;
    const activeTasks =
      (
        this.plugin as unknown as {
          getActiveBackgroundTasks?: () => Array<{
            kind?: string;
            current?: number;
            total?: number;
            progressPct?: number;
          }>;
        }
      ).getActiveBackgroundTasks?.() ?? [];
    const activeOcrTask = activeTasks.find(
      (tk) => tk.kind === "ocr" || tk.kind === "index"
    );
    const activeProg = this.plugin._ocrProgress;
    const isRunningAny =
      Boolean(activeOcrTask) ||
      Boolean(
        (this.plugin as unknown as { _ocrRunning?: boolean })._ocrRunning
      ) ||
      rawFlatItems.some((it) =>
        this.plugin.isOcrRunningForKey(it.row.zotero_key)
      );
    if (!isRunningAny) {
      if (slot.childNodes.length > 0) {
        slot.textContent = "";
      }
      this._activityStripTextEl = null;
      return;
    }
    const cur = activeOcrTask?.current ?? activeProg?.current ?? 0;
    const tot = activeOcrTask?.total ?? activeProg?.total ?? 0;
    const pctVal =
      typeof activeOcrTask?.progressPct === "number" &&
      Number.isFinite(activeOcrTask.progressPct)
        ? Math.max(0, Math.min(100, Math.round(activeOcrTask.progressPct)))
        : typeof (activeProg as { progressPct?: number } | undefined)
              ?.progressPct === "number" &&
            Number.isFinite(
              (activeProg as { progressPct?: number }).progressPct
            )
          ? Math.max(
              0,
              Math.min(
                100,
                Math.round(
                  (activeProg as { progressPct?: number }).progressPct!
                )
              )
            )
          : null;
    const countPart = tot > 0 ? ` ${cur}/${tot}` : "";
    const pctPart = pctVal !== null ? ` · ${pctVal}%` : "";
    const nextText = t("base_parsing_progress").replace(
      "{progress}",
      `${countPart}${pctPart}`
    );
    if (this._activityStripTextEl && slot.contains(this._activityStripTextEl)) {
      if (this._activityStripTextEl.textContent !== nextText) {
        this._activityStripTextEl.textContent = nextText;
      }
      return;
    }
    slot.textContent = "";
    const strip = mkEl(slot, "div", {
      cls: "pf-base-activity-strip pf-tnum",
      attr: { "data-pf-testid": "base-activity-strip" },
    });
    const iconHost = mkEl(strip, "span", { cls: "pf-base-activity-icon" });
    setPfIcon(iconHost, "refresh-cw", 13);
    this._activityStripTextEl = mkEl(strip, "span", {
      text: nextText,
    });
  }

  private _ensureShell(): void {
    const root = this.containerEl;
    if (!root) return;
    this._loadPersistedUiPrefs();
    if (
      this._shellMounted &&
      this._activitySlotEl?.parentElement === root &&
      this._workbenchEl?.parentElement === root
    ) {
      return;
    }
    root.textContent = "";
    this._activityStripTextEl = null;
    this._dockBarEl = null;
    this._dockCountTextEl = null;
    this._dockMoveBtnEl = null;
    this._dockExportBtnEl = null;
    this._dockFillBtnEl = null;
    this._dockDiagBtnEl = null;
    this._dockParseBtnEl = null;
    this._dockPopoverEl = null;
    root.classList.add("pf-base-view-root");
    this._activitySlotEl = mkEl(root, "div", { cls: "pf-base-activity-slot" });
    this._workbenchEl = mkEl(root, "div", { cls: "pf-base-workbench" });
    this._sidebarEl = mkEl(this._workbenchEl, "aside", {
      cls: `pf-org-sidebar${this._sidebarCollapsed ? " is-collapsed" : ""}`,
      attr: { "data-pf-testid": "org-sidebar" },
    });
    this._mainPaneEl = mkEl(this._workbenchEl, "div", {
      cls: "pf-org-main-pane",
    });
    this._mainPaneEl.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      if (
        this._openDockPopover &&
        !target?.closest(".pf-dock-popover") &&
        !target?.closest(".pf-floating-dock")
      ) {
        this._closeDockPopover();
      }
      if (
        this._kitFilterState.pickerOpen &&
        !target?.closest(".pf-kit-filterbar-picker-wrap")
      ) {
        this._kitFilterState.pickerOpen = false;
        this.plugin.layerStack?.unregister("pf-base-filterbar-picker");
        if (this._kitFilterHostEl) {
          this._renderKitFilterBar(
            this._kitFilterHostEl,
            this._lastRawItems,
            this._getFilters()
          );
        }
      }
    });
    this._filterSlotEl = mkEl(this._mainPaneEl, "div", {
      cls: "pf-base-filter-slot",
    });
    this._missingPdfSlotEl = mkEl(this._mainPaneEl, "div", {
      cls: "pf-base-missing-pdf-slot",
    });
    this._emptySlotEl = mkEl(this._mainPaneEl, "div", {
      cls: "pf-base-empty-slot",
    });
    this._tableWrapEl = mkEl(this._mainPaneEl, "div", {
      cls: "pf-base-table-wrap",
      attr: { tabindex: "0" },
    });
    this._cardsWrapEl = mkEl(this._mainPaneEl, "div", {
      cls: "pf-base-cards-wrap pf-is-hidden",
      attr: { tabindex: "0" },
    });
    this._selectionSlotEl = mkEl(this._mainPaneEl, "div", {
      cls: "pf-base-selection-slot",
    });
    this._tableWrapEl.addEventListener("keydown", (e) =>
      this._handleTableKeyDown(e)
    );
    this._cardsWrapEl.addEventListener("keydown", (e) =>
      this._handleTableKeyDown(e)
    );
    if (typeof ResizeObserver === "function" && this._mainPaneEl) {
      try {
        this._mainPaneResizeObserver?.disconnect();
        this._mainPaneResizeObserver = new ResizeObserver(() => {
          this._syncTableWidthForViewport();
        });
        this._mainPaneResizeObserver.observe(this._mainPaneEl);
      } catch {
        this._mainPaneResizeObserver = null;
      }
    }
    this._tableScrollHandler = () => {
      if (!this._tableWrapEl) return;
      const flushScroll = () => {
        if (!this._tableWrapEl) return;
        const isScrolled = this._tableWrapEl.scrollTop > 2;
        if (this._virtualLastIsScrolled !== isScrolled) {
          this._virtualLastIsScrolled = isScrolled;
          this._tableWrapEl.classList.toggle("is-scrolled", isScrolled);
        }
        this._scheduleSaveBaseViewState();
        if (this._virtualActive) {
          this._renderVirtualWindow();
        }
      };
      if (typeof requestAnimationFrame === "function") {
        if (this._virtualRafId !== null) return;
        this._virtualRafId = requestAnimationFrame(() => {
          this._virtualRafId = null;
          flushScroll();
        });
      } else {
        flushScroll();
      }
    };
    this._tableWrapEl.addEventListener("scroll", this._tableScrollHandler, {
      passive: true,
    });
    this._tableEl = mkEl(this._tableWrapEl, "table", { cls: "pf-base-table" });
    this._colgroupEl = mkEl(this._tableEl, "colgroup");
    this._theadEl = mkEl(this._tableEl, "thead");
    this._tbodyEl = mkEl(this._tableEl, "tbody");
    this._tfootEl = mkEl(this._tableEl, "tfoot");
    this._searchInputEl = null;
    this._filterOptionSig = "";
    this._sidebarSig = "";
    this._shellMounted = true;
  }

  private _syncFocusedRowUi(scrollIntoView: boolean): void {
    if (this._currentFlatItems.length === 0) {
      this._focusedRowIdx = -1;
    } else if (this._focusedRowIdx >= this._currentFlatItems.length) {
      this._focusedRowIdx = this._currentFlatItems.length - 1;
    }
    if (this._viewMode === "cards") {
      if (
        this._focusedRowIdx >= this._renderedCardCount &&
        this._renderedCardCount < this._currentFlatItems.length
      ) {
        while (
          this._focusedRowIdx >= this._renderedCardCount &&
          this._renderedCardCount < this._currentFlatItems.length
        ) {
          this._renderCards(this._currentFlatItems, false);
        }
      }
      if (!this._cardsWrapEl) return;
      let activeCard: HTMLElement | null = null;
      const cards =
        this._cardsWrapEl.querySelectorAll<HTMLElement>(".pf-paper-card");
      for (const card of Array.from(cards)) {
        const idx = Number(card.getAttribute("data-flat-idx") ?? "-1");
        const active = this._focusedRowIdx >= 0 && idx === this._focusedRowIdx;
        card.classList.toggle("is-kb-active", active);
        card.tabIndex = active ? 0 : -1;
        if (active) activeCard = card;
      }
      if (scrollIntoView && activeCard) {
        activeCard.scrollIntoView?.({ block: "nearest" });
      }
      return;
    }
    if (this._virtualActive && this._focusedRowIdx >= 0 && this._tableWrapEl) {
      const slotIdx = this._currentSlots.findIndex(
        (s) => s.kind === "row" && s.flatIndex === this._focusedRowIdx
      );
      if (
        slotIdx >= 0 &&
        (slotIdx < this._virtualRange.start ||
          slotIdx >= this._virtualRange.end)
      ) {
        const nextTop = Math.max(0, slotIdx * (this._virtualRowHeight || 32));
        this._tableWrapEl.scrollTop = nextTop;
        this._renderVirtualWindow(true, nextTop);
      }
    } else if (
      this._focusedRowIdx >= this._renderedPaperCount &&
      this._renderedSlotCount < this._currentSlots.length
    ) {
      this._appendNextChunk(
        Math.max(
          INITIAL_CHUNK_SIZE,
          this._focusedRowIdx - this._renderedPaperCount + 1
        )
      );
    }
    if (!this._tbodyEl) return;
    const prevKey = this._lastFocusedRenderedKey;
    if (prevKey) {
      const prevTr = this._rowElByKey.get(prevKey);
      prevTr?.classList.remove("is-kb-active");
      this._lastFocusedRenderedKey = null;
    }
    const nextKey =
      this._focusedRowIdx >= 0
        ? this._currentFlatItems[this._focusedRowIdx]?.row.zotero_key || null
        : null;
    let activeTr: HTMLTableRowElement | null = null;
    if (nextKey) {
      activeTr = this._rowElByKey.get(nextKey) ?? null;
      if (activeTr) {
        activeTr.classList.add("is-kb-active");
        this._lastFocusedRenderedKey = nextKey;
      }
    }
    if (scrollIntoView && activeTr) {
      activeTr.scrollIntoView?.({ block: "nearest" });
    }
  }

  private _toggleSidePeekForRow(row: BasePaperRowDto): void {
    if (this._sidePeek?.isOpen() && this._sidePeekKey === row.zotero_key) {
      this._sidePeek.close();
      return;
    }
    this._openSidePeek(row);
  }

  private async _resolveNoteAbstractAndDoi(
    row: BasePaperRowDto
  ): Promise<{ abstract: string; doi: string }> {
    let abstract = (
      row.abstract ||
      this._abstractCache.get(row.zotero_key) ||
      ""
    ).trim();
    let doi = (row.doi || "").trim();
    if (abstract && doi) return { abstract, doi };
    const app = (this.app ?? this.plugin.app) as unknown as {
      vault?: {
        getAbstractFileByPath?: (p: string) => obsidian.TFile | null;
        cachedRead?: (f: obsidian.TFile) => Promise<string>;
      };
      metadataCache?: {
        getFileCache?: (f: obsidian.TFile) => {
          frontmatter?: Record<string, unknown>;
        } | null;
      };
    };
    const file =
      row.main_note_path &&
      typeof app?.vault?.getAbstractFileByPath === "function"
        ? app.vault.getAbstractFileByPath(row.main_note_path)
        : null;
    if (file) {
      const fm = app?.metadataCache?.getFileCache?.(file)?.frontmatter;
      if (!abstract && typeof fm?.abstract === "string") {
        abstract = fm.abstract.trim();
      }
      if (!doi && typeof fm?.doi === "string") {
        doi = fm.doi.trim();
      }
      if (!abstract && typeof app?.vault?.cachedRead === "function") {
        try {
          const text = await app.vault.cachedRead(file);
          const m = text.match(
            /^#{1,3}\s*(?:Abstract|摘要)\s*\r?\n+([\s\S]{20,1200}?)(?:\r?\n#{1,3}\s|\r?\n---|$)/im
          );
          if (m?.[1]) abstract = m[1].replace(/\s+/g, " ").trim();
        } catch {
          // ignore
        }
      }
    }
    if (abstract) this._abstractCache.set(row.zotero_key, abstract);
    return { abstract, doi };
  }

  private _openSidePeek(row: BasePaperRowDto, inPlaceUpdate = false): void {
    const host = this.containerEl;
    if (!host) return;
    const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
    this._sidePeekKey = row.zotero_key;

    const partDisplay = parsePartitionParts(row.journal_partition).display;
    const subtitleParts = [
      formatDisplayAuthor(row.first_author),
      row.journal,
      row.year,
      partDisplay,
      row.impact_factor ? `IF ${row.impact_factor}` : "",
    ].filter(Boolean);

    const citekey = resolvePaperCitekey(row);
    const pdfCandidates = Array.from(
      new Set(
        [
          ...(Array.isArray(row.pdf_paths) ? row.pdf_paths : []),
          ...(row.pdf_path ? [row.pdf_path] : []),
        ].filter(Boolean)
      )
    );

    const renderBody = (bodyEl: HTMLElement) => {
      bodyEl.textContent = "";
      const metaRow = mkEl(bodyEl, "div", {
        cls: "pf-sidepeek-meta-strip",
        attr: { "data-pf-testid": "base-sidepeek-body" },
      });
      if (row.domain) {
        const dom = mkEl(metaRow, "span", { cls: "pf-base-domain-chip" });
        mkEl(dom, "span", { text: row.domain });
      }
      this._renderStatusBadge(metaRow, row);
      for (const pName of this._folderNamesForPaper(row).slice(0, 3)) {
        mkEl(metaRow, "span", { cls: "pf-proj-tag", text: pName });
      }

      // Stats + 1-click Copy [@citekey] / DOI
      const statsRow = mkEl(bodyEl, "div", {
        cls: "pf-sidepeek-stats pf-tnum",
      });
      const totalAnns = (row.user_ann_count || 0) + (row.agent_ann_count || 0);
      const cachedCard = this._memoryCache.get(row.zotero_key);
      const initMemCount =
        cachedCard?.facets?.length ?? row.memory_facet_count ?? 0;
      mkEl(statsRow, "span", {
        text: isZh ? `批注 ${totalAnns}` : `Annotations ${totalAnns}`,
      });
      const memCountEl = mkEl(statsRow, "span", {
        text: isZh
          ? `记忆维度 ${initMemCount}`
          : `Memory facets ${initMemCount}`,
        attr: { "data-pf-testid": "sidepeek-memory-count" },
      });

      const copyRow = mkEl(bodyEl, "div", { cls: "pf-sidepeek-copy-row" });
      const copyCkBtn = mkEl(copyRow, "button", {
        cls: "pf-btn pf-btn-secondary pf-btn-sm",
        text: `[@${citekey}]`,
        attr: {
          type: "button",
          "data-pf-testid": "sidepeek-copy-citekey",
          title: isZh ? "复制引用键" : "Copy citekey",
        },
      });
      copyCkBtn.addEventListener("click", () => {
        void this._copyToClipboard(
          `[@${citekey}]`,
          isZh ? `已复制 [@${citekey}]` : `Copied [@${citekey}]`
        );
      });

      const doiHost = mkEl(copyRow, "span");
      const mountDoiBtn = (doiVal: string) => {
        if (!doiVal || !bodyEl.contains(doiHost)) return;
        doiHost.textContent = "";
        const cleanDoi = doiVal.replace(/^https?:\/\/doi\.org\//i, "").trim();
        const doiBtn = mkEl(doiHost, "button", {
          cls: "pf-btn pf-btn-secondary pf-btn-sm",
          text: `DOI: ${cleanDoi}`,
          attr: {
            type: "button",
            "data-pf-testid": "sidepeek-copy-doi",
            title: isZh ? "复制 DOI" : "Copy DOI",
          },
        });
        doiBtn.addEventListener("click", () => {
          void this._copyToClipboard(
            cleanDoi,
            isZh ? `已复制 DOI: ${cleanDoi}` : `Copied DOI: ${cleanDoi}`
          );
        });
      };
      if (row.doi) mountDoiBtn(row.doi);

      // Multi-PDF selector when paper has >1 PDF attachment
      if (pdfCandidates.length > 1) {
        const picker = mkEl(bodyEl, "div", {
          cls: "pf-sidepeek-pdf-picker",
          attr: { "data-pf-testid": "sidepeek-pdf-selector" },
        });
        const sel = mkEl(picker, "select", {
          attr: {
            "aria-label": isZh ? "选择 PDF 附件" : "Select PDF attachment",
            "data-pf-testid": "sidepeek-pdf-select",
          },
        }) as HTMLSelectElement;
        for (const p of pdfCandidates) {
          const base = p.split(/[\\/]/).pop() || p;
          mkEl(sel, "option", { text: base, attr: { value: p } });
        }
        const openSelBtn = mkEl(picker, "button", {
          cls: "pf-btn pf-btn-secondary pf-btn-sm",
          text: isZh ? "打开所选 PDF" : "Open PDF",
          attr: {
            type: "button",
            "data-pf-testid": "sidepeek-pdf-select-open",
          },
        });
        openSelBtn.addEventListener("click", () => {
          this._sidePeek?.close();
          void this.plugin.openPaperPdf(row.zotero_key, { pdfPath: sel.value });
        });
      }

      // Abstract section (immediate from snapshot or async from vault note)
      const absBox = mkEl(bodyEl, "div", {
        cls: "pf-sidepeek-abstract",
        attr: { "data-pf-testid": "sidepeek-abstract" },
      });
      mkEl(absBox, "div", {
        cls: "pf-sidepeek-abstract-title",
        text: isZh ? "摘要" : "Abstract",
      });
      const absBody = mkEl(absBox, "div", {
        cls: "pf-sidepeek-abstract-body",
        text:
          row.abstract ||
          this._abstractCache.get(row.zotero_key) ||
          (isZh ? "暂无摘要" : "No abstract available"),
      });
      if (!row.abstract || !row.doi) {
        void this._resolveNoteAbstractAndDoi(row).then(({ abstract, doi }) => {
          if (abstract && this._sidePeekKey === row.zotero_key) {
            absBody.textContent = abstract;
          }
          if (doi && !row.doi && this._sidePeekKey === row.zotero_key) {
            mountDoiBtn(doi);
          }
        });
      }

      // Living Memory facets (fixes stale `记忆维度 0` counter on async load & honest retry on error!)
      const memHost = mkEl(bodyEl, "div", {
        cls: "pf-sidepeek-memory-host",
        attr: { "data-pf-testid": "base-sidepeek-memory" },
      });
      const client = this.plugin.getClient?.() as {
        getMemoryCard?: (k: string) => Promise<PaperMemoryCardDto | null>;
      } | null;
      if (typeof client?.getMemoryCard === "function") {
        const loadMemory = () => {
          memHost.textContent = "";
          mkEl(memHost, "div", {
            cls: "pf-base-muted",
            text: isZh ? "正在加载研究记忆…" : "Loading Living Memory…",
          });
          void client.getMemoryCard!(row.zotero_key)
            .then((card) => {
              this._memoryCache.set(row.zotero_key, card ?? null);
              const facets = Array.isArray(card?.facets) ? card.facets : [];
              const liveCount =
                typeof card?.facet_count === "number"
                  ? Math.max(card.facet_count, facets.length)
                  : facets.length;
              row.memory_facet_count = liveCount;
              if (this._sidePeekKey !== row.zotero_key) return;
              memCountEl.textContent = isZh
                ? `记忆维度 ${liveCount}`
                : `Memory facets ${liveCount}`;
              memHost.textContent = "";
              if (facets.length === 0) {
                mkEl(memHost, "div", {
                  cls: "pf-base-muted",
                  text: isZh
                    ? "暂无研究记忆，打开论文后可记录或运行 AI 精读。"
                    : "No Living Memory facets yet. Open the paper to annotate or run AI deep read.",
                });
                return;
              }
              for (const f of facets.slice(0, 4)) {
                const cardEl = mkEl(memHost, "div", {
                  cls: "pf-sidepeek-facet",
                });
                mkEl(cardEl, "div", {
                  cls: "pf-sidepeek-facet-label",
                  text: f.label || f.facet,
                });
                mkEl(cardEl, "div", {
                  cls: "pf-sidepeek-facet-text",
                  text:
                    f.content.length > 260
                      ? `${f.content.slice(0, 260)}…`
                      : f.content,
                });
              }
            })
            .catch((err: unknown) => {
              if (this._sidePeekKey !== row.zotero_key) return;
              memHost.textContent = "";
              const errWrap = mkEl(memHost, "div", {
                cls: "pf-sidepeek-memory-error",
                attr: { "data-pf-testid": "sidepeek-memory-error" },
              });
              const detail = formatHumanError(err);
              renderInlineBanner(errWrap, {
                tone: "warning",
                message: isZh
                  ? `未能加载研究记忆：${detail}`
                  : `Could not load Living Memory: ${detail}`,
                actionLabel: isZh ? "重试" : "Retry",
                onAction: loadMemory,
              });
              const retryBtn = errWrap.querySelector<HTMLButtonElement>(
                ".pf-kit-banner-action"
              );
              retryBtn?.setAttribute("data-pf-testid", "sidepeek-memory-retry");
            });
        };
        loadMemory();
      }
    };

    const renderHeaderActions = (actionsEl: HTMLElement) => {
      if (!row.has_pdf) {
        const fetchBtn = mkEl(actionsEl, "button", {
          cls: "pf-btn pf-btn-primary pf-btn-sm",
          text: isZh ? "抓取原文 PDF" : "Fetch PDF",
          attr: { type: "button", "data-pf-testid": "sidepeek-fetch-pdf-btn" },
        });
        fetchBtn.addEventListener("click", () => {
          this._sidePeek?.close();
          this._triggerFetchPdfForRow(row);
        });
      }
      if (row.has_pdf && this.plugin.openPaperSplitReading) {
        const splitBtn = mkEl(actionsEl, "button", {
          cls: "pf-btn pf-btn-primary pf-btn-sm",
          text: t("ctx_split_reading") || (isZh ? "分栏精读" : "Split Read"),
          attr: { type: "button", "data-pf-testid": "sidepeek-split-btn" },
        });
        splitBtn.addEventListener("click", () => {
          this._sidePeek?.close();
          void this.plugin.openPaperSplitReading?.(
            row.zotero_key,
            row.main_note_path
          );
        });
      }
      if (row.has_pdf) {
        const pdfBtn = mkEl(actionsEl, "button", {
          cls: "pf-btn pf-btn-secondary pf-btn-sm",
          text: t("base_open_pdf") || "PDF",
          attr: { type: "button", "data-pf-testid": "sidepeek-pdf-btn" },
        });
        pdfBtn.addEventListener("click", () => {
          this._sidePeek?.close();
          void this.plugin.openPaperPdf(row.zotero_key);
        });
      }
      if (row.main_note_path) {
        const noteBtn = mkEl(actionsEl, "button", {
          cls: "pf-btn pf-btn-secondary pf-btn-sm",
          text: t("base_open_note") || (isZh ? "笔记" : "Note"),
          attr: { type: "button", "data-pf-testid": "sidepeek-note-btn" },
        });
        noteBtn.addEventListener("click", (ev) => {
          this._sidePeek?.close();
          this._openNote(row.main_note_path, ev, row.zotero_key);
        });
      }
    };

    if (!this._sidePeek) {
      this._sidePeek = new SidePeekController(host, {
        id: "pf-base-sidepeek",
        title: row.title || row.zotero_key,
        subtitle: subtitleParts.join(" · "),
        icon: "file-text",
        width: 440,
        layerStack: this.plugin.layerStack,
        renderHeaderActions,
        renderBody,
        onClose: () => {
          this._sidePeekKey = null;
          this.containerEl?.classList.remove("is-sidepeek-open");
        },
      });
    }
    if (inPlaceUpdate && this._sidePeek?.isOpen()) {
      this._sidePeek.update({
        title: row.title || row.zotero_key,
        subtitle: subtitleParts.join(" · "),
        layerStack: this.plugin.layerStack,
        renderHeaderActions,
        renderBody,
      });
      return;
    }
    this._sidePeek.open({
      title: row.title || row.zotero_key,
      subtitle: subtitleParts.join(" · "),
      layerStack: this.plugin.layerStack,
      renderHeaderActions,
      renderBody,
    });
    host.classList.add("is-sidepeek-open");
  }

  private _refreshOpenSidePeek(): void {
    if (!this._sidePeek?.isOpen() || !this._sidePeekKey) return;
    const key = this._sidePeekKey;
    const fresh =
      this.plugin.getBaseSnapshotCache()?.rows?.[key] ??
      this._lastRawItems.find((it) => it.row.zotero_key === key)?.row;
    if (!fresh) return;
    this._openSidePeek(fresh, true);
  }

  private _getCardGridColumnCount(): number {
    const grid = this._cardsWrapEl?.querySelector<HTMLElement>(".pf-card-grid");
    if (!grid) return 1;
    try {
      const win = grid.ownerDocument?.defaultView;
      const tmpl = win?.getComputedStyle?.(grid)?.gridTemplateColumns || "";
      if (tmpl && tmpl !== "none") {
        const tracks = tmpl
          .trim()
          .split(/\s+/)
          .filter((tok) => tok && tok !== "0px");
        if (tracks.length >= 1) return tracks.length;
      }
    } catch {
      // ignore computed style errors in headless DOM
    }
    const cards = Array.from(
      grid.querySelectorAll<HTMLElement>(".pf-paper-card")
    );
    if (cards.length >= 2) {
      const r0 = cards[0].getBoundingClientRect?.();
      const r1 = cards[1].getBoundingClientRect?.();
      if (r0 && r1 && r0.height > 0 && r1.height > 0) {
        let cols = 1;
        for (let i = 1; i < cards.length; i += 1) {
          const ri = cards[i].getBoundingClientRect?.();
          if (ri && Math.abs(ri.top - r0.top) < 4) cols += 1;
          else break;
        }
        return Math.max(1, cols);
      }
    }
    const w = grid.clientWidth || this._cardsWrapEl?.clientWidth || 0;
    if (w > 0 && w <= 620) return 1;
    return 2;
  }

  private _handleTableKeyDown(e: KeyboardEvent): void {
    if (e.isComposing || e.keyCode === 229) return;
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName?.toLowerCase();
    if (
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      target?.isContentEditable
    ) {
      return;
    }
    if (
      (e.ctrlKey || e.metaKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.key.toLowerCase() === "z"
    ) {
      if (this._undoStack.length > 0) {
        e.preventDefault();
        void this._undoLastFolderAction();
        return;
      }
    }
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      this._searchInputEl?.focus();
      return;
    }
    if (e.key === "Escape") {
      if (this.plugin.layerStack?.hasOpen()) {
        this.plugin.layerStack.handleKeyDown(e);
        return;
      }
      if (this._openDockPopover) {
        e.preventDefault();
        this._closeDockPopover();
        return;
      }
      if (this._sidePeek?.isOpen()) {
        e.preventDefault();
        this._sidePeek.close();
        return;
      }
      if (this._focusedRowIdx >= 0 || this._selectedKeys.size > 0) {
        this._focusedRowIdx = -1;
        this._selectedKeys.clear();
        this._lastSelectedIdx = null;
        this._syncFocusedRowUi(false);
        this._syncSelectionUi();
      }
      return;
    }
    if (this._currentFlatItems.length === 0) return;

    if (
      e.key === "ArrowDown" ||
      (this._viewMode === "cards" && e.key === "ArrowRight") ||
      (e.key === "j" && !e.ctrlKey && !e.metaKey)
    ) {
      e.preventDefault();
      const step =
        this._viewMode === "cards" && e.key === "ArrowDown"
          ? this._getCardGridColumnCount()
          : 1;
      this._focusedRowIdx =
        this._focusedRowIdx < 0
          ? 0
          : Math.min(
              this._currentFlatItems.length - 1,
              this._focusedRowIdx + step
            );
      this._syncFocusedRowUi(true);
      this._syncSidePeekToFocusedRow();
      return;
    }
    if (
      e.key === "ArrowUp" ||
      (this._viewMode === "cards" && e.key === "ArrowLeft") ||
      (e.key === "k" && !e.ctrlKey && !e.metaKey)
    ) {
      e.preventDefault();
      const step =
        this._viewMode === "cards" && e.key === "ArrowUp"
          ? this._getCardGridColumnCount()
          : 1;
      this._focusedRowIdx =
        this._focusedRowIdx <= 0 ? 0 : Math.max(0, this._focusedRowIdx - step);
      this._syncFocusedRowUi(true);
      this._syncSidePeekToFocusedRow();
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      this._focusedRowIdx = 0;
      this._syncFocusedRowUi(true);
      this._syncSidePeekToFocusedRow();
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      this._focusedRowIdx = this._currentFlatItems.length - 1;
      this._syncFocusedRowUi(true);
      this._syncSidePeekToFocusedRow();
      return;
    }

    if (this._focusedRowIdx < 0) return;
    const item = this._currentFlatItems[this._focusedRowIdx];
    if (!item) return;
    const row = item.row;

    if (e.key === " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      this._toggleSidePeekForRow(row);
      return;
    }
    if (
      (e.key === "g" || e.key === "G") &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      e.preventDefault();
      this._selectedKeys.add(row.zotero_key);
      this._openDockPopover = "move";
      this.plugin.layerStack?.register(
        "pf-base-dock-move",
        () => {
          this._closeDockPopover();
        },
        {
          priority: LAYER_PRIORITY.popover,
          element: this._selectionSlotEl ?? this.containerEl,
        }
      );
      this._syncSelectionUi();
      return;
    }
    if (e.key === "x" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      if (this._selectedKeys.has(row.zotero_key)) {
        this._selectedKeys.delete(row.zotero_key);
      } else {
        this._selectedKeys.add(row.zotero_key);
      }
      this._lastSelectedIdx = this._focusedRowIdx;
      this._syncSelectionUi();
      return;
    }
    if (e.key === "p" && !e.ctrlKey && !e.metaKey) {
      if (row.has_pdf) {
        e.preventDefault();
        void this.plugin.openPaperPdf(row.zotero_key);
      }
      return;
    }
    if (e.key === "s" && !e.ctrlKey && !e.metaKey) {
      if (row.has_pdf && this.plugin.openPaperSplitReading) {
        e.preventDefault();
        void this.plugin.openPaperSplitReading(
          row.zotero_key,
          row.main_note_path
        );
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.altKey && row.has_pdf && this.plugin.openPaperSplitReading) {
        void this.plugin.openPaperSplitReading(
          row.zotero_key,
          row.main_note_path
        );
      } else if ((e.ctrlKey || e.metaKey) && row.has_pdf) {
        void this.plugin.openPaperPdf(row.zotero_key);
      } else if (row.main_note_path) {
        this._openNote(row.main_note_path, e, row.zotero_key);
      } else if (row.has_pdf) {
        void this.plugin.openPaperPdf(row.zotero_key);
      }
    }
  }

  private _renderBodyOnly(precollected?: {
    snapshot: BaseTableSnapshotDto | null;
    rawGroups: Array<{ groupLabel: string | null; items: RenderItem[] }>;
    rawFlatItems: RenderItem[];
    rawSearchTexts?: string[];
    filters: BaseFilterState;
  }): void {
    const root = this.containerEl;
    if (!root || !this._shellMounted) {
      this.render();
      return;
    }
    this._disconnectLoadMoreObserver();
    this._ensureCollapsedGroupsLoaded();

    const snapshot = precollected
      ? precollected.snapshot
      : this.plugin.getBaseSnapshotCache();
    if (snapshot && !this.plugin.lastBaseSnapshotError) {
      this._snapshotError = null;
    } else if (!snapshot && this.plugin.lastBaseSnapshotError) {
      this._snapshotError = formatHumanError(this.plugin.lastBaseSnapshotError);
    }
    const effectiveSnapshotError =
      this._snapshotError ||
      (this.plugin.lastBaseSnapshotError
        ? formatHumanError(this.plugin.lastBaseSnapshotError)
        : null);
    this._renderedSnapshotKeyCount = Object.keys(snapshot?.rows ?? {}).length;
    const curDataSig = this._dataRenderSig();
    let rawGroups: RenderGroup[];
    let rawFlatItems: RenderItem[];
    if (precollected) {
      rawGroups = precollected.rawGroups;
      rawFlatItems = precollected.rawFlatItems;
      this._rawSearchTexts =
        precollected.rawSearchTexts ??
        rawFlatItems.map((it) => this._getRowSearchText(it.row));
      this._rawItemByKey.clear();
      for (const it of rawFlatItems) {
        if (it.row.zotero_key) this._rawItemByKey.set(it.row.zotero_key, it);
      }
      this._lastGroupCache = {
        snapshot,
        data: this.data,
        dataSig: curDataSig,
        groups: rawGroups,
        flatItems: rawFlatItems,
        searchTexts: this._rawSearchTexts,
      };
    } else if (
      this._lastGroupCache &&
      this._lastGroupCache.snapshot === snapshot &&
      this._lastGroupCache.data === this.data &&
      this._lastGroupCache.dataSig === curDataSig
    ) {
      rawGroups = this._lastGroupCache.groups;
      rawFlatItems = this._lastGroupCache.flatItems;
      this._rawSearchTexts = this._lastGroupCache.searchTexts;
    } else {
      rawGroups = this._collectGroups(snapshot);
      rawFlatItems = rawGroups.flatMap((g) => g.items);
      this._rawSearchTexts = rawFlatItems.map((it) =>
        this._getRowSearchText(it.row)
      );
      this._rawItemByKey.clear();
      for (const it of rawFlatItems) {
        if (it.row.zotero_key) this._rawItemByKey.set(it.row.zotero_key, it);
      }
      this._lastGroupCache = {
        snapshot,
        data: this.data,
        dataSig: curDataSig,
        groups: rawGroups,
        flatItems: rawFlatItems,
        searchTexts: this._rawSearchTexts,
      };
    }
    this._lastRawItems = rawFlatItems;
    const filters = precollected ? precollected.filters : this._getFilters();
    const filterPre = this._buildFilterPrecompute(filters);
    const activeSort = this._getActiveSort();
    const groups = rawGroups
      .map((g, gIdx) => {
        const filtered = this._filterItemsFast(
          g.items,
          filters,
          filterPre,
          rawGroups.length === 1 && gIdx === 0
            ? this._rawSearchTexts
            : undefined
        );
        return {
          groupLabel: g.groupLabel,
          items: this._sortItems(filtered, activeSort),
        };
      })
      .filter((g) => g.items.length > 0);
    const flatItems =
      groups.length === 1 ? groups[0].items : groups.flatMap((g) => g.items);
    this._flatItemByKey.clear();
    for (const it of flatItems) {
      if (it.row.zotero_key) this._flatItemByKey.set(it.row.zotero_key, it);
    }
    if (this._selectedKeys.size > 0) {
      for (const k of Array.from(this._selectedKeys)) {
        if (!this._flatItemByKey.has(k)) this._selectedKeys.delete(k);
      }
    }
    this._currentFlatItems = flatItems;

    if (
      this._filterSlotEl &&
      this._searchInputEl &&
      this._filterSlotEl.contains(this._searchInputEl)
    ) {
      this._updateFilterBarMeta(rawFlatItems.length, flatItems.length, filters);
    }

    if (this._emptySlotEl) this._emptySlotEl.textContent = "";
    const renderOfflineBanner = (
      hostEl: HTMLElement,
      errText: string | null
    ) => {
      const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
      const offlineTitle =
        t("base_offline_title") !== "base_offline_title"
          ? t("base_offline_title")
          : isZh
            ? "后台服务暂不可用"
            : "Background service unavailable";
      const offlineDesc =
        t("base_offline_desc") !== "base_offline_desc"
          ? t("base_offline_desc")
          : isZh
            ? "未能加载文献工作台数据，请检查服务后重试。"
            : "Could not load library data. Check the service and retry.";
      const retryLabel =
        t("base_offline_retry") !== "base_offline_retry"
          ? t("base_offline_retry")
          : isZh
            ? "重试"
            : "Retry";
      const detail = errText
        ? `${offlineTitle}：${errText}`
        : `${offlineTitle} · ${offlineDesc}`;
      const wrap = mkEl(hostEl, "div", {
        cls: "pf-base-offline-banner",
        attr: { "data-pf-testid": "base-offline-banner" },
      });
      renderInlineBanner(wrap, {
        tone: "warning",
        message: detail,
        actionLabel: retryLabel,
        onAction: () => {
          this._snapshotError = null;
          this._loadBaseSnapshot();
          this._loadOrgTree();
          this._renderBodyOnly();
        },
      });
      const retryBtn = wrap.querySelector<HTMLButtonElement>(
        ".pf-kit-banner-action"
      );
      retryBtn?.setAttribute("data-pf-testid", "base-offline-retry");
    };

    if (flatItems.length === 0) {
      // GAP-BASE-15: Unregister any open dock popover layer before clearing selection slot!
      if (this._openDockPopover) {
        const prev = this._openDockPopover;
        this._openDockPopover = null;
        this._dockMoveSearchQuery = "";
        this.plugin.layerStack?.unregister(`pf-base-dock-${prev}`);
      }
      if (this._selectionSlotEl) this._selectionSlotEl.textContent = "";
      this._tableWrapEl?.classList.remove("has-bulk-dock");
      this._cardsWrapEl?.classList.remove("has-bulk-dock");
      this._dockBarEl = null;
      this._dockCountTextEl = null;
      this._dockMoveBtnEl = null;
      this._dockExportBtnEl = null;
      this._dockFillBtnEl = null;
      this._dockFillCancelBtnEl = null;
      this._dockDiagBtnEl = null;
      this._dockParseBtnEl = null;
      this._dockPopoverEl = null;
      if (this._tableWrapEl) this._tableWrapEl.classList.add("pf-is-hidden");
      if (this._cardsWrapEl) this._cardsWrapEl.classList.add("pf-is-hidden");
      if (this._emptySlotEl) {
        // State 1: Backend offline / snapshot load failed (NEVER disguise as empty library!)
        if (
          !this._loadingSnapshot &&
          effectiveSnapshotError &&
          rawFlatItems.length === 0
        ) {
          renderOfflineBanner(this._emptySlotEl, effectiveSnapshotError);
          return;
        }
        const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
        const tr = (key: string, fallback: string): string => {
          const val = t(key);
          return val && val !== key ? val : fallback;
        };
        const hasFilterConds = this._hasFilterBarConditions(filters);
        const isEmptyInbox = !hasFilterConds && filters.smartView === "inbox";
        const isEmptyUncategorized =
          !hasFilterConds && filters.smartView === "uncategorized";
        const isEmptyMissingPdf =
          !hasFilterConds && filters.smartView === "missing_pdf";
        const isEmptyProject = !hasFilterConds && Boolean(filters.orgFolderId);
        const isPositiveClearedSmartView =
          isEmptyInbox || isEmptyUncategorized || isEmptyMissingPdf;
        const isFilteredEmpty =
          hasFilterConds ||
          (this._hasActiveFilters(filters) &&
            !isPositiveClearedSmartView &&
            !isEmptyProject);
        const emptyKind = this._loadingSnapshot
          ? "loading"
          : isFilteredEmpty
            ? "filtered"
            : isEmptyProject
              ? "empty-project"
              : isEmptyInbox
                ? "empty-inbox"
                : isEmptyUncategorized
                  ? "empty-uncategorized"
                  : isEmptyMissingPdf
                    ? "empty-missing-pdf"
                    : "empty-library";
        const empty = mkEl(this._emptySlotEl, "div", {
          cls: `pf-base-empty${isPositiveClearedSmartView ? " is-positive" : ""}`,
          attr: {
            "data-pf-empty-kind": emptyKind,
          },
        });
        const emptyMsg = this._loadingSnapshot
          ? t("pdf_loading")
          : isFilteredEmpty
            ? t("base_empty_filtered")
            : isEmptyInbox
              ? tr(
                  "base_empty_inbox_done",
                  isZh ? "收件箱已清空，暂无待分拣文献" : "Inbox is all clear"
                )
              : isEmptyUncategorized
                ? tr(
                    "base_empty_uncategorized_done",
                    isZh
                      ? "所有文献均已归入项目"
                      : "All papers are organized into projects"
                  )
                : isEmptyMissingPdf
                  ? tr(
                      "base_empty_missing_pdf_done",
                      isZh
                        ? "所有文献均已有 PDF"
                        : "All papers have PDFs attached"
                    )
                  : isEmptyProject
                    ? isZh
                      ? "当前项目文件夹暂无文献"
                      : "No papers in this project folder yet"
                    : t("base_empty_hint");
        mkEl(empty, "span", { text: emptyMsg });
        if (!this._loadingSnapshot && isEmptyProject) {
          const fetchProjBtn = mkEl(empty, "button", {
            cls: "pf-btn",
            text: isZh ? "+ 抓取文献到此项目" : "+ Fetch Paper into Project",
            attr: {
              type: "button",
              "data-pf-testid": "base-empty-fetch-into-project",
            },
          });
          fetchProjBtn.addEventListener("click", () => {
            const ws = (this.app ?? this.plugin.app)?.workspace as unknown as {
              trigger?: (name: string, payload?: unknown) => void;
            };
            ws?.trigger?.("paperforge:open-orb-tool", {
              tool: "fetch",
              orgFolderId: filters.orgFolderId,
            });
          });
        } else if (!this._loadingSnapshot && isPositiveClearedSmartView) {
          // State 4: Positive cleared smart-view zero-state with actionable CTAs
          const viewAllBtn = mkEl(empty, "button", {
            cls: "pf-btn",
            text: isZh ? "查看全部文献" : "View All Papers",
            attr: {
              type: "button",
              "data-pf-testid": "base-empty-view-all",
            },
          });
          viewAllBtn.addEventListener("click", () => {
            this._updateFilters({
              smartView: "all",
              orgFolderId: "",
              collection: "",
            });
          });
          if (isEmptyInbox) {
            const fetchBtn = mkEl(empty, "button", {
              cls: "pf-btn pf-btn-secondary",
              text: isZh ? "+ 抓取新文献" : "+ Fetch New Paper",
              attr: {
                type: "button",
                "data-pf-testid": "base-empty-fetch-new",
              },
            });
            fetchBtn.addEventListener("click", () => {
              const ws = (this.app ?? this.plugin.app)
                ?.workspace as unknown as {
                trigger?: (name: string, payload?: unknown) => void;
              };
              ws?.trigger?.("paperforge:open-orb-tool", {
                tool: "fetch",
                orgFolderId: null,
              });
            });
          }
        } else if (!this._loadingSnapshot && isFilteredEmpty) {
          // State 3: Filtered zero matches — clear filter conditions (keep active project folder when filter-bar conditions caused 0 hits)
          const resetBtn = mkEl(empty, "button", {
            cls: "pf-btn",
            text: t("base_empty_reset_filters"),
            attr: {
              type: "button",
              "data-pf-testid": "base-reset-filters-empty",
            },
          });
          resetBtn.addEventListener("click", () => {
            this._kitFilterState.query = "";
            this._kitFilterState.clearFilters();
            this.plugin.layerStack?.unregister("pf-base-filterbar-picker");
            if (hasFilterConds && filters.orgFolderId) {
              this._updateFilters({
                query: "",
                domain: "",
                status: "all",
                minIf: 0,
                year: "",
                quartile: "",
                casZone: "",
                hasPdfOnly: false,
                hasAnnotations: false,
              });
            } else {
              this._updateFilters({
                query: "",
                domain: "",
                collection: "",
                status: "all",
                minIf: 0,
                year: "",
                quartile: "",
                casZone: "",
                hasPdfOnly: false,
                hasAnnotations: false,
                orgFolderId: "",
                smartView: "all",
              });
            }
          });
        } else if (!this._loadingSnapshot) {
          // State 2: Library is truly empty — guide user to sync Zotero
          const syncEmptyBtn = mkEl(empty, "button", {
            cls: "pf-btn",
            text: t("base_sync_library"),
            attr: { type: "button", "data-pf-testid": "base-sync-library" },
          });
          syncEmptyBtn.addEventListener("click", () => {
            this.plugin.triggerManualSync();
          });
        }
      }
      return;
    }

    // If backend failed while stale vault rows are still visible, surface degraded inline retry banner above the list
    if (effectiveSnapshotError && this._emptySlotEl) {
      renderOfflineBanner(this._emptySlotEl, effectiveSnapshotError);
    }

    if (this._selectionSlotEl) {
      this._renderSelectionBar(this._selectionSlotEl, flatItems);
    }

    if (this._viewMode === "cards") {
      if (this._tableWrapEl) this._tableWrapEl.classList.add("pf-is-hidden");
      if (this._cardsWrapEl) {
        const resetCardsScroll = this._pendingScrollReset;
        this._pendingScrollReset = false;
        const savedCardsTop = resetCardsScroll
          ? 0
          : this._cardsWrapEl.scrollTop;
        this._cardsWrapEl.classList.remove("pf-is-hidden");
        this._renderCards(flatItems, true);
        if (resetCardsScroll) {
          this._cardsWrapEl.scrollTop = 0;
        } else if (savedCardsTop > 0) {
          this._cardsWrapEl.scrollTop = savedCardsTop;
        }
      }
      return;
    }

    if (this._cardsWrapEl) this._cardsWrapEl.classList.add("pf-is-hidden");
    if (this._tableWrapEl) this._tableWrapEl.classList.remove("pf-is-hidden");

    const showCheckboxes = this.config?.get?.("show_checkboxes") !== false;
    const columns = this._resolveColumns(rawFlatItems);
    this._currentColumns = columns;
    const colWidths = computeColumnWidths(columns);
    const savedSizes = this._readSavedColumnSizes();

    const isNarrowForHeader = this._isNarrowMainPane();
    const headerSig = [
      showCheckboxes ? "1" : "0",
      isNarrowForHeader ? "n" : "w",
      activeSort ? `${activeSort.key}:${activeSort.dir}` : "",
      columns.map((c) => `${c.id}:${c.label}`).join("|"),
      Object.entries(savedSizes)
        .map(([k, v]) => `${k}=${v}`)
        .join(","),
    ].join("::");

    if (this._colgroupEl && this._theadEl) {
      if (
        headerSig === this._lastHeaderSig &&
        this._theadEl.childNodes.length > 0
      ) {
        if (this._selectAllCbEl) {
          this._selectAllCbEl.checked =
            flatItems.length > 0 &&
            this._selectedKeys.size === flatItems.length;
          this._selectAllCbEl.indeterminate =
            this._selectedKeys.size > 0 &&
            this._selectedKeys.size < flatItems.length;
        }
      } else {
        this._lastHeaderSig = headerSig;
        const doc = this._theadEl.ownerDocument || document;
        const focusedHeaderCol = (doc.activeElement as HTMLElement | null)
          ?.closest?.("th[data-pf-col]")
          ?.getAttribute("data-pf-col");
        this._colgroupEl.textContent = "";
        this._theadEl.textContent = "";
        const allColEls: HTMLElement[] = [];
        const allThEls: HTMLElement[] = [];
        let allExplicitPx = true;
        let explicitPxSum = 0;

        if (showCheckboxes) {
          const checkCol = mkEl(this._colgroupEl, "col", {
            cls: "pf-base-colgroup-check",
          });
          checkCol.classList.add("pf-col-checkbox");
          allColEls.push(checkCol);
          explicitPxSum += 34;
        }
        const colEls: HTMLElement[] = [];
        columns.forEach((col, i) => {
          const colEl = mkEl(this._colgroupEl!, "col", {
            cls: `pf-base-colgroup-${col.key.replace(/[^a-z0-9_-]/gi, "-")}`,
          });
          const savedW = savedSizes[String(col.id)] ?? savedSizes[col.key];
          const minW = MIN_COL_WIDTHS[col.key] ?? 0;
          const clampedSavedW =
            savedW && Number.isFinite(savedW) ? Math.max(savedW, minW) : 0;
          const wStr = clampedSavedW > 0 ? `${clampedSavedW}px` : colWidths[i];
          colEl.style.width = wStr;
          if (wStr.endsWith("px")) {
            explicitPxSum += Math.round(parseFloat(wStr) || 0);
          } else {
            allExplicitPx = false;
          }
          colEls.push(colEl);
          allColEls.push(colEl);
        });
        if (this._tableEl) {
          if (allExplicitPx && explicitPxSum > 0) {
            this._lastExplicitTablePx = explicitPxSum;
            if (isNarrowForHeader) {
              this._tableEl.style.removeProperty("width");
            } else {
              this._tableEl.style.width = `${explicitPxSum}px`;
            }
            this._tableEl.style.setProperty(
              "--pf-base-table-min-w",
              `${explicitPxSum}px`
            );
          } else {
            this._lastExplicitTablePx = null;
            this._tableEl.style.removeProperty("width");
            const minTablePx = computeTableMinWidthPx(
              columns,
              savedSizes,
              showCheckboxes
            );
            this._tableEl.style.setProperty(
              "--pf-base-table-min-w",
              `${minTablePx}px`
            );
          }
        }

        const headRow = mkEl(this._theadEl, "tr");
        this._selectAllCbEl = null;
        if (showCheckboxes) {
          const checkTh = mkEl(headRow, "th", {
            cls: "pf-base-col-check pf-col-sticky",
          });
          allThEls.push(checkTh);
          const selectAllCb = mkEl(checkTh, "input", {
            attr: {
              type: "checkbox",
              "aria-label": t("base_select_all_aria"),
              "data-pf-testid": "base-select-all",
            },
          }) as HTMLInputElement;
          this._selectAllCbEl = selectAllCb;
          selectAllCb.checked =
            flatItems.length > 0 &&
            this._selectedKeys.size === flatItems.length;
          selectAllCb.indeterminate =
            this._selectedKeys.size > 0 &&
            this._selectedKeys.size < flatItems.length;
          selectAllCb.addEventListener("change", () => {
            if (selectAllCb.checked) {
              for (const it of this._currentFlatItems)
                this._selectedKeys.add(it.row.zotero_key);
            } else {
              this._selectedKeys.clear();
            }
            this._lastSelectedIdx = null;
            this._syncSelectionUi();
          });
        }

        const dataThEls: HTMLElement[] = [];
        columns.forEach((col) => {
          const isSorted = activeSort?.key === col.key;
          const th = mkEl(headRow, "th", {
            cls: [
              `pf-base-th-${col.key.replace(/[^a-z0-9_-]/gi, "-")}`,
              col.key === "title" || col.key === "file.name"
                ? "pf-col-sticky"
                : "",
              col.numeric ? "is-num" : "",
              "is-sortable",
              isSorted ? "is-sorted" : "",
            ]
              .filter(Boolean)
              .join(" "),
            attr: {
              tabindex: "0",
              role: "columnheader",
              "data-pf-col": col.key,
              "aria-sort": isSorted
                ? activeSort!.dir === "DESC"
                  ? "descending"
                  : "ascending"
                : "none",
            },
          });
          const inner = mkEl(th, "span", { cls: "pf-base-th-inner" });
          mkEl(inner, "span", { cls: "pf-base-th-label", text: col.label });
          if (isSorted) {
            mkEl(inner, "span", {
              cls: "pf-base-sort-ind",
              text: activeSort!.dir === "DESC" ? "↓" : "↑",
            });
          }
          th.addEventListener("click", () => {
            this._toggleColumnSort(col);
          });
          th.addEventListener("keydown", (e: KeyboardEvent) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              this._toggleColumnSort(col);
            }
          });
          dataThEls.push(th);
          allThEls.push(th);
        });

        columns.forEach((col, idx) => {
          const th = dataThEls[idx];
          const resizer = mkEl(th, "span", {
            cls: "pf-base-col-resizer",
            attr: { "aria-hidden": "true" },
          });
          this._bindColumnResize(
            resizer,
            th,
            colEls[idx],
            col,
            allColEls,
            allThEls,
            columns
          );
        });

        if (focusedHeaderCol) {
          const restoredTh = dataThEls.find(
            (thEl) => thEl.getAttribute("data-pf-col") === focusedHeaderCol
          );
          if (restoredTh) {
            try {
              restoredTh.focus({ preventScroll: true });
            } catch {
              restoredTh.focus();
            }
          }
        }
      }
    }

    const slots: RenderSlot[] = [];
    let flatIdx = 0;
    for (const grp of groups) {
      if (grp.groupLabel !== null) {
        slots.push({
          kind: "group",
          label: grp.groupLabel,
          count: grp.items.length,
        });
      }
      const isCollapsed =
        grp.groupLabel !== null && this._collapsedGroups.has(grp.groupLabel);
      for (const item of grp.items) {
        if (!isCollapsed) {
          slots.push({ kind: "row", item, flatIndex: flatIdx });
        }
        flatIdx += 1;
      }
    }

    const resetScroll = this._pendingScrollReset;
    this._pendingScrollReset = false;
    const restoredScrollTop =
      !resetScroll &&
      this._pendingSavedScrollTop !== null &&
      flatItems.length > 0
        ? this._pendingSavedScrollTop
        : null;
    if (restoredScrollTop !== null) {
      this._pendingSavedScrollTop = null;
    }
    const savedTableTop = resetScroll
      ? 0
      : (restoredScrollTop ?? this._tableWrapEl?.scrollTop ?? 0);
    const savedTableLeft = resetScroll
      ? 0
      : (this._tableWrapEl?.scrollLeft ?? 0);

    this._currentSlots = slots;
    this._renderedSlotCount = 0;
    this._renderedPaperCount = 0;
    const isNarrowPane = this._isNarrowMainPane();
    this._lastNarrowMode = isNarrowPane;
    // GAP-BASE-14: At <=540px narrow mode rows wrap to variable heights; disable fixed-row-height
    // virtualization and use clean chunked rendering so rows never clip or misalign.
    const useVirtual = !isNarrowPane && slots.length > 500;
    this._virtualActive = useVirtual;
    this._virtualRange = { start: -1, end: -1 };
    if (this._tbodyEl) {
      if (useVirtual) {
        this._renderVirtualWindow(true, savedTableTop);
      } else {
        this._tbodyEl.textContent = "";
        this._resetRenderedRowMaps();
        this._appendNextChunk(INITIAL_CHUNK_SIZE);
      }
    }
    if (this._tableWrapEl) {
      if (resetScroll) {
        this._tableWrapEl.scrollTop = 0;
        this._tableWrapEl.scrollLeft = 0;
      } else {
        if (
          savedTableTop > 0 &&
          this._tableWrapEl.scrollTop !== savedTableTop
        ) {
          this._tableWrapEl.scrollTop = savedTableTop;
        }
        if (
          savedTableLeft > 0 &&
          this._tableWrapEl.scrollLeft !== savedTableLeft
        ) {
          this._tableWrapEl.scrollLeft = savedTableLeft;
        }
      }
    }
    if (this._tfootEl) {
      this._renderSummaryFooter(
        this._tfootEl,
        columns,
        flatItems,
        showCheckboxes
      );
    }
  }

  render(): void {
    const root = this.containerEl;
    if (!root) return;
    this._ensureShell();
    const density = String(
      this.config?.get?.("row_density") ??
        (this.config?.get?.("compact_rows") === true
          ? "compact"
          : "comfortable")
    );
    root.classList.toggle("is-compact", density === "compact");
    root.classList.toggle("is-spacious", density === "spacious");

    const snapshot = this.plugin.getBaseSnapshotCache();
    if (!snapshot && this.plugin.lastBaseSnapshotError) {
      this._snapshotError = formatHumanError(this.plugin.lastBaseSnapshotError);
    } else if (snapshot && !this.plugin.lastBaseSnapshotError) {
      this._snapshotError = null;
    }
    const rawGroups = this._collectGroups(snapshot);
    const rawFlatItems = rawGroups.flatMap((g) => g.items);
    this._lastRawItems = rawFlatItems;
    const filters = this._getFilters();
    const filterPre = this._buildFilterPrecompute(filters);
    const searchTexts = rawFlatItems.map((it) =>
      this._getRowSearchText(it.row)
    );
    const matchedCount = this._filterItemsFast(
      rawFlatItems,
      filters,
      filterPre,
      searchTexts
    ).length;

    this._renderActivityStrip(rawFlatItems);
    this._renderSidebar(rawFlatItems, filters);

    if (this._filterSlotEl) {
      const showFilterBar = this.config?.get?.("show_filter_bar") !== false;
      if (
        showFilterBar &&
        (rawFlatItems.length > 0 || this._hasActiveFilters(filters))
      ) {
        this._filterSlotEl.classList.remove("pf-is-hidden");
        this._renderFilterBar(
          this._filterSlotEl,
          rawFlatItems,
          matchedCount,
          filters
        );
      } else {
        this._filterSlotEl.classList.add("pf-is-hidden");
      }
    }

    if (this._missingPdfSlotEl) {
      this._missingPdfSlotEl.textContent = "";
      if (
        snapshot &&
        Object.keys(snapshot.rows || {}).length > 0 &&
        !this._missingPdfHintDismissed &&
        rawFlatItems.length >= 3
      ) {
        // Deduplicate by zotero_key so banner count matches left sidebar & Dashboard radar 100%.
        const seenKeys = new Set<string>();
        const uniqueAllRows: BasePaperRowDto[] = [];
        for (const it of rawFlatItems) {
          const k = it.row.zotero_key || it.row.main_note_path || "";
          if (k && seenKeys.has(k)) continue;
          if (k) seenKeys.add(k);
          uniqueAllRows.push(it.row);
        }
        const missingPdfRows = uniqueAllRows.filter((r) =>
          this._isRowMissingPdf(r)
        );
        const missingPdfCount = missingPdfRows.length;
        const uniqueTotalCount = uniqueAllRows.length;
        if (
          missingPdfCount > 0 &&
          (filters.smartView === "missing_pdf" ||
            missingPdfCount / Math.max(1, uniqueTotalCount) >= 0.5)
        ) {
          const isZh = getActiveLang(this.app ?? this.plugin.app) === "zh";
          const hintBar = mkEl(this._missingPdfSlotEl, "div", {
            cls: "pf-base-missing-pdf-hint",
            attr: { "data-pf-testid": "base-missing-pdf-hint" },
          });
          mkEl(hintBar, "span", {
            text: t("base_missing_pdf_banner")
              .replace("{missing}", String(missingPdfCount))
              .replace("{total}", String(uniqueTotalCount)),
          });
          const fillAllBtn = mkEl(hintBar, "button", {
            cls: "pf-btn pf-btn-sm",
            text: isZh
              ? `补抓缺失 PDF (${missingPdfCount})`
              : `Fill Missing PDFs (${missingPdfCount})`,
            attr: {
              type: "button",
              "data-pf-testid": "base-missing-pdf-fill-all",
            },
          });
          fillAllBtn.addEventListener("click", () => {
            void this._fillMissingPdfs(missingPdfRows);
          });
          const closeHintBtn = mkEl(hintBar, "button", {
            cls: "pf-btn pf-btn-ghost",
            text: t("base_missing_pdf_dismiss"),
            attr: {
              type: "button",
              "data-pf-testid": "base-missing-pdf-dismiss",
            },
          });
          closeHintBtn.addEventListener("click", () => {
            this._missingPdfHintDismissed = true;
            this.render();
          });
        }
      }
    }

    this._renderBodyOnly({
      snapshot,
      rawGroups,
      rawFlatItems,
      rawSearchTexts: searchTexts,
      filters,
    });
    this._lastHandledDataRef = this.data;
    this._lastHandledDataSig = this._dataRenderSig();
  }
}
