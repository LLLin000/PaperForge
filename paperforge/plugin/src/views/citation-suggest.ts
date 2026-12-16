import * as obsidian from "obsidian";
import type {
  BasePaperRowDto,
  BaseTableSnapshotDto,
} from "../client/paperforge-client";
import { citationKeyOf, formatCitationToken } from "./quick-switcher";
import { t } from "../i18n";
import { deferred } from "../services/deferred";

/** Sentinel row shown while the base snapshot is still initializing on
 * first use, so `[@` never silently no-ops before the daemon answers.
 * Selecting it inserts nothing. */
export const CITATION_LOADING_KEY = "__paperforge_loading__";

export function citationLoadingRow(): BasePaperRowDto {
  return {
    zotero_key: CITATION_LOADING_KEY,
    title: t("ev_loading_more") || "Loading…",
    first_author: "",
    year: "",
    journal: "",
    impact_factor: "",
    domain: "",
    has_pdf: false,
    do_ocr: false,
    analyze: false,
    ocr_status: "",
    deep_reading_status: "",
    main_note_path: "",
    user_ann_count: 0,
    agent_ann_count: 0,
    memory_facet_count: 0,
    memory_updated_at: "",
    needs_diagnostic: false,
  };
}

export interface CitationSuggestHost {
  getBaseSnapshotCache?: () => BaseTableSnapshotDto | null;
  _baseSnapshotCache?: BaseTableSnapshotDto | null;
  refreshBaseSnapshot?: () => Promise<unknown> | unknown;
  registerDomEvent?: (el: Document, type: string, cb: () => void) => void;
}

function resolveEditorSuggestBase(): typeof obsidian.EditorSuggest {
  try {
    const mod = (obsidian as unknown as Record<string, unknown>)[
      "EditorSuggest"
    ];
    if (typeof mod === "function") return mod as typeof obsidian.EditorSuggest;
  } catch {
    // Partial mock in non-modal unit tests
  }
  return class {} as unknown as typeof obsidian.EditorSuggest;
}

const BaseEditorSuggest = resolveEditorSuggestBase();
const TRIGGER_RE = /\[@([^[\]\r\n]{0,48})$/;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

function linesUpTo(editor: obsidian.Editor, line: number): string[] {
  const out: string[] = [];
  if (typeof editor.getLine === "function") {
    for (let i = 0; i <= line; i++) out.push(editor.getLine(i) ?? "");
    return out;
  }
  if (typeof editor.getValue === "function") {
    return editor
      .getValue()
      .split("\n")
      .slice(0, line + 1);
  }
  return [];
}

function hasUnclosedInlineCode(s: string): boolean {
  let open = 0;
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\\") {
      i += 2;
      continue;
    }
    if (s[i] === "`") {
      let j = i;
      while (j < s.length && s[j] === "`") j++;
      const run = j - i;
      if (open === 0) open = run;
      else if (run === open) open = 0;
      i = j;
      continue;
    }
    i++;
  }
  return open > 0;
}

function hasUnclosedMath(prefix: string, currentBefore: string): boolean {
  // $$ may span lines: scan whole prefix. $...$ is line-scoped here.
  let inDisplay = false;
  for (let i = 0; i < prefix.length; ) {
    if (prefix[i] === "\\") {
      i += 2;
      continue;
    }
    if (prefix.startsWith("$$", i)) {
      inDisplay = !inDisplay;
      i += 2;
      continue;
    }
    i++;
  }
  if (inDisplay) return true;
  let inInline = false;
  for (let i = 0; i < currentBefore.length; ) {
    if (currentBefore[i] === "\\") {
      i += 2;
      continue;
    }
    if (currentBefore.startsWith("$$", i)) {
      i += 2;
      continue;
    }
    if (currentBefore[i] === "$") {
      inInline = !inInline;
      i++;
      continue;
    }
    i++;
  }
  return inInline;
}

/** True when the cursor sits in frontmatter, a fenced block, inline code, or math. */
export function isInNonProseContext(
  cursor: obsidian.EditorPosition,
  editor: obsidian.Editor
): boolean {
  const lines = linesUpTo(editor, cursor.line);
  if (lines.length === 0) return false;
  // YAML frontmatter at file start (unterminated = treat rest as frontmatter).
  if ((lines[0] ?? "").trim() === "---") {
    const end = lines.findIndex(
      (l, i) => i > 0 && (l.trim() === "---" || l.trim() === "...")
    );
    if (end === -1 || cursor.line <= end) return true;
  }
  // Fenced code block opened on an earlier line.
  let fence: { ch: string; len: number } | null = null;
  for (let i = 0; i < cursor.line; i++) {
    const m = FENCE_RE.exec(lines[i] ?? "");
    if (!fence) {
      if (m) fence = { ch: m[1][0], len: m[1].length };
    } else if (m && m[1][0] === fence.ch && m[1].length >= fence.len) {
      fence = null;
    }
  }
  if (fence) return true;
  const current = lines[cursor.line] ?? "";
  const fenceOnLine = FENCE_RE.exec(current);
  if (fenceOnLine && cursor.ch > fenceOnLine[0].length) return true;
  const before = current.slice(0, cursor.ch);
  if (hasUnclosedInlineCode(before)) return true;
  const prefix = lines.slice(0, cursor.line).join("\n") + "\n" + before;
  return hasUnclosedMath(prefix, before);
}

export class PaperForgeCitationSuggest extends BaseEditorSuggest<BasePaperRowDto> {
  plugin: CitationSuggestHost;
  private _composing = false;

  constructor(app: obsidian.App, plugin: CitationSuggestHost) {
    super(app);
    this.plugin = plugin;
    this.limit = 15;
    // Tab acceptance (CITE-008): Obsidian's PopoverSuggest registers
    // arrows/Enter/Esc on its chooser scope but not Tab, so mirror the
    // official pattern: consume Tab only when useSelectedItem accepts it.
    // Returning true lets Tab fall through (focus move) when there is no
    // active suggestion — swallowing it would trap keyboard users.
    const scope = (this as any).scope;
    if (typeof scope?.register === "function") {
      scope.register([], "Tab", (evt: KeyboardEvent) => {
        if (evt.isComposing || this._composing) return true;
        if (
          this.context &&
          (this as any).suggestions?.useSelectedItem?.(evt)
        ) {
          return false;
        }
        return true;
      });
    }
    // First-use warm-up: kick the snapshot load at registration time so a
    // `[@` typed seconds after plugin load does not wait on a cold daemon.
    // The plugin coalesces concurrent refreshes, so this is cheap when a
    // daemon-connected refresh is already in flight.
    if (
      this._rows().length === 0 &&
      typeof this.plugin.refreshBaseSnapshot === "function"
    ) {
      try {
        void Promise.resolve(this.plugin.refreshBaseSnapshot()).catch(
          () => undefined
        );
      } catch {
        // A later trigger retries the refresh.
      }
    }
    // IME guard (CITE-009): track composition; real IME needs manual validation.
    if (typeof document !== "undefined") {
      const selfReg = (this as any).registerDomEvent;
      const hostReg = plugin.registerDomEvent;
      if (typeof selfReg === "function") {
        selfReg.call(this, document, "compositionstart", () => {
          this._composing = true;
        });
        selfReg.call(this, document, "compositionend", () => {
          this._composing = false;
        });
      } else if (typeof hostReg === "function") {
        hostReg.call(plugin, document, "compositionstart", () => {
          this._composing = true;
        });
        hostReg.call(plugin, document, "compositionend", () => {
          this._composing = false;
        });
      }
    }
  }

  onTrigger(
    cursor: obsidian.EditorPosition,
    editor: obsidian.Editor
  ): obsidian.EditorSuggestTriggerInfo | null {
    if (this._composing) return null;
    if ((editor as any).cm?.composing === true) return null;
    if (isInNonProseContext(cursor, editor)) return null;
    const lineText = (editor.getLine(cursor.line) ?? "").slice(0, cursor.ch);
    const match = TRIGGER_RE.exec(lineText);
    if (!match) return null;
    return {
      start: { line: cursor.line, ch: match.index },
      end: cursor,
      query: match[1],
    };
  }

  private _snapshot(): BaseTableSnapshotDto | null {
    return (
      this.plugin.getBaseSnapshotCache?.() ??
      this.plugin._baseSnapshotCache ??
      null
    );
  }

  private _rows(): BasePaperRowDto[] {
    return Object.values(this._snapshot()?.rows ?? {});
  }

  /**
   * First-use path: await the snapshot refresh, but never hang the chooser
   * on a cold daemon. Returns null while still initializing (caller shows
   * the loading sentinel; the next keystroke re-queries real rows).
   */
  private async _awaitFirstRows(): Promise<BasePaperRowDto[] | null> {
    const refresh = this.plugin.refreshBaseSnapshot;
    if (!refresh) return this._rows();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refreshed = (async () => {
      try {
        await refresh.call(this.plugin);
      } catch {
        // Fall through to whatever rows exist now.
      }
      return this._rows();
    })();
    const timeout = deferred<null>();
    timer = setTimeout(() => timeout.resolve(null), 500);
    const raced = await Promise.race([refreshed, timeout.promise]);
    clearTimeout(timer);
    if (raced !== null) return raced;
    // Timed out: a loaded-but-empty snapshot is a genuine empty result;
    // no snapshot at all means still initializing.
    return this._snapshot() ? this._rows() : null;
  }

  override async getSuggestions(
    context: obsidian.EditorSuggestContext
  ): Promise<BasePaperRowDto[]> {
    let rows = this._rows();
    if (rows.length === 0 && this.plugin.refreshBaseSnapshot) {
      const awaited = await this._awaitFirstRows();
      if (awaited === null) return [citationLoadingRow()];
      rows = awaited;
    }
    const q = (context.query ?? "").trim().toLowerCase();

    if (!q) {
      return [...rows]
        .sort((a, b) => {
          const yr =
            (Number.parseInt(b.year || "0", 10) || 0) -
            (Number.parseInt(a.year || "0", 10) || 0);
          return yr || (a.title || "").localeCompare(b.title || "");
        })
        .slice(0, 15);
    }

    const scored: { row: BasePaperRowDto; score: number }[] = [];
    for (const row of rows) {
      const keys = [row.citation_key || "", row.zotero_key || ""].map((k) =>
        k.toLowerCase()
      );
      let score = 0;
      if (keys.some((k) => k === q)) score = 100;
      else if (keys.some((k) => k.startsWith(q))) score = 90;
      else if (keys.some((k) => k.includes(q))) score = 70;
      else {
        const fields: [string, number][] = [
          [row.title || "", 60],
          [row.first_author || "", 55],
          [row.year || "", 50],
          [row.journal || "", 45],
        ];
        for (const [value, weight] of fields) {
          if (value.toLowerCase().includes(q)) score = Math.max(score, weight);
        }
      }
      if (score > 0) scored.push({ row, score });
    }
    return scored
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const yr =
          (Number.parseInt(b.row.year || "0", 10) || 0) -
          (Number.parseInt(a.row.year || "0", 10) || 0);
        return yr || (a.row.title || "").localeCompare(b.row.title || "");
      })
      .slice(0, 15)
      .map((s) => s.row);
  }

  override renderSuggestion(row: BasePaperRowDto, el: HTMLElement): void {
    el.textContent = "";
    el.classList.add("pf-cite-suggest-item");
    if (row.zotero_key === CITATION_LOADING_KEY) {
      el.classList.add("pf-cite-suggest-loading");
      el.textContent = row.title || t("ev_loading_more") || "Loading…";
      return;
    }
    const top = document.createElement("div");
    top.className = "pf-cite-suggest-top";
    const keyEl = document.createElement("span");
    keyEl.className = "pf-cite-suggest-key";
    keyEl.textContent = `[@${citationKeyOf(row)}]`;
    top.appendChild(keyEl);
    el.appendChild(top);
    const titleEl = document.createElement("div");
    titleEl.className = "pf-cite-suggest-title";
    titleEl.textContent = row.title || citationKeyOf(row);
    el.appendChild(titleEl);
    const meta = [row.first_author, row.year, row.journal]
      .filter(Boolean)
      .join(" · ");
    if (meta) {
      const metaEl = document.createElement("div");
      metaEl.className = "pf-cite-suggest-meta";
      metaEl.textContent = meta;
      el.appendChild(metaEl);
    }
  }

  override selectSuggestion(
    row: BasePaperRowDto,
    _evt?: MouseEvent | KeyboardEvent
  ): void {
    const ctx = this.context;
    this.close();
    if (!ctx || row.zotero_key === CITATION_LOADING_KEY) return;
    // Obsidian auto-closes `[` with a trailing `]` while typing `[@...`.
    // Consume that auto-inserted bracket so the result is `[@key]`, not
    // `[@key]]`.
    let end = ctx.end;
    try {
      const line = ctx.editor.getLine(end.line) ?? "";
      if (line.charAt(end.ch) === "]") {
        end = { line: end.line, ch: end.ch + 1 };
      }
    } catch {
      // Keep original end on unexpected editor implementations.
    }
    const token = formatCitationToken(row);
    ctx.editor.replaceRange(token, ctx.start, end);
    if (typeof ctx.editor.setCursor === "function") {
      ctx.editor.setCursor({
        line: ctx.start.line,
        ch: ctx.start.ch + token.length,
      });
    }
    if (typeof ctx.editor.focus === "function") ctx.editor.focus();
  }
}
