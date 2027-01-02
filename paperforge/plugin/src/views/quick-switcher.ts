import * as obsidian from "obsidian";
import { getActiveLang, t } from "../i18n";
import type {
  BasePaperRowDto,
  BaseTableSnapshotDto,
} from "../client/paperforge-client";
import type { CommandRegistry, CommandSpec } from "../uikit/commands";
import { renderKeycap } from "../uikit/primitives";
import { setPfIcon } from "./icons";
import {
  formatCanonicalIndexStatusLabel,
  openVaultFileSafely,
} from "./paper-interactions";

const CJK_TOKEN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/**
 * Map paper index/OCR/deep-read state to refined localized semantic badges
 * using the canonical 6-state vocabulary (never exposing raw uppercase machine
 * tokens like DONE / PENDING / NOPDF, and never hiding `no_pdf`).
 */
export function formatQuickSwitcherStatusBadge(
  row: BasePaperRowDto,
  isZh: boolean,
  isRunning = false
): { text: string; variant: string } | null {
  const lang = isZh ? "zh" : "en";
  if (isRunning) {
    return {
      text: formatCanonicalIndexStatusLabel("indexing", lang),
      variant: "running",
    };
  }
  if (
    row.deep_reading_status === "done" ||
    row.deep_reading_status === "complete"
  ) {
    return {
      text: isZh ? "已精读" : "Deep Read",
      variant: "deep",
    };
  }
  const raw = String(row.ocr_status || "").toLowerCase();
  const idx = String(row.index_status || "").toLowerCase();
  if (
    idx === "needs_repair" ||
    raw === "failed" ||
    raw === "error" ||
    raw === "done_incomplete"
  ) {
    return {
      text: formatCanonicalIndexStatusLabel("needs_repair", lang),
      variant: raw === "failed" || raw === "error" ? "failed" : "warn",
    };
  }
  if (
    idx === "indexing" ||
    raw === "queued" ||
    raw === "processing" ||
    raw === "running"
  ) {
    return {
      text: formatCanonicalIndexStatusLabel("indexing", lang),
      variant: "running",
    };
  }
  if (
    idx === "indexed" ||
    (raw === "done" && (row.valid_vector_count ?? 0) > 0)
  ) {
    return {
      text: formatCanonicalIndexStatusLabel("indexed", lang),
      variant: "done",
    };
  }
  if (idx === "indexed_text_only" || raw === "done") {
    return {
      text: formatCanonicalIndexStatusLabel("indexed_text_only", lang),
      variant: "info",
    };
  }
  const pdfFileMissing =
    (row as { pdf_file_missing?: boolean }).pdf_file_missing === true;
  if (idx === "no_pdf" || raw === "nopdf" || !row.has_pdf || pdfFileMissing) {
    return {
      text: formatCanonicalIndexStatusLabel("no_pdf", lang),
      variant: "muted",
    };
  }
  if (idx === "pdf_only" || raw === "pending") {
    return {
      text: formatCanonicalIndexStatusLabel("pdf_only", lang),
      variant: "pending",
    };
  }
  return null;
}

function isFuzzySubsequenceMatch(haystack: string, needle: string): boolean {
  // Short <=4-char tokens (e.g. acronyms like "PEMF", "VEGF", "IL1B") must match
  // verbatim as substrings rather than loose scattered subsequences across words.
  if (needle.length < 5 || needle.length > haystack.length) return false;
  let hi = 0;
  let firstIdx = -1;
  let lastIdx = -1;
  let misses = 0;
  for (let ni = 0; ni < needle.length; ni++) {
    const ch = needle[ni];
    const found = haystack.indexOf(ch, hi);
    if (found < 0) {
      misses++;
      if (misses > 1) return false;
    } else {
      if (firstIdx < 0) firstIdx = found;
      lastIdx = found;
      hi = found + 1;
    }
  }
  return (
    misses <= 1 && firstIdx >= 0 && lastIdx - firstIdx <= needle.length + 3
  );
}

export interface PaperForgeQuickSwitcherHost {
  getBaseSnapshotCache(): BaseTableSnapshotDto | null;
  refreshBaseSnapshot(
    changedKeys?: string[]
  ): Promise<BaseTableSnapshotDto | null>;
  openPaperPdf(
    paperKey: string,
    opts?: { page?: number; annId?: string }
  ): Promise<void>;
  openPaperSplitReading(paperKey: string, notePath?: string): Promise<void>;
  getCommandRegistry?: () => CommandRegistry | undefined;
  isOcrRunningForKey?: (key: string) => boolean;
}

export type QuickSwitcherMode = "open" | "cite" | "command";

export interface QuickSwitcherCommandItem {
  _pfKind: "command";
  command: CommandSpec;
}

export interface QuickSwitcherLoadingItem {
  _pfKind: "loading";
}

export interface QuickSwitcherErrorItem {
  _pfKind: "error";
  message?: string;
}

export interface QuickSwitcherEmptyItem {
  _pfKind: "empty";
  reason: "empty_vault" | "no_match";
  query?: string;
}

export type QuickSwitcherSuggestion =
  | BasePaperRowDto
  | QuickSwitcherCommandItem
  | QuickSwitcherLoadingItem
  | QuickSwitcherErrorItem
  | QuickSwitcherEmptyItem;

export function isCommandSuggestion(
  item: QuickSwitcherSuggestion
): item is QuickSwitcherCommandItem {
  return (
    typeof item === "object" &&
    item !== null &&
    "_pfKind" in item &&
    (item as QuickSwitcherCommandItem)._pfKind === "command"
  );
}

export function isLoadingSuggestion(
  item: QuickSwitcherSuggestion
): item is QuickSwitcherLoadingItem {
  return (
    typeof item === "object" &&
    item !== null &&
    "_pfKind" in item &&
    (item as QuickSwitcherLoadingItem)._pfKind === "loading"
  );
}

export function isErrorSuggestion(
  item: QuickSwitcherSuggestion
): item is QuickSwitcherErrorItem {
  return (
    typeof item === "object" &&
    item !== null &&
    "_pfKind" in item &&
    (item as QuickSwitcherErrorItem)._pfKind === "error"
  );
}

export function isEmptySuggestion(
  item: QuickSwitcherSuggestion
): item is QuickSwitcherEmptyItem {
  return (
    typeof item === "object" &&
    item !== null &&
    "_pfKind" in item &&
    (item as QuickSwitcherEmptyItem)._pfKind === "empty"
  );
}

export interface ScoredPaperMatch {
  row: BasePaperRowDto;
  score: number;
}

/**
 * Render matched search tokens wrapped in `<mark class="pf-qs-hl">` safely via DOM nodes.
 */
function renderHighlightedText(
  el: HTMLElement,
  text: string,
  query: string
): void {
  const cleanQ = query.replace(/^>\s*/, "").trim().toLowerCase();
  if (!cleanQ || !text) {
    el.textContent = text;
    return;
  }
  const tokens = Array.from(
    new Set(
      cleanQ
        .split(/\s+/)
        .filter((tok) => tok.length >= 2 || CJK_TOKEN_RE.test(tok))
    )
  );
  if (tokens.length === 0) {
    el.textContent = text;
    return;
  }
  const escaped = tokens.map((tok) =>
    tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  );
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      el.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const mark = document.createElement("mark");
    mark.className = "pf-qs-hl";
    mark.textContent = match[0];
    el.appendChild(mark);
    lastIdx = match.index + match[0].length;
    if (match[0].length === 0) break;
  }
  if (lastIdx < text.length) {
    el.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

/**
 * Pure multi-token relevance scorer over cached BasePaperRowDto items.
 * Zero RPC calls — runs completely in memory in sub-millisecond time.
 */
export function scorePaperQuickMatch(
  row: BasePaperRowDto,
  query: string
): number {
  const q = query.trim().toLowerCase();
  if (!q) {
    const yr = Number.parseInt(String(row.year || "0"), 10) || 0;
    return 1000 + Math.min(3000, yr);
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  const title = (row.title || "").toLowerCase();
  const author = (row.first_author || "").toLowerCase();
  const year = (row.year || "").toLowerCase();
  const journal = (row.journal || "").toLowerCase();
  const domain = (row.domain || "").toLowerCase();
  const abstract = String(
    (row as { abstract?: string }).abstract || ""
  ).toLowerCase();
  const key = (row.zotero_key || "").toLowerCase();
  const citekey = (row.citation_key || "").toLowerCase();

  let totalScore = 0;
  for (const tok of tokens) {
    let bestTok = 0;
    if (key === tok || citekey === tok || year === tok) {
      bestTok = Math.max(bestTok, 120);
    } else if (citekey.startsWith(tok)) {
      bestTok = Math.max(bestTok, 115);
    }
    if (title.startsWith(tok)) {
      bestTok = Math.max(bestTok, 110);
    } else if (title.includes(tok)) {
      bestTok = Math.max(bestTok, 80);
    }
    if (author.startsWith(tok)) {
      bestTok = Math.max(bestTok, 95);
    } else if (author.includes(tok)) {
      bestTok = Math.max(bestTok, 70);
    }
    if (journal.includes(tok)) {
      bestTok = Math.max(bestTok, 55);
    }
    if (domain.includes(tok)) {
      bestTok = Math.max(bestTok, 45);
    }
    if (abstract && abstract.includes(tok)) {
      bestTok = Math.max(bestTok, 40);
    }
    if (key.includes(tok) || citekey.includes(tok) || year.includes(tok)) {
      bestTok = Math.max(bestTok, 60);
    }
    if (bestTok === 0) {
      // Gentle typo-tolerant fuzzy fallback on title/author/journal for >=4-char Latin tokens
      if (
        isFuzzySubsequenceMatch(title, tok) ||
        isFuzzySubsequenceMatch(author, tok) ||
        isFuzzySubsequenceMatch(journal, tok)
      ) {
        bestTok = 30;
      } else {
        return 0;
      }
    }
    totalScore += bestTok;
  }

  if (title.includes(q)) totalScore += 60;
  if (row.has_pdf) totalScore += 4;
  if (row.main_note_path) totalScore += 4;
  return totalScore;
}

/** Primary citekey for a row: citation_key when present, else the Zotero key. */
export function citationKeyOf(row: BasePaperRowDto): string {
  return String(row.citation_key || row.zotero_key || "")
    .trim()
    .replace(/[[\]\r\n]/g, "");
}

/**
 * Real Pandoc/Better-BibTeX citation token for a row (citekey, else Zotero
 * key). Falls back to the wikilink form only when neither key exists.
 */
export function formatCitationToken(row: BasePaperRowDto): string {
  const key = citationKeyOf(row);
  return key ? `[@${key}]` : formatPaperCitation(row);
}

/** Alias kept short for suggest/editor call sites. */
export const citationTokenOf = formatCitationToken;

/**
 * Format an Obsidian wikilink (or citekey fallback) for inserting into an
 * active Markdown editor or copying to the system clipboard. Open-mode
 * callers keep this; cite-mode callers use formatCitationToken instead.
 */
export function formatPaperCitation(row: BasePaperRowDto): string {
  const notePath = String(row.main_note_path || "").trim();
  if (notePath) {
    const base = notePath.replace(/^.*[\\/]/, "").replace(/\.md$/i, "");
    if (base) return `[[${base}]]`;
  }
  return `[@${citationKeyOf(row)}]`;
}

function resolveSuggestModalBase(): typeof obsidian.SuggestModal {
  try {
    const mod = (obsidian as unknown as Record<string, unknown>)[
      "SuggestModal"
    ];
    if (typeof mod === "function") {
      return mod as typeof obsidian.SuggestModal;
    }
  } catch {
    // Partial mock in non-modal unit tests
  }
  return class {} as unknown as typeof obsidian.SuggestModal;
}

function resolveMarkdownViewClass():
  | (new (...args: unknown[]) => obsidian.MarkdownView)
  | null {
  try {
    const mod = (obsidian as unknown as Record<string, unknown>)[
      "MarkdownView"
    ];
    if (typeof mod === "function") {
      return mod as new (...args: unknown[]) => obsidian.MarkdownView;
    }
  } catch {
    // Partial mock fallback
  }
  return null;
}

const BaseSuggestModal = resolveSuggestModalBase();

interface IndexedPaperQuickEntry {
  row: BasePaperRowDto;
  title: string;
  author: string;
  year: string;
  journal: string;
  domain: string;
  abstract: string;
  key: string;
  citekey: string;
  sortKey: string;
  baseYearScore: number;
  baseBonus: number;
}

function scoreIndexedPaperQuickMatch(
  entry: IndexedPaperQuickEntry,
  q: string,
  tokens: string[]
): number {
  if (!q) return entry.baseYearScore;

  let totalScore = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    let bestTok = 0;
    if (entry.key === tok || entry.citekey === tok || entry.year === tok) {
      bestTok = 120;
    } else if (entry.citekey.startsWith(tok)) {
      bestTok = 115;
    }
    if (entry.title.startsWith(tok)) {
      if (110 > bestTok) bestTok = 110;
    } else if (entry.title.includes(tok)) {
      if (80 > bestTok) bestTok = 80;
    }
    if (entry.author.startsWith(tok)) {
      if (95 > bestTok) bestTok = 95;
    } else if (entry.author.includes(tok)) {
      if (70 > bestTok) bestTok = 70;
    }
    if (bestTok < 55 && entry.journal.includes(tok)) {
      bestTok = 55;
    }
    if (bestTok < 45 && entry.domain.includes(tok)) {
      bestTok = 45;
    }
    if (bestTok < 40 && entry.abstract && entry.abstract.includes(tok)) {
      bestTok = 40;
    }
    if (
      bestTok < 60 &&
      (entry.key.includes(tok) ||
        entry.citekey.includes(tok) ||
        entry.year.includes(tok))
    ) {
      bestTok = 60;
    }
    if (bestTok === 0) {
      if (
        isFuzzySubsequenceMatch(entry.title, tok) ||
        isFuzzySubsequenceMatch(entry.author, tok) ||
        isFuzzySubsequenceMatch(entry.journal, tok)
      ) {
        bestTok = 30;
      } else {
        return 0;
      }
    }
    totalScore += bestTok;
  }

  if (entry.title.includes(q)) totalScore += 60;
  return totalScore + entry.baseBonus;
}

export class PaperForgeQuickSwitcherModal extends BaseSuggestModal<QuickSwitcherSuggestion> {
  plugin: PaperForgeQuickSwitcherHost;
  mode: QuickSwitcherMode;
  private _refreshRequested = false;
  private _loadingSnapshot = false;
  private _snapshotError: string | null = null;
  private _closed = false;
  private _lastQuery = "";
  private _instructionsIsCmd: boolean | null = null;
  private _cachedIndexSnap: BaseTableSnapshotDto | null = null;
  private _cachedIndexSeq: number | undefined = undefined;
  private _cachedIndexCount = -1;
  private _cachedIndexEntries: IndexedPaperQuickEntry[] = [];

  private _getSearchEntries(
    snap: BaseTableSnapshotDto
  ): IndexedPaperQuickEntry[] {
    const rawRows = snap.rows ?? {};
    const keys = Object.keys(rawRows);
    if (
      this._cachedIndexSnap === snap &&
      this._cachedIndexSeq === snap.seq &&
      this._cachedIndexCount === keys.length
    ) {
      return this._cachedIndexEntries;
    }
    const entries: IndexedPaperQuickEntry[] = new Array(keys.length);
    for (let i = 0; i < keys.length; i += 1) {
      const row = rawRows[keys[i]];
      const yr = Number.parseInt(String(row.year || "0"), 10) || 0;
      const sortKey = (row.title || row.zotero_key || "").toLowerCase();
      entries[i] = {
        row,
        title: (row.title || "").toLowerCase(),
        author: (row.first_author || "").toLowerCase(),
        year: (row.year || "").toLowerCase(),
        journal: (row.journal || "").toLowerCase(),
        domain: (row.domain || "").toLowerCase(),
        abstract: String(
          (row as { abstract?: string }).abstract || ""
        ).toLowerCase(),
        key: (row.zotero_key || "").toLowerCase(),
        citekey: (row.citation_key || "").toLowerCase(),
        sortKey,
        baseYearScore: 1000 + Math.min(3000, yr),
        baseBonus: (row.has_pdf ? 4 : 0) + (row.main_note_path ? 4 : 0),
      };
    }
    this._cachedIndexSnap = snap;
    this._cachedIndexSeq = snap.seq;
    this._cachedIndexCount = keys.length;
    this._cachedIndexEntries = entries;
    return entries;
  }

  constructor(
    app: obsidian.App,
    plugin: PaperForgeQuickSwitcherHost,
    mode: QuickSwitcherMode = "open"
  ) {
    super(app);
    this.plugin = plugin;
    this.mode = mode;
    this.limit = 40;
    this.setPlaceholder(
      mode === "cite"
        ? t("qs_placeholder_cite")
        : mode === "command"
          ? t("qs_placeholder_command") ||
            "Type a PaperForge command or switch to paper search..."
          : t("qs_placeholder_open")
    );
    this._syncInstructionsForMode(mode === "command");
  }

  private _decorateInstructionKeycaps(): void {
    const instWrap = this.modalEl?.querySelector?.(".prompt-instructions");
    if (!instWrap) return;
    const cmds = instWrap.querySelectorAll<HTMLElement>(
      ".prompt-instruction-command"
    );
    for (const cmd of Array.from(cmds)) {
      if (cmd.querySelector("kbd.pf-kbd")) continue;
      const text = (cmd.textContent || "").trim();
      if (!text) continue;
      cmd.textContent = "";
      const kbd = cmd.ownerDocument.createElement("kbd");
      kbd.className = "pf-kbd";
      kbd.textContent = text;
      cmd.appendChild(kbd);
    }
  }

  private _syncInstructionsForMode(isCmd: boolean): void {
    if (this._instructionsIsCmd === isCmd) return;
    this._instructionsIsCmd = isCmd;
    const isZh = getActiveLang(this.app) === "zh";
    if (isCmd) {
      this.setInstructions([
        { command: "↵", purpose: isZh ? "执行命令" : "Run command" },
        { command: "↑↓", purpose: isZh ? "选择命令" : "Navigate" },
        { command: "Esc", purpose: isZh ? "关闭" : "Close" },
      ]);
      this._decorateInstructionKeycaps();
      return;
    }
    this.setInstructions([
      {
        command: "↵",
        purpose:
          this.mode === "cite"
            ? t("qs_inst_insert_cite")
            : t("qs_inst_open_note"),
      },
      { command: "Ctrl/⌘ ↵", purpose: t("qs_inst_open_pdf") },
      { command: "Alt ↵", purpose: t("qs_inst_split_reading") },
      { command: "Shift ↵", purpose: t("qs_inst_copy_cite") },
      {
        command: ">",
        purpose: t("qs_inst_commands_hint") || "Prefix > for commands",
      },
      { command: "Esc", purpose: isZh ? "关闭" : "Close" },
    ]);
    this._decorateInstructionKeycaps();
  }

  private _startSnapshotRefresh(): void {
    this._refreshRequested = true;
    this._loadingSnapshot = true;
    this._snapshotError = null;
    void Promise.resolve(this.plugin.refreshBaseSnapshot())
      .then((snap) => {
        if (!snap && !this.plugin.getBaseSnapshotCache()) {
          this._snapshotError =
            getActiveLang(this.app) === "zh"
              ? "文献库索引暂不可用，请检查后台服务后重试"
              : "Library index unavailable — check background service and retry";
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err || "");
        this._snapshotError =
          msg ||
          (getActiveLang(this.app) === "zh"
            ? "文献库索引加载失败，请重试"
            : "Failed to load library index — retry");
      })
      .finally(() => {
        this._loadingSnapshot = false;
        if (
          !this._closed &&
          this.inputEl &&
          this.inputEl.isConnected !== false
        ) {
          this.inputEl.dispatchEvent(new Event("input"));
        }
      });
  }

  onOpen(): void {
    this._closed = false;
    super.onOpen?.();
    this.modalEl?.classList?.add("pf-qs-modal");
    if (this.mode === "command" && this.inputEl) {
      this._syncInstructionsForMode(true);
      this.inputEl.value = "> ";
      this.inputEl.dispatchEvent(new Event("input"));
    }
    if (!this.plugin.getBaseSnapshotCache() && !this._refreshRequested) {
      this._startSnapshotRefresh();
    }
  }

  onClose(): void {
    this._closed = true;
    super.onClose?.();
  }

  getSuggestions(query: string): QuickSwitcherSuggestion[] {
    this._lastQuery = query;
    const trimmed = query.trimStart();
    const isCmd = this.mode === "command" || trimmed.startsWith(">");
    this._syncInstructionsForMode(isCmd);
    if (isCmd) {
      const reg = this.plugin.getCommandRegistry?.();
      if (!reg) return [];
      const cmdQuery = trimmed.startsWith(">")
        ? trimmed.slice(1).trim()
        : trimmed;
      return reg
        .search(cmdQuery)
        .slice(0, this.limit || 40)
        .map((command) => ({ _pfKind: "command", command }));
    }

    const snap = this.plugin.getBaseSnapshotCache();
    if (!snap) {
      if (this._loadingSnapshot || !this._refreshRequested) {
        return [{ _pfKind: "loading" }];
      }
      if (this._snapshotError) {
        return [{ _pfKind: "error", message: this._snapshotError }];
      }
      return [];
    }
    const entries = this._getSearchEntries(snap);
    if (entries.length === 0) {
      return [{ _pfKind: "empty", reason: "empty_vault" }];
    }
    const q = query.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const cap = this.limit || 40;
    const scored: Array<{ entry: IndexedPaperQuickEntry; score: number }> = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const score = scoreIndexedPaperQuickMatch(entry, q, tokens);
      if (score > 0) {
        scored.push({ entry, score });
      }
    }
    if (scored.length === 0) {
      return [{ _pfKind: "empty", reason: "no_match", query: query.trim() }];
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const ka = a.entry.sortKey;
      const kb = b.entry.sortKey;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    const outLen = Math.min(cap, scored.length);
    const out: BasePaperRowDto[] = new Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      out[i] = scored[i].entry.row;
    }
    return out;
  }

  renderSuggestion(item: QuickSwitcherSuggestion, el: HTMLElement): void {
    if (isLoadingSuggestion(item)) {
      const isZh = getActiveLang(this.app) === "zh";
      el.classList.add("pf-qs-item", "pf-qs-item-loading");
      el.setAttribute("role", "status");
      el.setAttribute("data-pf-testid", "qs-loading-item");
      el.textContent = isZh ? "正在加载文献库索引…" : "Loading library index…";
      return;
    }
    if (isErrorSuggestion(item)) {
      const isZh = getActiveLang(this.app) === "zh";
      el.classList.add("pf-qs-item", "pf-qs-item-error");
      el.setAttribute("role", "alert");
      el.setAttribute("data-pf-testid", "qs-error-item");
      const msg =
        item.message ||
        (isZh
          ? "文献库索引加载失败，回车重试"
          : "Library index failed to load — press Enter to retry");
      el.createDiv({ cls: "pf-qs-title", text: msg });
      const retryBtn = el.createEl("button", {
        cls: "pf-qs-badge pf-qs-badge-retry",
        text: isZh ? "重试" : "Retry",
        attr: { type: "button", "data-pf-testid": "qs-retry-btn" },
      });
      retryBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this._startSnapshotRefresh();
        if (
          !this._closed &&
          this.inputEl &&
          this.inputEl.isConnected !== false
        ) {
          this.inputEl.dispatchEvent(new Event("input"));
        }
      });
      return;
    }
    if (isEmptySuggestion(item)) {
      const isZh = getActiveLang(this.app) === "zh";
      el.classList.add("pf-qs-item", "pf-qs-item-empty");
      el.setAttribute("role", "status");
      el.setAttribute(
        "data-pf-testid",
        item.reason === "empty_vault"
          ? "qs-empty-vault-item"
          : "qs-no-match-item"
      );
      el.textContent =
        item.reason === "empty_vault"
          ? isZh
            ? "当前文献库暂无文献，请先同步 Zotero"
            : "Library is empty — sync Zotero first"
          : isZh
            ? `未找到匹配「${item.query || ""}」的文献`
            : `No papers matching "${item.query || ""}"`;
      return;
    }
    if (isCommandSuggestion(item)) {
      const cmd = item.command;
      el.classList.add("pf-qs-item", "pf-qs-item-cmd");
      const main = document.createElement("div");
      main.className = "pf-qs-item-main";
      el.appendChild(main);

      const titleEl = document.createElement("div");
      titleEl.className = "pf-qs-title";
      renderHighlightedText(titleEl, cmd.title, this._lastQuery);
      main.appendChild(titleEl);

      if (cmd.subtitle) {
        const metaEl = document.createElement("div");
        metaEl.className = "pf-qs-meta pf-tnum";
        metaEl.textContent = cmd.subtitle;
        main.appendChild(metaEl);
      }

      const badges = document.createElement("div");
      badges.className = "pf-qs-badges";
      el.appendChild(badges);

      const cmdBadge = document.createElement("span");
      cmdBadge.className = "pf-qs-badge pf-qs-badge-cmd";
      if (cmd.icon) {
        const ic = document.createElement("span");
        ic.className = "pf-kit-list-item-icon";
        setPfIcon(ic, cmd.icon, 12);
        cmdBadge.appendChild(ic);
      }
      cmdBadge.appendChild(
        document.createTextNode(cmd.category || t("qs_cmd_badge") || "Command")
      );
      badges.appendChild(cmdBadge);

      const shortcut =
        this.plugin.getCommandRegistry?.()?.shortcutFor(cmd.id) ||
        cmd.defaultShortcut;
      if (shortcut) {
        renderKeycap(badges, shortcut);
      }
      return;
    }

    const row = item;
    el.classList.add("pf-qs-item");
    const main = document.createElement("div");
    main.className = "pf-qs-item-main";
    el.appendChild(main);

    const titleEl = document.createElement("div");
    titleEl.className = "pf-qs-title";
    renderHighlightedText(
      titleEl,
      row.title || row.zotero_key,
      this._lastQuery
    );
    main.appendChild(titleEl);

    const metaParts: string[] = [];
    if (row.first_author) metaParts.push(row.first_author);
    if (row.year) metaParts.push(row.year);
    if (row.journal) metaParts.push(row.journal);
    if (row.impact_factor) metaParts.push(`IF ${row.impact_factor}`);
    if (row.domain) metaParts.push(row.domain);

    const metaEl = document.createElement("div");
    metaEl.className = "pf-qs-meta pf-tnum";
    renderHighlightedText(
      metaEl,
      metaParts.length > 0 ? metaParts.join(" · ") : row.zotero_key,
      this._lastQuery
    );
    main.appendChild(metaEl);

    const badges = document.createElement("div");
    badges.className = "pf-qs-badges";
    el.appendChild(badges);

    const isZh = getActiveLang(this.app) === "zh";
    const isRunning = Boolean(this.plugin.isOcrRunningForKey?.(row.zotero_key));
    const statusBadge = formatQuickSwitcherStatusBadge(row, isZh, isRunning);
    if (statusBadge) {
      const stBadge = document.createElement("span");
      stBadge.className = `pf-qs-badge pf-qs-badge-${statusBadge.variant}`;
      stBadge.setAttribute("data-pf-testid", "qs-status-badge");
      stBadge.textContent = statusBadge.text;
      badges.appendChild(stBadge);
    }
    const pdfFileMissing =
      (row as { pdf_file_missing?: boolean }).pdf_file_missing === true;
    if (row.has_pdf && !pdfFileMissing && statusBadge?.variant !== "pending") {
      const pdfBadge = document.createElement("span");
      pdfBadge.className = "pf-qs-badge pf-qs-badge-pdf";
      pdfBadge.textContent = "PDF";
      badges.appendChild(pdfBadge);
    }
  }

  override selectSuggestion(
    item: QuickSwitcherSuggestion,
    evt: MouseEvent | KeyboardEvent
  ): void {
    if (isErrorSuggestion(item)) {
      this._startSnapshotRefresh();
      if (!this._closed && this.inputEl && this.inputEl.isConnected !== false) {
        this.inputEl.dispatchEvent(new Event("input"));
      }
      return;
    }
    if (isLoadingSuggestion(item) || isEmptySuggestion(item)) {
      return;
    }
    if (typeof super.selectSuggestion === "function") {
      super.selectSuggestion(item, evt);
    } else {
      this.onChooseSuggestion(item, evt);
    }
  }

  onChooseSuggestion(
    item: QuickSwitcherSuggestion,
    evt: MouseEvent | KeyboardEvent
  ): void {
    if (isLoadingSuggestion(item) || isEmptySuggestion(item)) {
      return;
    }
    if (isErrorSuggestion(item)) {
      this._startSnapshotRefresh();
      return;
    }
    if (isCommandSuggestion(item)) {
      item.command.run();
      return;
    }
    const row = item;
    const isAlt = Boolean(evt?.altKey);
    const isMod = Boolean(evt?.ctrlKey || evt?.metaKey);
    const isShift = Boolean(evt?.shiftKey);
    const isZh = getActiveLang(this.app) === "zh";
    const pdfFileMissing =
      (row as { pdf_file_missing?: boolean }).pdf_file_missing === true;
    const hasUsablePdf = Boolean(row.has_pdf && !pdfFileMissing);

    if (isAlt) {
      void this.plugin.openPaperSplitReading(
        row.zotero_key,
        row.main_note_path
      );
      return;
    }
    if (isMod) {
      if (hasUsablePdf) {
        void this.plugin.openPaperPdf(row.zotero_key);
      } else if (row.main_note_path) {
        void openVaultFileSafely(this.app, {
          filePath: row.main_note_path,
          zoteroKey: row.zotero_key,
          mod: false,
        });
      } else {
        new obsidian.Notice(
          isZh
            ? "该文献缺少可用 PDF 或笔记文件"
            : "No usable PDF or note file for this paper",
          3500
        );
      }
      return;
    }
    if (isShift || this.mode === "cite") {
      void this._insertOrCopyCitation(row, { copyCitekeyOnly: isShift });
      return;
    }
    if (row.main_note_path) {
      void openVaultFileSafely(this.app, {
        filePath: row.main_note_path,
        zoteroKey: row.zotero_key,
        mod: false,
      });
      return;
    }
    if (hasUsablePdf) {
      void this.plugin.openPaperPdf(row.zotero_key);
      return;
    }
    new obsidian.Notice(
      isZh
        ? "该文献暂无关联笔记或可用 PDF"
        : "This paper has no note or usable PDF yet",
      3500
    );
  }

  private async _insertOrCopyCitation(
    row: BasePaperRowDto,
    opts?: { copyCitekeyOnly?: boolean }
  ): Promise<void> {
    const citation =
      this.mode === "cite" || opts?.copyCitekeyOnly
        ? formatCitationToken(row)
        : formatPaperCitation(row);
    if (!opts?.copyCitekeyOnly) {
      const MdView = resolveMarkdownViewClass();
      const activeView = MdView
        ? this.app.workspace?.getActiveViewOfType?.(MdView)
        : null;
      if (activeView?.editor?.replaceSelection) {
        activeView.editor.replaceSelection(citation);
        new obsidian.Notice(
          t("qs_notice_inserted").replace("{cite}", citation),
          2500
        );
        return;
      }
    }
    try {
      await navigator.clipboard?.writeText?.(citation);
      new obsidian.Notice(
        t("qs_notice_copied").replace("{cite}", citation),
        2500
      );
    } catch {
      new obsidian.Notice(citation, 3000);
    }
  }
}
