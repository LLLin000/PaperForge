/**
 * Declarative keyboard scope table for PaperForgePdfView, inspired by darkline's keymap.rs.
 *
 * Single source of truth: both the active keydown dispatcher and toolbar button
 * tooltips / aria-labels read directly from `PDF_KEYMAP_ENTRIES`, eliminating
 * shortcut drift between UI hints and actual behavior.
 */

import { getActiveLang } from "../i18n";

export type PdfKeyScope = "global" | "search" | "selection" | "document";

export type PdfKeyActionId =
  | "find"
  | "clear_search"
  | "escape"
  | "jump_back"
  | "jump_forward"
  | "selection_color_digit"
  | "selection_highlight"
  | "selection_underline"
  | "selection_note"
  | "selection_copy"
  | "cycle_theme"
  | "undo"
  | "zoom_in"
  | "zoom_out"
  | "zoom_reset"
  | "fit_width"
  | "column_zoom"
  | "toggle_sidebar"
  | "scroll_down"
  | "scroll_up"
  | "first_page"
  | "last_page"
  | "next_page"
  | "prev_page";

export interface PdfKeyCombo {
  /** Lowercase `ev.key` value (or special key name like `Escape`, `ArrowLeft`). */
  key: string;
  mod?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export interface PdfKeymapEntry {
  id: PdfKeyActionId;
  scope: PdfKeyScope;
  keys: PdfKeyCombo[];
  /** Human-readable shortcut hint displayed in tooltips. */
  hint: string;
  labelEn: string;
  labelZh: string;
}

export interface PdfKeymapContext {
  inInput: boolean;
  inSearchInput: boolean;
  hasSearchValue: boolean;
  hasSelection: boolean;
  hasNativeWindowSelection?: boolean;
  currentPage: number;
  totalPages: number;
  surfaceMode?: "pdf" | "reconstruct";
}

export interface PdfKeyResolution {
  action: PdfKeyActionId;
  digitIndex?: number;
}

export const PDF_KEYMAP_ENTRIES: readonly PdfKeymapEntry[] = [
  {
    id: "find",
    scope: "global",
    keys: [{ key: "f", mod: true }],
    hint: "Ctrl/⌘+F",
    labelEn: "Search PDF",
    labelZh: "搜索 PDF",
  },
  {
    id: "clear_search",
    scope: "search",
    keys: [{ key: "escape" }],
    hint: "Esc",
    labelEn: "Clear search",
    labelZh: "清除搜索",
  },
  {
    id: "escape",
    scope: "global",
    keys: [{ key: "escape" }],
    hint: "Esc",
    labelEn: "Close popups / select tool",
    labelZh: "关闭浮层 / 返回选择",
  },
  {
    id: "jump_back",
    scope: "document",
    keys: [{ key: "arrowleft", alt: true }],
    hint: "Alt+←",
    labelEn: "Jump back",
    labelZh: "后退跳转",
  },
  {
    id: "jump_forward",
    scope: "document",
    keys: [{ key: "arrowright", alt: true }],
    hint: "Alt+→",
    labelEn: "Jump forward",
    labelZh: "前进跳转",
  },
  {
    id: "selection_color_digit",
    scope: "selection",
    keys: [
      { key: "1" },
      { key: "2" },
      { key: "3" },
      { key: "4" },
      { key: "5" },
    ],
    hint: "1–5",
    labelEn: "Highlight with color",
    labelZh: "按颜色高亮",
  },
  {
    id: "selection_highlight",
    scope: "selection",
    keys: [{ key: "h", shift: false }],
    hint: "H",
    labelEn: "Highlight selection",
    labelZh: "高亮选中文本",
  },
  {
    id: "selection_underline",
    scope: "selection",
    keys: [{ key: "u", shift: false }],
    hint: "U",
    labelEn: "Underline selection",
    labelZh: "下划线选中文本",
  },
  {
    id: "selection_note",
    scope: "selection",
    keys: [{ key: "n", shift: false }],
    hint: "N",
    labelEn: "Add note to selection",
    labelZh: "为选中文本添加批注",
  },
  {
    id: "selection_copy",
    scope: "selection",
    keys: [{ key: "c", mod: true }],
    hint: "Ctrl/⌘+C",
    labelEn: "Copy selection",
    labelZh: "复制选中文本",
  },
  {
    id: "cycle_theme",
    scope: "document",
    keys: [{ key: "d", shift: false }],
    hint: "D",
    labelEn: "Cycle reading theme",
    labelZh: "切换阅读主题",
  },
  {
    id: "undo",
    scope: "document",
    keys: [{ key: "z", mod: true, shift: false }],
    hint: "Ctrl/⌘+Z",
    labelEn: "Undo last annotation",
    labelZh: "撤销上一步批注",
  },
  {
    id: "zoom_in",
    scope: "document",
    keys: [
      { key: "=", mod: true },
      { key: "+", mod: true },
    ],
    hint: "Ctrl/⌘++",
    labelEn: "Zoom in",
    labelZh: "放大",
  },
  {
    id: "zoom_out",
    scope: "document",
    keys: [{ key: "-", mod: true }],
    hint: "Ctrl/⌘+−",
    labelEn: "Zoom out",
    labelZh: "缩小",
  },
  {
    id: "zoom_reset",
    scope: "document",
    keys: [{ key: "0", mod: true }],
    hint: "Ctrl/⌘+0",
    labelEn: "Reset zoom to 100%",
    labelZh: "重置为 100%",
  },
  {
    id: "fit_width",
    scope: "document",
    keys: [{ key: "w", shift: false }],
    hint: "W",
    labelEn: "Fit page width",
    labelZh: "适合页宽",
  },
  {
    id: "column_zoom",
    scope: "document",
    keys: [{ key: "z", shift: false }],
    hint: "Z",
    labelEn: "Smart column focus",
    labelZh: "智能适栏聚焦",
  },
  {
    id: "toggle_sidebar",
    scope: "document",
    keys: [{ key: "t", shift: false }],
    hint: "T",
    labelEn: "Toggle sidebar",
    labelZh: "显示/隐藏侧栏",
  },
  {
    id: "scroll_down",
    scope: "document",
    keys: [{ key: "j", shift: false }],
    hint: "J",
    labelEn: "Smooth scroll down",
    labelZh: "向下平滑滚动",
  },
  {
    id: "scroll_up",
    scope: "document",
    keys: [{ key: "k", shift: false }],
    hint: "K",
    labelEn: "Smooth scroll up",
    labelZh: "向上平滑滚动",
  },
  {
    id: "first_page",
    scope: "document",
    keys: [{ key: "g", shift: false }],
    hint: "g",
    labelEn: "First page",
    labelZh: "跳转到首页",
  },
  {
    id: "last_page",
    scope: "document",
    keys: [{ key: "g", shift: true }],
    hint: "G",
    labelEn: "Last page",
    labelZh: "跳转到末页",
  },
  {
    id: "next_page",
    scope: "document",
    keys: [{ key: "arrowright" }, { key: "pagedown" }],
    hint: "→",
    labelEn: "Next page",
    labelZh: "下一页",
  },
  {
    id: "prev_page",
    scope: "document",
    keys: [{ key: "arrowleft" }, { key: "pageup" }],
    hint: "←",
    labelEn: "Previous page",
    labelZh: "上一页",
  },
] as const;

const ENTRY_BY_ID = new Map<PdfKeyActionId, PdfKeymapEntry>(
  PDF_KEYMAP_ENTRIES.map((e) => [e.id, e])
);

export function getPdfKeymapEntry(id: PdfKeyActionId): PdfKeymapEntry {
  return ENTRY_BY_ID.get(id)!;
}

/** Format a toolbar tooltip / accessible label directly from the keymap table. */
export function formatPdfKeyHint(id: PdfKeyActionId): string {
  return ENTRY_BY_ID.get(id)?.hint ?? "";
}

export function formatPdfShortcutLabel(
  id: PdfKeyActionId,
  baseLabel?: string,
  lang?: "zh" | "en"
): string {
  const entry = ENTRY_BY_ID.get(id);
  if (!entry) return baseLabel || "";
  let isZh = false;
  if (lang) {
    isZh = lang === "zh";
  } else {
    try {
      isZh = getActiveLang() === "zh";
    } catch {
      isZh = false;
    }
  }
  const label = baseLabel || (isZh ? entry.labelZh : entry.labelEn);
  return entry.hint ? `${label} (${entry.hint})` : label;
}

function comboMatches(
  combo: PdfKeyCombo,
  ev: {
    key: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
  }
): boolean {
  const evKey = (ev.key || "").toLowerCase();
  if (evKey !== combo.key) return false;
  const hasMod = Boolean(ev.ctrlKey || ev.metaKey);
  const wantMod = Boolean(combo.mod);
  if (hasMod !== wantMod) return false;
  const hasAlt = Boolean(ev.altKey);
  const wantAlt = Boolean(combo.alt);
  if (hasAlt !== wantAlt) return false;
  if (combo.shift !== undefined && Boolean(ev.shiftKey) !== combo.shift) {
    return false;
  }
  return true;
}

const RECONSTRUCT_ALLOWED_ACTIONS = new Set<PdfKeyActionId>([
  "escape",
  "cycle_theme",
  "undo",
  "toggle_sidebar",
]);

/**
 * Resolve a keyboard event against the declarative scope stack:
 *   IME guard -> global (find) -> search (clear on Esc) -> global (escape) ->
 *   [blocked while typing in inputs] -> selection -> document.
 *
 * When `ctx.surfaceMode === "reconstruct"`, shortcuts that drive hidden PDF
 * canvas/search controls (such as Ctrl+F, j/k, page jumps, PDF zoom) are
 * suppressed so they never act on hidden PDF DOM or steal reconstruct keys.
 */
export function resolvePdfKeyAction(
  ev: {
    key: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  },
  ctx: PdfKeymapContext
): PdfKeyResolution | null {
  // W1-03: Never hijack IME composition events (CJK Enter / candidate keys)
  if (ev.isComposing || ev.keyCode === 229) return null;

  const isReconstruct = ctx.surfaceMode === "reconstruct";

  // Allow Ctrl/Cmd+F only in PDF surface mode (do not focus hidden PDF search in reconstruct)
  if (!isReconstruct) {
    const findEntry = ENTRY_BY_ID.get("find")!;
    if (findEntry.keys.some((k) => comboMatches(k, ev))) {
      return { action: "find" };
    }
  }

  // Escape handles search-clear first, then transient popup dismissal
  if ((ev.key || "").toLowerCase() === "escape") {
    if (!isReconstruct && ctx.inSearchInput && ctx.hasSearchValue) {
      return { action: "clear_search" };
    }
    return { action: "escape" };
  }

  // Do not hijack shortcuts while typing in inputs/textareas/contentEditable
  if (ctx.inInput) return null;

  // Higher-priority selection scope when an annotation selection is active
  if (!isReconstruct && ctx.hasSelection) {
    for (const entry of PDF_KEYMAP_ENTRIES) {
      if (entry.scope !== "selection") continue;
      if (!entry.keys.some((k) => comboMatches(k, ev))) continue;
      if (entry.id === "selection_copy" && ctx.hasNativeWindowSelection) {
        return null;
      }
      if (entry.id === "selection_color_digit") {
        const digitIndex = ["1", "2", "3", "4", "5"].indexOf(ev.key);
        return { action: entry.id, digitIndex };
      }
      return { action: entry.id };
    }
  }

  // Document scope (navigation, jump history, theme, zoom, undo)
  for (const entry of PDF_KEYMAP_ENTRIES) {
    if (entry.scope !== "document") continue;
    if (isReconstruct && !RECONSTRUCT_ALLOWED_ACTIONS.has(entry.id)) continue;
    if (!entry.keys.some((k) => comboMatches(k, ev))) continue;
    if (entry.id === "next_page" && ctx.currentPage >= ctx.totalPages) {
      return null;
    }
    if (entry.id === "prev_page" && ctx.currentPage <= 1) {
      return null;
    }
    return { action: entry.id };
  }

  return null;
}

/**
 * Pure margin-rail vertical layout engine using real measured card heights
 * plus optional active-note vertical pinning (no hardcoded height guesses).
 */
export interface MarginCardInput {
  id: string;
  targetTopPx: number;
  measuredHeightPx: number;
  isActive?: boolean;
}

export interface MarginCardPlacement {
  id: string;
  topPx: number;
}

export function layoutMarginRailCards(
  items: MarginCardInput[],
  opts?: { minTopPx?: number; gapPx?: number }
): MarginCardPlacement[] {
  if (items.length === 0) return [];
  const minTopPx = opts?.minTopPx ?? 8;
  const gapPx = opts?.gapPx ?? 8;

  const sorted = items
    .map((item, idx) => ({
      ...item,
      idx,
      safeTarget: Math.max(minTopPx, Math.round(item.targetTopPx)),
      safeHeight: Math.max(24, Math.round(item.measuredHeightPx)),
    }))
    .sort((a, b) => a.safeTarget - b.safeTarget || a.idx - b.idx);

  const tops = new Array<number>(sorted.length);
  const activeIdx = sorted.findIndex((c) => c.isActive);

  if (activeIdx >= 0) {
    // Pin active card cleanly to its true vertical anchor
    tops[activeIdx] = sorted[activeIdx].safeTarget;

    // Push cards above the active card upward so they never overlap it
    let upperBottomLimit = tops[activeIdx] - gapPx;
    for (let i = activeIdx - 1; i >= 0; i--) {
      const idealTop = sorted[i].safeTarget;
      const maxTop = upperBottomLimit - sorted[i].safeHeight;
      tops[i] = Math.min(idealTop, maxTop);
      upperBottomLimit = tops[i] - gapPx;
    }

    // If upward push ran above minTopPx, clamp from top downward and shift active only if needed
    if (tops[0] < minTopPx) {
      let cursor = minTopPx;
      for (let i = 0; i <= activeIdx; i++) {
        tops[i] = Math.max(cursor, sorted[i].safeTarget);
        if (i < activeIdx) {
          cursor = tops[i] + sorted[i].safeHeight + gapPx;
        }
      }
      // Make sure active card stays below the last pushed predecessor
      if (activeIdx > 0) {
        const minActiveTop =
          tops[activeIdx - 1] + sorted[activeIdx - 1].safeHeight + gapPx;
        tops[activeIdx] = Math.max(tops[activeIdx], minActiveTop);
      }
    }

    // Stack cards below the active card downward
    let lowerMinTop = tops[activeIdx] + sorted[activeIdx].safeHeight + gapPx;
    for (let i = activeIdx + 1; i < sorted.length; i++) {
      tops[i] = Math.max(lowerMinTop, sorted[i].safeTarget);
      lowerMinTop = tops[i] + sorted[i].safeHeight + gapPx;
    }
  } else {
    let nextMinTop = minTopPx;
    for (let i = 0; i < sorted.length; i++) {
      tops[i] = Math.max(nextMinTop, sorted[i].safeTarget);
      nextMinTop = tops[i] + sorted[i].safeHeight + gapPx;
    }
  }

  return sorted.map((item, i) => ({
    id: item.id,
    topPx: Math.round(tops[i]),
  }));
}
